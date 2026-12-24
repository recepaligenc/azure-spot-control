import { BadRequestException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { runPipeline } from '../stop-evidence/pipeline';
import { canonicalJson } from '../stop-evidence/canonical';
import { defaultPolicy } from '../stop-evidence';
import type { EvidenceItem, GroupIdentity, Policy } from './types';

export type CauseFacts = Pick<EvidenceItem, 'occurredAt' | 'kind' | 'operation' | 'health' | 'worker'>;
const text = (value: string | null, reason = true) => {
  if (value === null) return null;
  const clean = Array.from(value).map(char => char.charCodeAt(0) >= 32 && char.charCodeAt(0) !== 127 ? char : '�').join('');
  return clean.length > 256 && reason ? clean.slice(0, 255) + '�' : clean.slice(0, 256);
};
export function normalizedCause(item: EvidenceItem, identity: GroupIdentity, policy: Policy = defaultPolicy()): EvidenceItem {
  const clean = item.kind === 'health' && item.health ? { ...item, health: {
    reason: typeof item.health.reason === 'string' || item.health.reason === null ? text(item.health.reason) : item.health.reason,
    reasonType: typeof item.health.reasonType === 'string' || item.health.reasonType === null ? text(item.health.reasonType) : item.health.reasonType,
    summary: typeof item.health.summary === 'string' || item.health.summary === null ? text(item.health.summary, false) : item.health.summary,
  } } : item;
  const result = runPipeline({ groupKey: 'validation', identity, items: [clean] }, policy, item.ingestedAt);
  if (!result.ok || result.rejected.length || result.arrived.length !== 1) {
    throw new BadRequestException({ code: 'invalid-stop-cause', reason: result.ok ? 'invalid-item' : result.error.error });
  }
  // Preserve only the public normalized fields, not runtime sorting/index helpers.
  const n = result.arrived[0];
  return { evidenceKey: n.evidenceKey, ingestSeq: n.ingestSeq, ingestedAt: new Date(n.ingestedMs).toISOString(),
    occurredAt: new Date(n.occurredMs).toISOString(), kind: n.kind, ownership: n.ownership, priority: n.priority,
    ...(n.operation ? { operation: n.operation } : {}), ...(n.health ? { health: n.health } : {}), ...(n.worker ? { worker: n.worker } : {}) };
}
export function causeDigest(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex');
}
export { defaultPolicy };
// Keep the pure-core dependency at the single accepted runtime normalization boundary.
export { compareTuple, emptyClassificationFacts, addClassificationFacts, classifyFacts } from '../stop-evidence/structure';
export function runtimeItem(item: EvidenceItem, identity: GroupIdentity, policy: Policy) {
  const piped = runPipeline({ groupKey: 'runtime-normalization', identity, items: [item] }, policy, item.ingestedAt);
  if (!piped.ok || piped.rejected.length || piped.arrived.length !== 1) throw new BadRequestException('Invalid recorded cause item');
  return piped.arrived[0];
}
export function runtimePolicy(policy: Policy) {
  const piped = runPipeline({ groupKey: 'runtime-normalization', identity: { status: 'unresolved', reason: 'policy-validation' }, items: [] }, policy, '2026-01-01T00:00:00.000Z');
  if (!piped.ok) throw new BadRequestException('Invalid recorded cause policy');
  return piped.policy;
}
