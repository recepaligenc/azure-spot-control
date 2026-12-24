import type { VmDisk } from '../api';

/**
 * How a managed disk's data-at-rest encryption reads to a person.
 *
 * THE ONE THING THIS MUST NOT SAY. A managed Azure disk is ALWAYS encrypted at rest — there is no "off". So the
 * question is never *whether* the data is encrypted, only *whose key* does it, and `unknown` means we could not
 * read which key, not that the disk is exposed. Wording that lets a reader infer "unencrypted" from `unknown`
 * would be a false security signal, which is worse than showing nothing at all.
 *
 * `platform` is the default and by far the common case, so it stays quiet: a plain label, no colour, no warning.
 * `customer` and `double` are deliberate choices somebody made and are worth naming plainly. Only `unknown` is
 * dimmed, because it is the absence of an answer rather than an answer.
 */
export interface DiskEncryptionLabel {
  text: string;
  /** true only for `unknown` — the UI dims it, because it is a missing reading and not a property of the disk. */
  dim: boolean;
}

export function diskEncryptionLabel(encryption: VmDisk['encryption']): DiskEncryptionLabel {
  switch (encryption) {
    case 'customer':
      return { text: 'your key', dim: false };
    case 'double':
      return { text: 'Azure + your key', dim: false };
    case 'platform':
      return { text: 'Azure key', dim: false };
    default:
      // Includes `unknown` AND any value a future Azure API adds that this build does not know. Both are the same
      // thing to a reader — we cannot say which key — and neither is a claim about the data being unprotected.
      return { text: 'key unknown', dim: true };
  }
}

/**
 * The footnote the card shows once, under the disks.
 *
 * It exists because a per-row label alone invites the wrong reading: three rows saying "Azure key" and one saying
 * "key unknown" looks like a comparison of protected against unprotected. One sentence removes that reading.
 */
export const DISK_ENCRYPTION_NOTE =
  'Disks are always encrypted at rest — this says which key does it, not whether it is on.';
