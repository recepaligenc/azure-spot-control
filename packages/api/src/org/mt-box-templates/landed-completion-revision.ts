import { createHash } from 'node:crypto';
/** Opaque confirmation token for the exact identity, manifest and unresolved parts shown to the operator. */
export function landedCompletionRevision(row: Record<string, unknown>): string {
  return createHash('sha256').update(JSON.stringify([
    row._id, row.createId ?? null, row.azureId, row.accountId, row.createRequestId, row.payloadHash, row.createState,
    row.createdVmId ?? null, row.createdOsDiskId ?? null, row.createHoldId ?? null,
    row.createProgress ?? null, row.createLeftovers ?? [],
  ])).digest('hex');
}
