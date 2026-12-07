#!/usr/bin/env node
/**
 * Print the check value of a backup key (SQ-342 / #90 item 3).
 *
 * Custody means a second copy of SQUAREUP_BACKUP_KEY exists somewhere the
 * deploy secret store is not, because the doc is right that losing it turns
 * every backup into noise. A second copy raises one question immediately: is
 * the copy in the safe still the key the bucket was written with?
 *
 * Answering it by restoring is slow and answering it by comparing the keys
 * means both people handling the key. A check value answers it in eight
 * characters that are safe to say out loud, paste into a ticket, or write on
 * the envelope the offline copy lives in.
 *
 *   node scripts/backup-key-check.mjs                 # the key in the environment
 *   node scripts/backup-key-check.mjs <64-hex>        # a copy, to compare
 *
 * Compare, do not transmit. If the two check values differ, the offline copy is
 * stale and every artefact written since the rotation needs the current key.
 */
import { backups } from '../infra/backups-config.mjs';
import { keyCheckValue } from './lib/backup-key.mjs';

const supplied = process.argv[2];
const keyHex = supplied ?? process.env[backups.encryptionKeyName];
if (!keyHex) {
  console.error(`${backups.encryptionKeyName} is not set, and no key was given on the command line.`);
  process.exit(2);
}
try {
  console.log(keyCheckValue(keyHex));
} catch (e) {
  console.error(String(e.message));
  process.exit(2);
}
