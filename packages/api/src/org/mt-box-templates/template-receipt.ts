import type { BoxTemplateV1 } from '@idlezero/contracts';

/** The box a delete is about to remove, as the delete path knows it. */
export interface ReceiptTarget {
  boxId: string;
  azureId: string;
  /** The instance id the delete is bound to (`op.vmId`); '' / null for a mock box. */
  vmId: string | null;
  kind: 'mock' | 'real';
}

/**
 * The delete RECEIPT rule (design §3.2 "Receipt (R2-06/R3-07)"): a template saved from THIS box and THIS machine — the
 * source box id and ARM id must match, and for a REAL box the source `vmId` must equal the VM instance the delete is bound
 * to. There is NO null branch: a real template without an observed `vmId` can never match (it was refused at save).
 */
export function receiptMatches(template: Pick<BoxTemplateV1, 'source'>, target: ReceiptTarget): boolean {
  const s = template.source;
  if (s.boxId !== target.boxId || s.azureId !== target.azureId) return false;
  if (target.kind === 'mock') return s.kind === 'mock';
  return s.kind === 'real' && !!s.vmId && !!target.vmId && s.vmId === target.vmId;
}

/**
 * F1-01 (identity-bound choice): the data disks a delete may act on are EXACTLY those the dialog showed when the person
 * chose delete/keep. A disk present at execution but not in the list is KEPT and reported "appeared after you confirmed —
 * kept" (decision `keep-unlisted`); an empty list with choice `delete` deletes nothing. Ids compare lower-cased.
 */
export function applyIdentityBoundChoice<D extends { id: string; instanceId: string | null }>(
  choice: 'delete' | 'keep',
  listed: ReadonlyArray<{ id: string; instanceId: string }>,
  present: readonly D[],
): Array<{ disk: D; decision: 'delete' | 'keep-by-choice' | 'keep-unlisted' }> {
  const key = (id: string, instanceId: string | null) => `${id.toLowerCase()}\u0000${instanceId ?? ''}`;
  const shown = new Set(listed.map((l) => key(l.id, l.instanceId)));
  return present.map((disk) => {
    if (!shown.has(key(disk.id, disk.instanceId))) return { disk, decision: 'keep-unlisted' as const };
    return { disk, decision: choice === 'delete' ? ('delete' as const) : ('keep-by-choice' as const) };
  });
}
