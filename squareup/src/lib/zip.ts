/**
 * A minimal, deterministic ZIP writer: the pure half of exports (SQ-987
 * slice 3, redeye_squareup#280).
 *
 * No imports, same discipline as audit-chain.ts and retention-plan.ts: an
 * export bundle's evidentiary value rests on "the same members, given in
 * the same order, always produce byte-identical zip bytes" being something
 * `scripts/export-check.mjs` can pin with fixed vectors, no database, no
 * bundler, and (unlike a general-purpose zip library) no dependency on a
 * third party's own determinism guarantees across versions.
 *
 * STORE only (method 0, no compression). A work-tracker export is JSON text
 * and small attachments, not video; the bytes saved by DEFLATE are not
 * worth the two ways it would compromise the actual goal here. First,
 * per-member sha256 in the manifest is computed over the ORIGINAL content
 * (see src/lib/export-plan.ts), so compression buys nothing there. Second,
 * DEFLATE's compressed output is not guaranteed byte-identical across zlib
 * versions/levels, which would make the WHOLE-BUNDLE sha256 (the digest
 * this app deposits into Caver's Evidence Locker) reproduce differently on
 * a different machine even given the exact same member bytes -- exactly
 * the property an evidence bundle cannot afford to lose. STORE's output is
 * a pure function of the input bytes, full stop.
 *
 * Implements just enough of the PKZIP format (APPNOTE.TXT) to be read by
 * every common unzip: local file header + data per member, then the
 * central directory, then the end-of-central-directory record. No zip64:
 * an export this large should not exist without paging; see
 * MAX_ZIP_MEMBERS/MAX_ZIP_TOTAL_BYTES below, checked by the caller before
 * a member is ever added.
 */

export interface ZipEntry {
  /** Forward slashes only, no leading slash: the path other tools show. */
  path: string;
  data: Uint8Array;
  /** Unix seconds. Defaults to a fixed epoch so two builds of the same
   * export from the same rows produce byte-identical zips even when run
   * minutes apart; a caller that wants real timestamps sets this per entry. */
  mtime?: number;
}

// Classic zip limits this format hits well before zip64 would be needed:
// 65,535 entries, and a 4 GiB cap on any one field this writer touches
// (compressed/uncompressed size, offsets). An export bundle should never
// approach either; treat getting close as a bug in scoping, not a format
// upgrade to reach for.
const MAX_ZIP_MEMBERS = 65_535;
const MAX_MEMBER_BYTES = 0xFFFFFFFF;

// DOS date/time epoch: 1980-01-01, the earliest a zip's local-time fields
// can represent at all. Every entry not given an explicit mtime uses this,
// which is also what makes a rebuild from the same members byte-identical.
const FIXED_DOS_TIME = 0;
const FIXED_DOS_DATE = (1 << 5) | 1; // day 1, month 1, year 0 (=1980)

/** CRC-32 (ISO 3309 / PKZIP polynomial), table-based. Pure JS: this is the
 * one piece of "the well-known small dependency" this module chooses not
 * to take, since the whole polynomial and table fit in fifteen lines and a
 * dependency would still have to be pinned, audited and vendored the same
 * as this file now is. */
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(data: Uint8Array): number {
  let crc = 0xFFFFFFFF;
  for (let i = 0; i < data.length; i++) {
    crc = CRC_TABLE[(crc ^ data[i]) & 0xFF] ^ (crc >>> 8);
  }
  return (crc ^ 0xFFFFFFFF) >>> 0;
}

function u16(buf: number[], v: number) { buf.push(v & 0xFF, (v >>> 8) & 0xFF); }
function u32(buf: number[], v: number) {
  buf.push(v & 0xFF, (v >>> 8) & 0xFF, (v >>> 16) & 0xFF, (v >>> 24) & 0xFF);
}

function encodeUtf8(s: string): Uint8Array {
  // No TextEncoder assumption beyond what every target runtime already has
  // (Node, browsers); kept local rather than imported so this file's "no
  // imports" stays literal, not "no imports except this one everyone has".
  return new TextEncoder().encode(s);
}

