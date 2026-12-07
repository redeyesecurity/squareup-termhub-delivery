/**
 * Key custody for the backup envelope (SQ-342 / #90 item 3).
 *
 * docs/BACKUPS.md says it plainly: lose SQUAREUP_BACKUP_KEY and every backup is
 * noise. So a second copy has to live somewhere the deploy secret store is not,
 * and two problems come with that copy:
 *
 *   1. Nobody can tell whether the offline copy is still the right one without
 *      revealing it, or restoring with it and waiting to be told no.
 *   2. The moment the key is ever rotated, the bucket holds artefacts under two
 *      different keys with nothing on them saying which is which, and the only
 *      symptom is an opaque GCM authentication failure.
 *
 * A key check value solves both. It is HMAC-SHA256 of a fixed public label
 * under the key, truncated: a short public fingerprint that two people can
 * compare out loud, that is stamped on every artefact as it is uploaded, and
 * that reveals nothing about the key it came from.
 *
 * Truncation is deliberate. Eight hex characters is enough to tell two keys
 * apart and far too little to attack; publishing a full HMAC of a known string
 * is safe but there is no reason to publish more than the job needs.
 */
import { createHmac } from 'node:crypto';

/** Public, fixed, and part of the format: changing it invalidates every recorded KCV. */
export const KCV_LABEL = 'squareup-backup-key-check-v1';

/** S3 object metadata key carrying the KCV. Lowercase: S3 lowercases metadata names. */
export const KCV_METADATA_KEY = 'key-check';

/**
 * @param {string} keyHex 32 bytes as 64 hex characters
 * @returns {string} 8 lowercase hex characters
 */
export function keyCheckValue(keyHex) {
  if (typeof keyHex !== 'string' || !/^[0-9a-fA-F]{64}$/.test(keyHex)) {
    throw new Error('backup key must be 32 bytes as 64 hex characters');
  }
  return createHmac('sha256', Buffer.from(keyHex, 'hex')).update(KCV_LABEL).digest('hex').slice(0, 8);
}

/**
 * Turn a decryption failure into a diagnosis.
 *
 * AES-GCM fails one way for a corrupt artefact and a wrong key, and the message
 * ("Unsupported state or unable to authenticate data") says neither. If the
 * artefact recorded which key wrote it, the difference is knowable, and the
 * operator is being asked to find a key rather than to doubt the bytes.
 *
 * @param {string|null|undefined} artefactKcv KCV stamped on the artefact, if any
 * @param {string} suppliedKeyHex the key that just failed
 */
export function decryptFailureAdvice(artefactKcv, suppliedKeyHex) {
  let mine;
  try { mine = keyCheckValue(suppliedKeyHex); } catch { return 'the supplied backup key is not 32 bytes of hex.'; }
  if (!artefactKcv) {
    return `this artefact carries no key-check stamp, so it predates SQ-342 and cannot say which key wrote it. `
      + `The key supplied has check value ${mine}. If it is the current key, try the offline copy.`;
  }
  if (artefactKcv === mine) {
    return `the key is right (check value ${mine}), so the artefact itself is damaged. `
      + `Compare its sha256 metadata against the bytes on disk and try an adjacent artefact.`;
  }
  return `WRONG KEY. This artefact was written under key ${artefactKcv}; the key supplied is ${mine}. `
    + `Use the copy in custody for ${artefactKcv}, not the current deploy key.`;
}
