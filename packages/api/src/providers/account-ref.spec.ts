/**
 * Spec for the BLOCKER #0 producer + ctx-bound resolver (account-ref.ts, seam-rewire-DESIGN §1.1.1). The
 * load-bearing isolation properties (§5.5 negative-security): the producer stamps the SERVER-RESOLVED org (never a
 * caller value), and the ctx-bound resolver REFUSES a forged/stale org id BEFORE any lookup — so a shared-subscription
 * ref can never decrypt the WRONG org's secret. Each "refused" case asserts ZERO lookup/decrypt side effect.
 */
import { accountRefFromAccountDoc, makeOrgBoundAccountDocResolver } from './account-ref';
import type { AccountDoc } from '../org/repos/accounts.repo';
import type { OrgContext } from '../org/org.service';

const ctxFor = (orgId: string): OrgContext => ({ userId: 'u', orgId, role: 'org-admin', subtreeIds: [orgId] });

const docFor = (over: Partial<AccountDoc> = {}): AccountDoc =>
  ({
    _id: 'a-1',
    orgId: 'org-A',
    name: 'prod',
    subscriptionId: 'sub-shared',
    azureTenantId: 'tenant-A',
    source: 'sp-secret',
    spClientId: 'sp-A',
    spSecretEnc: 'ENC(secretA)',
    isDefault: true,
    spOrgNonce: 'nA',
    secretExpiresAt: null,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    ...over,
  }) as AccountDoc;

describe('accountRefFromAccountDoc — the ONE sanctioned secretless producer', () => {
  it('stamps orgScopeId from the CTX (the authority) + accountRecordId from the doc, copies only non-secret fields', () => {
    const ctx = ctxFor('org-A');
    const ref = accountRefFromAccountDoc(ctx, docFor());
    expect(ref).toMatchObject({
      provider: 'azure',
      accountScopeId: 'sub-shared',
      orgScopeId: 'org-A', // from ctx, NOT from any caller value
      accountRecordId: 'a-1', // the exact AccountDoc row
      azureTenantId: 'tenant-A',
      azureSpClientId: 'sp-A',
    });
    // SECRETLESS: the encrypted secret is NEVER copied onto the ref (§5.3).
    expect(JSON.stringify(ref)).not.toContain('ENC(');
    const asRecord = ref as unknown as Record<string, unknown>;
    expect(asRecord.spSecret).toBeUndefined();
    expect(asRecord.spSecretEnc).toBeUndefined();
  });

  it('REFUSES (throws) when the doc org ≠ the ctx org — a misrouted doc can never become a cross-org ref', () => {
    const ctx = ctxFor('org-A');
    const foreignDoc = docFor({ orgId: 'org-B', _id: 'a-B' }); // a doc belonging to ANOTHER org
    expect(() => accountRefFromAccountDoc(ctx, foreignDoc)).toThrow(/org does not match/i);
  });
});

describe('makeOrgBoundAccountDocResolver — ctx is the authority, the ref is untrusted input (IDOR defense)', () => {
  it('resolves the doc when the ref orgScopeId MATCHES the ctx (the safe, org-collection-scoped path)', async () => {
    const ctx = ctxFor('org-A');
    const lookup = jest.fn(async (_ctx: OrgContext, id: string) => (id === 'a-1' ? docFor() : null));
    const resolve = makeOrgBoundAccountDocResolver(ctx, lookup);
    const ref = accountRefFromAccountDoc(ctx, docFor());
    const got = await resolve(ref);
    expect(got?._id).toBe('a-1');
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(lookup).toHaveBeenCalledWith(ctx, 'a-1'); // scoped to the CTX, never the ref's claimed org
  });

  it('NEGATIVE (wrong-org-secret-decrypt refused): a FORGED orgScopeId ≠ ctx → null, ZERO lookup (no cross-org decrypt)', async () => {
    const ctx = ctxFor('org-A');
    const lookup = jest.fn(async () => docFor({ orgId: 'org-B', spSecretEnc: 'ENC(secretB)' }));
    const resolve = makeOrgBoundAccountDocResolver(ctx, lookup);
    // an attacker/bug puts org-B on a ref handed to org-A's resolver — the must-match hint disagrees with the ctx.
    const forged = { provider: 'azure' as const, accountScopeId: 'sub-shared', orgScopeId: 'org-B', accountRecordId: 'a-B' };
    const got = await resolve(forged);
    expect(got).toBeNull(); // NO doc resolved → NO secret can be decrypted for the wrong org
    expect(lookup).not.toHaveBeenCalled(); // refused BEFORE any lookup — zero side effect (org-B's secret untouched)
  });

  it('NEGATIVE (shared-subscription confusion): two orgs share accountScopeId; the resolver still scopes by ctx only', async () => {
    // org-A and org-B share `sub-shared`. org-A's resolver, handed a ref naming org-A, must read ONLY org-A's row.
    const ctxA = ctxFor('org-A');
    const lookupA = jest.fn(async (_c: OrgContext, id: string) => (id === 'a-1' ? docFor() : null));
    const resolveA = makeOrgBoundAccountDocResolver(ctxA, lookupA);
    const refA = accountRefFromAccountDoc(ctxA, docFor());
    const got = await resolveA(refA);
    expect(got?.spSecretEnc).toBe('ENC(secretA)'); // org-A's own secret, never org-B's, despite the shared subscription
    // and a stale ref from org-B aimed at org-A's resolver is refused (covered above) — the subscription is NOT the key.
    expect(lookupA).toHaveBeenCalledWith(ctxA, 'a-1');
  });
});
