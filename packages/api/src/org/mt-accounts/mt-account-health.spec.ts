import { classifyMtAccountHealth, mtHasStoredSecret, mtIsSecretExpired } from './mt-account-health';

const DAY = 86_400_000;
const now = Date.UTC(2026, 6, 1); // fixed clock
const at = (days: number) => new Date(now + days * DAY);

const acct = (over: Partial<Parameters<typeof classifyMtAccountHealth>[0]> = {}) => ({
  source: 'sp-secret' as const,
  lastError: null,
  lastTokenOkAt: new Date(now - DAY),
  secretExpiresAt: null,
  ...over,
});

describe('classifyMtAccountHealth (org-scoped credential health)', () => {
  it('Express uses vendor application credentials and ignores a stale customer secret expiry', () => {
    const a = acct({source:'express-app',secretExpiresAt:at(-5)});
    expect(mtHasStoredSecret(a.source)).toBe(false);
    expect(classifyMtAccountHealth(a,now)).toMatchObject({status:'ok',secretDaysLeft:null});
  });
  it('healthy sp-secret (token ok, no expiry) → ok', () => {
    const h = classifyMtAccountHealth(acct(), now);
    expect(h.status).toBe('ok');
    expect(h.secretDaysLeft).toBeNull();
  });

  it('healthy WIF (secretless, token ok) → ok, no secret states', () => {
    const h = classifyMtAccountHealth(acct({ source: 'wif', secretExpiresAt: at(-5) }), now);
    expect(h.status).toBe('ok'); // wif ignores secretExpiresAt (no stored secret)
    expect(h.secretDaysLeft).toBeNull();
  });

  it('a token error → token-error, surfacing the (sanitized) reason', () => {
    const h = classifyMtAccountHealth(acct({ source: 'wif', lastError: 'session check failed' }), now);
    expect(h.status).toBe('token-error');
    expect(h.detail).toContain('session check failed');
  });

  it('sp-cert past expiry → secret-expired (reports days since), for both sp-cert and sp-secret', () => {
    expect(classifyMtAccountHealth(acct({ source: 'sp-cert', secretExpiresAt: at(-3) }), now).status).toBe('secret-expired');
    const h = classifyMtAccountHealth(acct({ source: 'sp-secret', secretExpiresAt: at(-3) }), now);
    expect(h.status).toBe('secret-expired');
    expect(h.secretDaysLeft).toBe(-3);
  });

  it('sp secret expiring within 30d → secret-expiring; beyond → ok', () => {
    expect(classifyMtAccountHealth(acct({ secretExpiresAt: at(30) }), now).status).toBe('secret-expiring');
    expect(classifyMtAccountHealth(acct({ secretExpiresAt: at(1) }), now).status).toBe('secret-expiring');
    const ok = classifyMtAccountHealth(acct({ secretExpiresAt: at(31) }), now);
    expect(ok.status).toBe('ok');
    expect(ok.secretDaysLeft).toBe(31);
  });

  it('an expired secret OUTRANKS a token error (re-key is the root-cause fix)', () => {
    const h = classifyMtAccountHealth(acct({ secretExpiresAt: at(-1), lastError: 'AADSTS7000222' }), now);
    expect(h.status).toBe('secret-expired');
  });

  it('never checked (no token, no error) → unchecked', () => {
    const h = classifyMtAccountHealth(acct({ source: 'wif', lastTokenOkAt: null, lastError: null }), now);
    expect(h.status).toBe('unchecked');
  });

  it('boundary: secret expiring exactly now → secret-expired, "expired today"', () => {
    const h = classifyMtAccountHealth(acct({ secretExpiresAt: new Date(now) }), now);
    expect(h.status).toBe('secret-expired');
    expect(h.detail).toBe('SP credential expired today — re-key it');
    expect(h.secretDaysLeft).toBe(0);
  });

  // ── cost-blocked (PERMISSIONS-AT-CONNECT D4): a DURABLE cost failure is an ATTENTION state ──
  it('signs in + durable cost failure (forbidden) → cost-blocked, degraded-not-down detail names the overpayment risk', () => {
    const h = classifyMtAccountHealth(acct({ lastCostError: 'billed-cost access forbidden — grant “Cost Management Reader” on the subscription', lastCostErrorCategory: 'forbidden' }), now);
    expect(h.status).toBe('cost-blocked');
    expect(h.detail).toMatch(/spend untracked|overpayment/i);
  });

  it('unauthorized (cost API rejected the subscription) → cost-blocked with the subscription-type detail', () => {
    const h = classifyMtAccountHealth(acct({ lastCostError: 'billed-cost access rejected by Azure Cost Management — not a role issue', lastCostErrorCategory: 'unauthorized' }), now);
    expect(h.status).toBe('cost-blocked');
    expect(h.detail).toMatch(/subscription type/i);
  });

  it('TRANSIENT cost failure NEVER escalates health (retried by the negative-cache cadence)', () => {
    const h = classifyMtAccountHealth(acct({ lastCostError: 'billed-cost service unavailable — transient; retry later', lastCostErrorCategory: 'transient' }), now);
    expect(h.status).toBe('ok');
  });

  it('cost-blocked requires a CURRENT sign-in — a never-probed account stays unchecked even with stale cost markers', () => {
    const h = classifyMtAccountHealth(acct({ source: 'wif', lastTokenOkAt: null, lastError: null, lastCostError: 'x', lastCostErrorCategory: 'forbidden' }), now);
    expect(h.status).toBe('unchecked');
  });

  it('precedence: role-blocked OUTRANKS cost-blocked; cost-blocked OUTRANKS secret-expiring', () => {
    const both = classifyMtAccountHealth(acct({ lastRoleError: 'The account lacks permission for this operation', lastCostErrorCategory: 'forbidden', lastCostError: 'x' }), now);
    expect(both.status).toBe('role-blocked');
    const withExpiring = classifyMtAccountHealth(acct({ secretExpiresAt: at(10), lastCostErrorCategory: 'forbidden', lastCostError: 'x' }), now);
    expect(withExpiring.status).toBe('cost-blocked');
  });

  it('ACK (unauthorized only) suppresses the cost escalation INPUT — the classifier recomputes: secret-expiring still surfaces; ok carries the acknowledged detail', () => {
    const suppressedToExpiring = classifyMtAccountHealth(acct({ secretExpiresAt: at(10), lastCostErrorCategory: 'unauthorized', lastCostError: 'x', costAcknowledged: true }), now);
    expect(suppressedToExpiring.status).toBe('secret-expiring');
    const suppressedToOk = classifyMtAccountHealth(acct({ lastCostErrorCategory: 'unauthorized', lastCostError: 'x', costAcknowledged: true }), now);
    expect(suppressedToOk.status).toBe('ok');
    expect(suppressedToOk.detail).toMatch(/acknowledged/i);
  });

  it('ack does NOT apply to forbidden (the remedy exists — grant the role)', () => {
    const h = classifyMtAccountHealth(acct({ lastCostErrorCategory: 'forbidden', lastCostError: 'x', costAcknowledged: true }), now);
    expect(h.status).toBe('cost-blocked');
  });

  it('mtHasStoredSecret: sp-cert/sp-secret yes, wif no', () => {
    expect(mtHasStoredSecret('sp-cert')).toBe(true);
    expect(mtHasStoredSecret('sp-secret')).toBe(true);
    expect(mtHasStoredSecret('wif')).toBe(false);
  });

  it('mtIsSecretExpired matches the finance-layer boundary (<= now, wif never)', () => {
    expect(mtIsSecretExpired({ source: 'sp-secret', secretExpiresAt: at(-1) }, now)).toBe(true);
    expect(mtIsSecretExpired({ source: 'sp-secret', secretExpiresAt: at(1) }, now)).toBe(false);
    expect(mtIsSecretExpired({ source: 'wif', secretExpiresAt: at(-1) }, now)).toBe(false);
  });
});
