/**
 * Where backup artefacts live: a store with two backends (#432).
 *
 *   local   a directory holding hourly/, daily/, monthly/ (the default). On the
 *           DS1520 job it is /volume1/docker/squareup-backup/local, mounted
 *           into the tools container at /local.
 *   s3      the old bucket, still here behind SQUAREUP_BACKUP_BACKEND=s3.
 *
 * Both speak the same four calls, so the backup, the freshness alarm, restore
 * and the drill read through one interface and none of them knows which it has:
 *
 *   put(key, body, meta)   write one artefact, durable before it returns
 *   get(key)               {body, kcv}; throws with code NOT_FOUND when absent
 *   list(prefix)           [{key, lastModified: Date, size}] data AND roles
 *                          objects, artefacts only (sidecars are not listed)
 *   describe(key?)         where this is, for messages
 *   delete(key)            local only: S3 expires by lifecycle
 *
 * Imports are dependency-free on purpose: the AWS SDK is loaded lazily inside
 * the S3 backend, so the local path and every check run without node_modules.
 *
 * The envelope is untouched by any of this. Encryption is client-side AES-256-GCM
 * and happens before put(); a store never sees plain text and never holds a key.
 */
import {
  chmodSync, closeSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync,
  renameSync, statSync, unlinkSync, writeSync,
} from 'node:fs';
import { dirname, isAbsolute, join, normalize } from 'node:path';
import { backups } from '../../infra/backups-config.mjs';
import { KCV_METADATA_KEY } from './backup-key.mjs';
import { ARTEFACT_SUFFIX, isGlobalsKey } from './backup-tiers.mjs';

const notFound = (key, where) => Object.assign(new Error(`${key} not found in ${where}`), { code: 'NOT_FOUND' });

/** A key is a relative path under the root: no escapes, no absolute paths. */
export function assertSafeKey(key) {
  const n = normalize(String(key));
  if (!key || isAbsolute(n) || n.startsWith('..') || n.includes('\0')) throw new Error(`unsafe backup key: ${key}`);
  return n;
}

/** Write bytes to `dest` atomically: temp file, fsync, rename, mode 0600. */
export function writeFileAtomic(dest, body) {
  mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
  const tmp = `${dest}.${process.pid}.part`;
  const fd = openSync(tmp, 'w', 0o600);
  try {
    let off = 0;
    while (off < body.length) off += writeSync(fd, body, off, body.length - off);
    fsyncSync(fd);
  } catch (e) {
    closeSync(fd);
    try { unlinkSync(tmp); } catch { /* already gone */ }
    throw e;
  }
  closeSync(fd);
  renameSync(tmp, dest);
  chmodSync(dest, 0o600);
  // The rename is only durable once the directory entry is. Best effort: some
  // filesystems refuse to open a directory for fsync, and the file itself is
  // already synced.
  try { const d = openSync(dirname(dest), 'r'); try { fsyncSync(d); } finally { closeSync(d); } } catch { /* not supported */ }
}

export function localStore(root) {
  if (!root || typeof root !== 'string') throw new Error('local backup store needs a root directory');
  const path = (key) => join(root, assertSafeKey(key));
  return {
    kind: 'local',
    root,
    describe: (key) => (key ? join(root, key) : `local directory ${root}`),
    put(key, body, meta = {}) {
      const dest = path(key);
      writeFileAtomic(dest, body);
      // Beside each artefact: a sidecar with the S3-style metadata (so the key
      // check value survives), and the `sha256sum -c` line #430 introduced.
      writeFileAtomic(`${dest}.meta.json`, Buffer.from(`${JSON.stringify(meta)}\n`));
      if (meta.sha256) writeFileAtomic(`${dest}.sha256`, Buffer.from(`${meta.sha256}  ${key.split('/').pop()}\n`));
    },
    get(key) {
      const dest = path(key);
      let body;
      try { body = readFileSync(dest); } catch (e) { if (e.code === 'ENOENT') throw notFound(key, root); throw e; }
      let meta = {};
      try { meta = JSON.parse(readFileSync(`${dest}.meta.json`, 'utf8')); } catch { /* artefact from before the sidecar */ }
      return { body, kcv: meta[KCV_METADATA_KEY] ?? null };
    },
    /**
     * The root has to exist and be readable or this THROWS: an unreadable root
     * is "we could not check", never "there is nothing", and the freshness alarm
     * depends on the two being different. A missing tier directory under a
     * readable root is just an empty tier.
     */
    list(prefix = '') {
      statSync(root);
      readdirSync(root);
      const rel = prefix.slice(0, prefix.lastIndexOf('/') + 1);
      let names;
      try { names = readdirSync(join(root, assertSafeKey(rel || '.'))); } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
      const out = [];
      for (const name of names) {
        const key = `${rel}${name}`;
        if (!name.endsWith(ARTEFACT_SUFFIX) || !key.startsWith(prefix)) continue;
        const st = statSync(join(root, key));
        if (st.isFile()) out.push({ key, lastModified: st.mtime, size: st.size });
      }
      return out;
    },
    delete(key) {
      const dest = path(key);
      for (const p of [dest, `${dest}.meta.json`, `${dest}.sha256`]) {
        try { unlinkSync(p); } catch (e) { if (e.code !== 'ENOENT') throw e; }
      }
    },
  };
}

