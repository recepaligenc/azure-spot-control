/**
 * Plain words for a quarantine reason code — what the audit trail (and so the box Timeline) says, never the code itself
 * (codex 2026-10-21 R3-2). The codes come from `MtReconcileService.determineQuarantineReason`: `tag-drift` (still marked
 * by the app, outside this org's claim), `not-found` (the read found no managed VM — deleted, untagged or no longer
 * readable; never stated as a deletion), `unknown` (the probe failed). Rows written before 2026-10-21 carry two older
 * codes, read as their closest current meaning: `vm-deleted` → the `not-found` words, `spotOrg-removed` → the
 * `tag-drift` words. The web shows the same words for the stored field (`quarantineReasonText`,
 * packages/web/src/components/SaasBoxes.tsx) — keep the two in step.
 */
export function quarantineReasonWords(reason: string | null | undefined): string {
  if (reason === 'tag-drift' || reason === 'spotOrg-removed') return 'its workspace tag changed outside the app';
  if (reason === 'not-found' || reason === 'vm-deleted') return 'not found — deleted, untagged or no longer readable';
  return 'reason unknown';
}