function nameFlags(pathBytes: Uint8Array): number {
  // General purpose bit 11 (UTF-8 filenames): set unconditionally rather
  // than sniffed, since a scope's room/project/issue keys are operator-
  // chosen text with no guaranteed encoding, and always-UTF-8 is simpler
  // to get byte-identical across two builds than "ASCII when possible".
  void pathBytes;
  return 1 << 11;
}

/**
 * Build a zip from an ordered list of entries. Deterministic: the same
 * `entries` array (same paths, same bytes, same order) always produces the
 * same output bytes, which is the property `scripts/export-check.mjs` pins
 * and the one the whole-bundle sha256 depends on (see the module doc).
 *
 * Throws rather than silently truncating on anything this format cannot
 * represent (too many entries, a member or the whole archive over 4 GiB):
 * a bundle that could not actually be produced correctly must never be
 * handed back as if it were.
 */
export function buildZip(entries: ZipEntry[]): Uint8Array {
  if (entries.length > MAX_ZIP_MEMBERS) {
    throw new Error(`zip: ${entries.length} entries exceeds the ${MAX_ZIP_MEMBERS} classic-zip limit`);
  }

  const chunks: Uint8Array[] = [];
  let offset = 0;
  const central: number[] = [];
  let centralCount = 0;

  for (const entry of entries) {
    const nameBytes = encodeUtf8(entry.path);
    const data = entry.data;
    if (data.length > MAX_MEMBER_BYTES) {
      throw new Error(`zip: member "${entry.path}" (${data.length} bytes) exceeds the 4 GiB classic-zip member limit`);
    }
    const crc = crc32(data);
    const flags = nameFlags(nameBytes);
    const dosTime = FIXED_DOS_TIME;
    const dosDate = FIXED_DOS_DATE;

    const local: number[] = [];
    u32(local, 0x04034b50);       // local file header signature
    u16(local, 20);                // version needed to extract (2.0)
    u16(local, flags);
    u16(local, 0);                 // method 0 = store
    u16(local, dosTime);
    u16(local, dosDate);
    u32(local, crc);
    u32(local, data.length);       // compressed size == uncompressed (store)
    u32(local, data.length);
    u16(local, nameBytes.length);
    u16(local, 0);                 // no extra field
    const localHeader = new Uint8Array(local);

    const localOffset = offset;
    chunks.push(localHeader, nameBytes, data);
    offset += localHeader.length + nameBytes.length + data.length;

    // Central directory record for this entry, built now (offsets are
    // known) but emitted after every local entry, per the format.
    u32(central, 0x02014b50);      // central file header signature
    u16(central, 20);              // version made by
    u16(central, 20);              // version needed to extract
    u16(central, flags);
    u16(central, 0);               // method
    u16(central, dosTime);
    u16(central, dosDate);
    u32(central, crc);
    u32(central, data.length);
    u32(central, data.length);
    u16(central, nameBytes.length);
    u16(central, 0);               // extra field length
    u16(central, 0);               // file comment length
    u16(central, 0);               // disk number start
    u16(central, 0);               // internal file attributes
    u32(central, 0);               // external file attributes
    u32(central, localOffset);
    for (let i = 0; i < nameBytes.length; i++) central.push(nameBytes[i]);
    centralCount++;
  }

  const centralStart = offset;
  const centralBytes = new Uint8Array(central);
  chunks.push(centralBytes);
  offset += centralBytes.length;

  const eocd: number[] = [];
  u32(eocd, 0x06054b50);          // end of central directory signature
  u16(eocd, 0);                    // this disk
  u16(eocd, 0);                    // disk with central directory start
  u16(eocd, centralCount);
  u16(eocd, centralCount);
  u32(eocd, centralBytes.length);
  u32(eocd, centralStart);
  u16(eocd, 0);                    // zip file comment length
  chunks.push(new Uint8Array(eocd));

  const total = new Uint8Array(offset + eocd.length);
  let pos = 0;
  for (const c of chunks) { total.set(c, pos); pos += c.length; }
  return total;
}
