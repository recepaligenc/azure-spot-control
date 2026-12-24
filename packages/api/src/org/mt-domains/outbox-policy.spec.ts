import { eventBytes, PermanentOutboxError, retryDelayMs } from './outbox-policy';
import type { OutboxDoc } from './domains-store';
const valid = (): OutboxDoc => ({ _id: 'event1', orgId: 'oabc', type: 'domain.unverified.v1', state: 'pending', createdAt: '2026-11-02T00:00:00Z',
  payload: { type: 'domain.unverified.v1', eventId: 'event1', orgId: 'oabc', domainId: 'd1', ownershipEpoch: 1, domain: 'example.test', reason: 'released', correlationId: 'c1', at: '2026-11-02T00:00:00Z' } });
describe('durable outbox delivery policy', () => {
  it('keeps event identity and serialization for consumers', () => { const row = valid(); expect(JSON.parse(eventBytes('oabc', row))).toEqual(row.payload); });
  it('backs off, caps, and never turns an outage into permanent failure', () => {
    expect([1, 2, 3, 10, 10000].map(retryDelayMs)).toEqual([1000, 2000, 4000, 300000, 300000]);
  });
  it.each(['orgId', '_id', 'type'] as const)('rejects source/payload %s mismatch without diagnostics', field => {
    const row = { ...valid(), [field]: 'foreign' } as OutboxDoc;
    expect(() => eventBytes('oabc', row)).toThrow('identity-mismatch');
  });
  it('rejects unsupported shapes and does not disclose poisoned values', () => {
    const row = valid(); (row.payload as unknown as Record<string, unknown>).secret = 'never-log-this';
    try { eventBytes('oabc', row); throw Error('accepted'); } catch (e) { expect(e).toBeInstanceOf(PermanentOutboxError); expect(String(e)).not.toContain('never-log-this'); }
  });
  it('rejects oversized envelopes before serialization reaches a broker', () => {
    const row = valid(); row.payload.correlationId = 'x'.repeat(129 * 1024);
    expect(() => eventBytes('oabc', row)).toThrow('event-too-large');
  });
});