/** The S3 backend. `client` and `commands` are injectable so paging can be tested with no SDK. */
export function s3Store(client, commands) {
  let sdk = commands;
  const load = async () => (sdk ??= await import('@aws-sdk/client-s3'));
  const c = async () => client ?? (client = new (await load()).S3Client({ region: backups.region }));
  const where = `s3://${backups.bucket}`;
  return {
    kind: 's3',
    describe: (key) => (key ? `${where}/${key}` : `the S3 bucket ${backups.bucket}`),
    async put(Key, Body, Metadata = {}) {
      const { PutObjectCommand } = await load();
      await (await c()).send(new PutObjectCommand({ Bucket: backups.bucket, Key, Body, ContentType: 'application/octet-stream', Metadata }));
    },
    async get(Key) {
      const { GetObjectCommand } = await load();
      try {
        const obj = await (await c()).send(new GetObjectCommand({ Bucket: backups.bucket, Key }));
        return { body: Buffer.from(await obj.Body.transformToByteArray()), kcv: obj.Metadata?.[KCV_METADATA_KEY] ?? null };
      } catch (e) {
        if (e?.name === 'NoSuchKey') throw notFound(Key, where);
        throw e;
      }
    },
    async list(Prefix = '') {
      const { ListObjectsV2Command } = await load();
      const s3 = await c();
      const out = [];
      let token;
      do {
        const page = await s3.send(new ListObjectsV2Command({ Bucket: backups.bucket, Prefix, ContinuationToken: token }));
        for (const o of page.Contents ?? []) out.push({ key: o.Key, lastModified: o.LastModified, size: o.Size });
        token = page.IsTruncated ? page.NextContinuationToken : undefined;
      } while (token);
      return out;
    },
  };
}

/** Which backend and root: explicit arguments, then env, then config. */
export function openStore({ env = process.env, backend, localDir } = {}) {
  const which = backend ?? env[backups.backendEnvName] ?? backups.backend;
  if (which === 'local') return localStore(localDir ?? env[backups.localDirEnvName] ?? backups.localRoot);
  if (which === 's3') return s3Store();
  throw new Error(`${backups.backendEnvName} must be "local" or "s3", not "${which}"`);
}

/**
 * The newest DATA artefact among listed entries, or null. Pure. The roles
 * siblings are skipped for the reason the freshness alarm and the drill each
 * had to learn separately (#193): they are written a moment after the data
 * object and are not something to restore from. Ties break on key so the answer
 * does not depend on listing order.
 */
export function newestData(entries) {
  let best = null;
  for (const e of entries) {
    if (!e.lastModified || isGlobalsKey(e.key)) continue;
    if (best === null || e.lastModified > best.lastModified
      || (e.lastModified.getTime() === best.lastModified.getTime() && e.key > best.key)) best = e;
  }
  return best;
}

/** The newest data artefact across every tier of a store, or null. */
export async function newestAcrossTiers(store) {
  const all = [];
  for (const prefix of Object.values(backups.prefixes)) all.push(...await store.list(prefix));
  return newestData(all);
}
