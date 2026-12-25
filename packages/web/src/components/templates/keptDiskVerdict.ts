import type { BoxPriorityV1, BoxTemplateV1, KeptDiskV1, KeptDisksViewV1 } from '@idlezero/contracts';
import { heldByLine, knownValue, referenceBlockedReason } from '../../lib/boxTemplates';
import { newBoxFits } from '../lifecycle/rules';

/**
 * The one-time question "Re-attach your old data disk?" (decision Q3, design §3.3 (d)) — PURE: what the template's kept
 * data disk can do for THIS create, from the template, the kept-disk read and the form's account / region / purchase model.
 *  - `ask`: the disk is the same instance, free, in the chosen account, and fits → the radio question is offered.
 *  - `new-disk`: it cannot be re-attached → a new empty disk of the same size is created (and priced), with the reason.
 *  - `unknown`: the kept list could not be read → re-attach is disabled, a new disk is still offered (never a guess).
 *  - `not-applicable`: the template holds no kept disk.
 */
export type KeptDiskVerdict =
  | { kind: 'not-applicable' }
  | { kind: 'ask'; disk: KeptDiskV1 }
  | { kind: 'new-disk'; reason: string }
  | { kind: 'unknown'; reason: string };

export interface VerdictInput {
  template: BoxTemplateV1;
  /** The kept-disk read, or null while it has not answered. */
  view: KeptDisksViewV1 | null;
  readError: string | null;
  accountId: string | null;
  region: string;
  priority: BoxPriorityV1;
}

export function keptDiskVerdict(i: VerdictInput): KeptDiskVerdict {
  const dd = knownValue(i.template.settings.dataDisk);
  if (dd?.kind !== 'kept') return { kind: 'not-applicable' };
  // The template's own single-use reference decides first: a used-up, gone or held reference never reaches Azure.
  const refReason = referenceBlockedReason(i.template);
  if (refReason) return { kind: 'new-disk', reason: refReason };
  if (i.priority === 'on-demand') return { kind: 'new-disk', reason: 'A kept disk cannot be re-attached to an on-demand box yet.' };
  if (i.readError) return { kind: 'unknown', reason: `could not read the kept disks: ${i.readError}` };
  if (!i.view) return { kind: 'unknown', reason: 'looking for the kept disks…' };
  const unread = i.accountId ? i.view.unavailable.find((u) => u.accountId === i.accountId) : undefined;
  if (unread) return { kind: 'unknown', reason: `could not read the kept disks of ${unread.accountName}` };
  const d = i.view.disks.find((x) => x.id.toLowerCase() === dd.diskId.toLowerCase());
  if (!d) return { kind: 'new-disk', reason: 'Its old data disk is no longer in the list of kept disks.' };
  if ((d.instanceId ?? '').toLowerCase() !== dd.instanceId.toLowerCase()) {
    return { kind: 'new-disk', reason: 'A different disk sits at the old disk’s address now (it was deleted and created again), so the old data is not on it.' };
  }
  if (d.deleting) return { kind: 'new-disk', reason: 'Azure is deleting that disk right now.' };
  if (d.heldBy) return { kind: 'new-disk', reason: `That disk is ${heldByLine(d.heldBy)}, so it cannot be re-attached now.` };
  if (i.accountId && d.accountId !== i.accountId) return { kind: 'new-disk', reason: `That disk belongs to ${d.accountName}, not to the account chosen here.` };
  if (!newBoxFits(d, i.region)) return { kind: 'new-disk', reason: 'That disk does not fit the chosen region (a new box is created without a zone).' };
  return { kind: 'ask', disk: d };
}
