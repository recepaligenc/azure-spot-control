/**
 * The express handoff link. It is a bearer credential sent to someone who is not yet our user, so these pin the
 * security properties rather than the happy path alone (§5.5, §5.1).
 */
import { issueHandoff, checkHandoff, consumeHandoff, HANDOFF_TTL_MS } from './express-handoff';

const NOW = Date.parse('2026-07-27T12:00:00.000Z');
const TARGET = { orgId: 'oA', accountId: 'acc1' };
const mint = () => issueHandoff({ handoffId: 'h1', orgId: 'oA', accountId: 'acc1', attemptId: 'a1' }, NOW);

describe('express handoff link', () => {
  it('accepts the right token for the right target, inside the window', () => {
    const { record, rawToken } = mint();
    expect(checkHandoff(record, rawToken, TARGET, NOW + 60_000)).toEqual({ ok: true });
  });

  it('NEVER stores the raw token — a leak of our store must yield nothing usable', () => {
    const { record, rawToken } = mint();
    expect(JSON.stringify(record)).not.toContain(rawToken);
    expect(record.tokenHash).toHaveLength(64); // sha-256 hex
  });

  it('rejects a wrong token BEFORE disclosing expiry or consumption — no probing oracle', () => {
    // Answering "expired" to a bad token would confirm a valid handoff exists at that id.
    const { record } = mint();
    const expired = { ...record, expiresAt: new Date(NOW - 1).toISOString(), consumedAt: new Date(NOW).toISOString() };
    expect(checkHandoff(expired, 'not-the-token', TARGET, NOW)).toEqual({ ok: false, reason: 'token-mismatch' });
  });

  it('is SINGLE-USE — a forwarded link cannot be replayed after the first admin finished', () => {
    const { record, rawToken } = mint();
    const used = consumeHandoff(record, NOW + 1000);
    expect(checkHandoff(used, rawToken, TARGET, NOW + 2000)).toEqual({ ok: false, reason: 'already-consumed' });
  });

  it('expires — a link that sat in an inbox for a week stops working', () => {
    const { record, rawToken } = mint();
    expect(checkHandoff(record, rawToken, TARGET, NOW + HANDOFF_TTL_MS + 1)).toEqual({ ok: false, reason: 'expired' });
  });

  it('refuses a link used against ANOTHER org or account — the cross-tenant case', () => {
    const { record, rawToken } = mint();
    expect(checkHandoff(record, rawToken, { orgId: 'oB', accountId: 'acc1' }, NOW)).toEqual({ ok: false, reason: 'wrong-target' });
    expect(checkHandoff(record, rawToken, { orgId: 'oA', accountId: 'acc2' }, NOW)).toEqual({ ok: false, reason: 'wrong-target' });
  });

  it('refuses when there is no record at all, rather than throwing', () => {
    expect(checkHandoff(null, 'anything', TARGET, NOW)).toEqual({ ok: false, reason: 'not-found' });
  });

  it('mints a DIFFERENT token every time — two attempts must not share a link', () => {
    expect(mint().rawToken).not.toBe(mint().rawToken);
  });
});
