/** Published correction views. A cursor belongs to one immutable publication, never a moving feed. */
export interface StopCauseCursor { publicationId: string; afterOrdinal: number }
export interface StopCauseEntry {
  revisionId: string; groupId: string; episodeKey: string; revision: number;
  classification: 'unresolved' | 'deallocated' | 'tool-stopped' | 'externally-stopped' | 'unexplained'
    | 'evicted' | 'evicted-provisional' | 'platform-maintenance' | 'host-failure' | 'interrupted';
  state: 'provisional' | 'final'; retired: boolean;
  firstAnchorAt: string; lastAnchorAt: string; recoveredAt?: string;
  policyVersion: string;
  coverage?: { horizon: string; status: 'retained' | 'limited'; reason?: 'retention-horizon' };
}
export interface StopCausePage {
  publicationId: string | null; generation: number | null; pending: boolean; effectsPending: boolean;
  provenance: 'durable'; replayable: boolean;
  entries: StopCauseEntry[]; next: StopCauseCursor | null;
}
/** VM-scoped summaries include only groups bound to the requested current incarnation.
 * Unobserved VM identity and unattributable groups contribute no count (coverage: none). */
export interface StopCauseSummary {
  from: string; to: string; provenance: 'durable'; coverage: 'none' | 'partial' | 'retained';
  confirmed: number; provisional: number; limited: number; groups: number; pendingGroups: number;
  recoveries?: number;
}
export type StopCauseMarker = { provenance: 'legacy' } | { provenance: 'durable'; classification: string; coverage?: StopCauseEntry['coverage'] };

export type StopCauseProvenance = { status: 'legacy' } | {
  status: 'durable'; revisionId: string; groupId: string; classification: StopCauseEntry['classification'];
  state: StopCauseEntry['state']; retired: boolean; recoveredAt?: string; coverage?: StopCauseEntry['coverage'];
};
const STOP_CLASSES: ReadonlySet<string> = new Set<StopCauseEntry['classification']>([
  'unresolved', 'deallocated', 'tool-stopped', 'externally-stopped', 'unexplained', 'evicted',
  'evicted-provisional', 'platform-maintenance', 'host-failure', 'interrupted',
]);
/** Read projection only, never classification: incomplete historical metadata cannot become verified evidence. */
export interface StopCauseAuditFields { action: string; stopRevisionId?: string; stopGroupId?: string;
  stopDigest?: string; stopClass?: string; stopState?: string; stopRetired?: boolean; stopRecoveredAt?: Date | string;
  stopCoverage?: StopCauseEntry['coverage'] }
export function stopCauseProvenance(row: StopCauseAuditFields): StopCauseProvenance | undefined {
  if (!['evicted', 'recovered', 'stop-cause-corrected'].includes(row.action)) return undefined;
  const hex = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
  if (row.action !== 'stop-cause-corrected' || !hex(row.stopRevisionId) || !hex(row.stopGroupId) || !hex(row.stopDigest) ||
    !row.stopClass || !STOP_CLASSES.has(row.stopClass) || !['provisional', 'final'].includes(row.stopState ?? '') || typeof row.stopRetired !== 'boolean') return { status: 'legacy' };
  let recoveredAt: string | undefined;
  if (row.stopCoverage && (!['retained', 'limited'].includes(row.stopCoverage.status) ||
    !Number.isFinite(Date.parse(row.stopCoverage.horizon)) ||
    (row.stopCoverage.status === 'limited' && (row.stopCoverage.reason !== 'retention-horizon' || row.stopClass !== 'unresolved')))) return { status: 'legacy' };
  if (row.stopRecoveredAt !== undefined) {
    const date = row.stopRecoveredAt instanceof Date ? row.stopRecoveredAt : new Date(row.stopRecoveredAt);
    if (!Number.isFinite(date.getTime())) return { status: 'legacy' };
    recoveredAt = date.toISOString();
  }
  return { status: 'durable', revisionId: row.stopRevisionId, groupId: row.stopGroupId,
    classification: row.stopClass as StopCauseEntry['classification'], state: row.stopState as StopCauseEntry['state'],
    retired: row.stopRetired, ...(recoveredAt ? { recoveredAt } : {}), ...(row.stopCoverage ? { coverage: {
      horizon: new Date(row.stopCoverage.horizon).toISOString(), status: row.stopCoverage.status,
      ...(row.stopCoverage.status === 'limited' ? { reason: 'retention-horizon' as const } : {}),
    } } : {}) };
}

/** Shared wording for real and simulated correction notices; arbitrary audit detail is never echoed. */
export function stopCauseNotice(row: StopCauseAuditFields, vm: string): { kind: 'eviction' | 'health'; text: string; stopCause: StopCauseProvenance } {
  const cause = stopCauseProvenance(row) ?? { status: 'legacy' as const };
  if (cause.status !== 'durable') return { kind: 'health', text: `${vm}: unverified stop report (legacy).`, stopCause: cause };
  if (cause.retired) return { kind: 'health', text: `${vm}: previous stop classification was retracted.`, stopCause: cause };
  if (cause.coverage?.status === 'limited') return { kind: 'health', text: `${vm}: stop cause is unresolved because required evidence passed the retention horizon.`, stopCause: cause };
  const classification = cause.classification.replace(/-/g, ' ');
  return { kind: cause.classification === 'evicted' && cause.state === 'final' ? 'eviction' : 'health',
    text: cause.recoveredAt ? `${vm} recovered after a stop classified as ${classification}.`
      : `${vm}: stop classified as ${classification} (${cause.state}).`, stopCause: cause };
}
