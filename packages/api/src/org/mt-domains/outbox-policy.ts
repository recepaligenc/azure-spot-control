import { z } from 'zod';
import type { OutboxDoc } from './domains-store';

const text = z.string().min(1).max(4096);
const epoch = z.number().int().nonnegative().safe();
const base = { eventId: z.string().regex(/^[A-Za-z0-9_.:-]{1,256}$/), orgId: text, domainId: text, ownershipEpoch: epoch, correlationId: text, at: z.string().datetime({ offset: true }) };
const eventSchema = z.discriminatedUnion('type', [
  z.object({ ...base, type: z.literal('domain.verified.v1'), accountId: text, domain: text, apexKind: z.enum(['subdomain', 'apex']) }).strict(),
  z.object({ ...base, type: z.literal('domain.unverified.v1'), domain: text, reason: z.enum(['reverify-failed', 'takeover-suspected', 'released']) }).strict(),
  z.object({ ...base, type: z.literal('domain.box-mapped.v1'), accountId: text, mappingRevision: epoch, host: text, boxAzureId: text, enabled: z.boolean() }).strict(),
  z.object({ ...base, type: z.literal('domain.box-unmapped.v1'), mappingRevision: epoch, host: text }).strict(),
  z.object({ ...base, type: z.literal('cert.lifecycle.v1'), domain: text, phase: z.enum(['order-requested', 'issued', 'renew-due', 'failed']), notAfter: z.string().datetime({ offset: true }).optional() }).strict(),
]);

export class PermanentOutboxError extends Error {
  constructor(readonly code: 'invalid-event' | 'identity-mismatch' | 'event-too-large') { super(code); }
}
/** Never includes invalid values/validation diagnostics in a log or public response. */
export function eventBytes(orgId: string, row: Pick<OutboxDoc, '_id' | 'orgId' | 'payload' | 'type'>): string {
  let bytes: string;
  try { bytes = JSON.stringify(row.payload); } catch { throw new PermanentOutboxError('invalid-event'); }
  if (!bytes || Buffer.byteLength(bytes, 'utf8') > 128 * 1024) throw new PermanentOutboxError('event-too-large');
  const checked = eventSchema.safeParse(row.payload);
  if (!checked.success) throw new PermanentOutboxError('invalid-event');
  const e = checked.data;
  if (row.orgId !== orgId || e.orgId !== orgId || e.eventId !== row._id || e.type !== row.type) throw new PermanentOutboxError('identity-mismatch');
  return bytes;
}
/** No permanent retry ceiling for transport outages. Counter stays durable across restart. */
export function retryDelayMs(attempt: number): number {
  return Math.min(300_000, 1000 * 2 ** Math.min(19, Math.max(0, attempt - 1)));
}

export const safeEventId = (value: unknown): string | null => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,256}$/.test(value) ? value : null;
export const safeEventType = (value: unknown): string => typeof value === 'string' && ['domain.verified.v1', 'domain.unverified.v1', 'domain.box-mapped.v1', 'domain.box-unmapped.v1', 'cert.lifecycle.v1'].includes(value) ? value : 'unsupported';
