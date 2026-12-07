/**
 * The pure half of caver-sync.ts (#245): no imports, so scripts/caver-sync-check.mjs
 * can run it under `node --experimental-strip-types` the way the other check
 * scripts do (type stripping cannot resolve an extensionless './logger').
 * Everything that decides WHAT SquareUP says to Caver lives here; the network
 * lives in caver-sync.ts.
 */

const URL_ENV = 'SQUAREUP_CAVER_API_URL';
const KEY_ENV = 'SQUAREUP_CAVER_API_KEY';
const ENABLED_ENV = 'SQUAREUP_CAVER_SYNC_ENABLED';
export const SYNC_ENVS = { URL_ENV, KEY_ENV, ENABLED_ENV } as const;

export const CAVER_REF_PREFIX = 'caver:';

/** The notable id a case points at, or null when the case is not Caver's. */
export function caverDetectionOf(externalRef: string | null | undefined): string | null {
  const v = (externalRef ?? '').trim();
  if (!v.startsWith(CAVER_REF_PREFIX)) return null;
  const id = v.slice(CAVER_REF_PREFIX.length).trim();
  return id && !id.includes('/') ? id : null;
}

/** The value caver-receiver.ts stamps on a case it opens. */
export function caverRefFor(detectionId: string): string {
  return CAVER_REF_PREFIX + detectionId.trim();
}

/**
 * "Open in Caver" target for a case (#248). `externalUrl` (stamped by
 * caver-receiver.ts from the detection, or by caver-update-receiver.ts from a
 * case_update's links.caver) wins when set: it is the specific notable,
 * incident, or search Caver named. Otherwise, when `base` (the
 * SQUAREUP_CAVER_API_URL a deployment is configured with) is set, this builds
 * the generic notables-search fallback from the id in external_ref. Null when
 * the case is not Caver's, or when neither a stored URL nor a base is
 * available to build one from.
 */
export function caverOpenUrl(
  externalRef: string | null | undefined,
  externalUrl: string | null | undefined,
  base: string | null | undefined,
): string | null {
  const id = caverDetectionOf(externalRef);
  if (!id) return null;
  const url = (externalUrl ?? '').trim();
  if (url) return url;
  const b = (base ?? '').trim();
  if (!b) return null;
  return `${b.replace(/\/+$/, '')}/ui/notables?notable=${encodeURIComponent(id)}`;
}

export type CaverCall = {
  method: 'PATCH' | 'POST';
  path: string;
  body: Record<string, unknown>;
  /** Content-derived, so a retry of the same SquareUP write replays on the Caver side. */
  idempotencyKey: string;
};

export type SyncEvent =
  | {
      kind: 'transition';
      issueKey: string;
      issueUrl: string;
      externalRef: string | null;
      /** The status the case moved to and its category. */
      toStatus: string;
      toCategory: string;
      fromCategory: string | null;
      resolution: string | null;
      actorHandle: string;
      /** Unique per SquareUP write (the issue's version after the update). */
      version: number;
    }
  | {
      kind: 'comment';
      issueKey: string;
      issueUrl: string;
      externalRef: string | null;
      commentId: string;
      text: string;
      actorHandle: string;
    }
  | {
      kind: 'assign';
      issueKey: string;
      issueUrl: string;
      externalRef: string | null;
      assigneeHandle: string | null;
      actorHandle: string;
      version: number;
    };

/**
 * SquareUP resolution -> Caver disposition. SquareUP's resolution is free text
 * chosen by the team; the four Caver verdicts are fixed. Anything not clearly
 * "this was noise" is a true positive, because a case that was worked to Done
 * was real work.
 */
export function dispositionFor(resolution: string | null | undefined): string {
  const r = (resolution ?? '').trim().toLowerCase();
  if (r === 'duplicate') return 'duplicate';
  if (['false_positive', 'false positive', 'wontfix', "won't fix", 'invalid', 'cannot_reproduce', 'cannot reproduce', 'not_a_bug', 'noise'].includes(r)) {
    return 'false_positive';
  }
  if (['benign', 'benign_positive', 'benign positive', 'expected'].includes(r)) return 'benign_positive';
  return 'true_positive';
}

const ascii = (s: string, n: number): string => {
  const v = s.replace(/[^\x20-\x7e]/g, '').replace(/\s+/g, ' ').trim();
  return v.length > n ? `${v.slice(0, n - 3)}...` : v;
};

/** The calls one SquareUP write turns into. Empty when the case is not Caver's. */
export function planCaverSync(ev: SyncEvent): CaverCall[] {
  const detectionId = caverDetectionOf(ev.externalRef);
  if (!detectionId) return [];
  const notable = `/api/slam/notables/${encodeURIComponent(detectionId)}`;
  const externalRef = { system: 'squareup', key: ev.issueKey, url: ev.issueUrl };
  switch (ev.kind) {
    case 'transition': {
      const meta = { squareup_case: ev.issueKey, squareup_status: ascii(ev.toStatus, 64) };
      const key = `sq-${ev.issueKey}-status-${ev.version}`;
      if (ev.toCategory === 'done') {
        return [{
          method: 'PATCH', path: notable, idempotencyKey: key,
          body: {
            disposition: dispositionFor(ev.resolution),
            note: ascii(`${ev.issueKey} moved to ${ev.toStatus} in SquareUP by ${ev.actorHandle}${ev.resolution ? ` (${ev.resolution})` : ''}`, 500),
            external_ref: externalRef,
            metadata: { ...meta, squareup_resolution: ascii(ev.resolution ?? '', 64) },
          },
        }];
      }
      if (ev.fromCategory === 'done') {
        return [{
          method: 'PATCH', path: notable, idempotencyKey: key,
          body: {
            status: 'in_progress',
            note: ascii(`${ev.issueKey} reopened in SquareUP by ${ev.actorHandle} (${ev.toStatus})`, 500),
            external_ref: externalRef,
            metadata: meta,
          },
        }];
      }
      // Any other move: keep Caver's copy of the status current, no note (a note
      // per column drag would be noise in the notable's thread).
      return [{ method: 'PATCH', path: notable, idempotencyKey: key, body: { external_ref: externalRef, metadata: meta } }];
    }
    case 'comment':
      return [{
        method: 'POST', path: `${notable}/notes`, idempotencyKey: `sq-${ev.issueKey}-comment-${ev.commentId}`,
        body: { body: ascii(`${ev.actorHandle} on ${ev.issueKey}: ${ev.text}`, 2000) },
      }];
    case 'assign':
      return [{
        method: 'PATCH', path: notable, idempotencyKey: `sq-${ev.issueKey}-assign-${ev.version}`,
        body: { owner: ev.assigneeHandle ?? '', external_ref: externalRef },
      }];
  }
}

/** True only when URL, key and the enable flag are all present. */
export function caverSyncEnabled(): boolean {
  return Boolean(process.env[ENABLED_ENV]?.trim() && process.env[URL_ENV]?.trim() && process.env[KEY_ENV]?.trim());
}

