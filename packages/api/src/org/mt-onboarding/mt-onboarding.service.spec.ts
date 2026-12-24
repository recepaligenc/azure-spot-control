/**
 * MtOnboardingService — the orchestration adversarial/negative suite (the gap codex flagged: the pure modules were
 * tested but the service that wires the bind FSM + permission classifier + the GATE-D/Deferred seams was NOT). Every
 * port is a FAKE (no creds, no live cloud — the SAFE slice). The cases prove the §5 threat families + the §6
 * no-silent-downgrade rule + the install-hijack / single-use / account-mismatch guards: each asserts the exact status
 * AND that no account is written on a rejected request.
 */
import { MtOnboardingService } from './mt-onboarding.service';
import { InProcessOnboardingEvents } from './onboarding-events';
import { COMPLETION_CLAIM_TTL_MS } from './onboarding-store';
import type { OnboardingBindDoc, OnboardingBindsRegistry, IacArtifactsRegistry } from './onboarding-store';
import type { CloudProbePort, ProbeIdentity } from './cloud-probe.port';
import type { AccountRegistrationPort, RegisterAccountSpec, RegisteredAccountIdentity } from './account-registration.port';
import type { ProbeResult } from './permission-check';
import { expectedActions } from './role-catalog';
import type { OrgContext } from '../org.service';
import type { CompleteBindV1, OnboardingTier, ProvisionEventSourcePort, RegisterActivatorKeyPort } from '../../../../contracts/src/m7-onboarding';

const ctxA: OrgContext = { userId: 'uA', orgId: 'oA', role: 'org-admin', subtreeIds: ['oA'] };
const ctxB: OrgContext = { userId: 'uB', orgId: 'oB', role: 'org-admin', subtreeIds: ['oB'] };

const AWS_ROLE_A = 'arn:aws:iam::123456789012:role/spot-gatekeeper-role';
const AWS_ROLE_OTHER_ACCT = 'arn:aws:iam::999999999999:role/spot-gatekeeper-role';

/** A canned probe result that confirms every least-priv action present + a conformant policy (→ ok / verified). */
function okProbe(present: string[]): ProbeResult {
  return { transientError: false, presentActions: present, grantedPolicyActions: present };
}

class FakeBinds implements OnboardingBindsRegistry {
  docs = new Map<string, OnboardingBindDoc>();
  insert(doc: OnboardingBindDoc): Promise<OnboardingBindDoc> { this.docs.set(doc._id, { ...doc }); return Promise.resolve(doc); }
  findById(id: string): Promise<OnboardingBindDoc | null> { return Promise.resolve(this.docs.has(id) ? { ...this.docs.get(id)! } : null); }
  findByStateNonce(): Promise<OnboardingBindDoc | null> { return Promise.resolve(null); }
  setState(id: string, state: OnboardingBindDoc['state'], patch: Partial<OnboardingBindDoc> = {}): Promise<OnboardingBindDoc | null> {
    const d = this.docs.get(id); if (!d) return Promise.resolve(null);
    Object.assign(d, { state, ...patch }); return Promise.resolve({ ...d });
  }
  claimForCompletion(id: string, orgId: string, nowMs: number): Promise<OnboardingBindDoc | null> {
    // mirrors the Mongo mutex: a LIVE (non-stale) completionClaimAt blocks a concurrent second claim; a
    // needs-attention bind (even with a registeredAccountId) is re-claimable once its claim is released.
    const d = this.docs.get(id);
    if (!d || d.orgId !== orgId) return Promise.resolve(null);
    if (d.expiresAt.getTime() <= nowMs) return Promise.resolve(null);
    if (!['pending', 'installed', 'needs-attention'].includes(d.state)) return Promise.resolve(null);
    const claim = d.completionClaimAt?.getTime();
    const live = typeof claim === 'number' && claim > nowMs - COMPLETION_CLAIM_TTL_MS;
    if (live) return Promise.resolve(null); // a concurrent completion holds the mutex
    d.completionClaimAt = new Date(nowMs);
    return Promise.resolve({ ...d });
  }
  listByOrg(orgId: string): Promise<OnboardingBindDoc[]> { return Promise.resolve([...this.docs.values()].filter((d) => d.orgId === orgId)); }
}

const fakeArtifacts = (): IacArtifactsRegistry => ({
  insert: (d) => Promise.resolve(d),
  current: () => Promise.resolve(null),
  findByRef: () => Promise.resolve(null),
});

class FakeAccounts implements AccountRegistrationPort {
  registered: RegisterAccountSpec[] = [];
  byId = new Map<string, RegisteredAccountIdentity & { orgId: string }>();
  private byKey = new Map<string, string>(); // (orgId|provider|scope) → accountId, for idempotent re-register
  seq = 0;
  register(ctx: OrgContext, spec: RegisterAccountSpec): Promise<{ accountId: string }> {
    this.registered.push(spec);
    // the port is documented idempotent: a re-complete of the same (org, provider, account) returns the SAME id
    const key = `${ctx.orgId}|${spec.provider}|${spec.accountScopeId}`;
    const existing = this.byKey.get(key);
    const accountId = existing ?? 'acct-' + ++this.seq;
    this.byKey.set(key, accountId);
    this.byId.set(accountId, { orgId: ctx.orgId, provider: spec.provider, accountScopeId: spec.accountScopeId, grantedTier: spec.grantedTier, accountState: spec.accountState, wifConfig: spec.wifConfig });
    return Promise.resolve({ accountId });
  }
  loadIdentity(ctx: OrgContext, accountId: string): Promise<RegisteredAccountIdentity | null> {
    const a = this.byId.get(accountId);
    if (!a || a.orgId !== ctx.orgId) return Promise.resolve(null); // cross-org / unknown → not found (404)
    return Promise.resolve({ provider: a.provider, accountScopeId: a.accountScopeId, grantedTier: a.grantedTier, accountState: a.accountState, wifConfig: a.wifConfig });
  }
  markRevoked(): Promise<void> { return Promise.resolve(); }
  setGrantedTier(ctx: OrgContext, accountId: string, tier: OnboardingTier, accountState: 'verified' | 'needs-attention'): Promise<void> {
    const a = this.byId.get(accountId); if (a) { a.grantedTier = tier; a.accountState = accountState; } return Promise.resolve();
  }
}

function fakeCloud(over: Partial<CloudProbePort> = {}): CloudProbePort {
  return {
    confirmAssumable: () => Promise.resolve({ assumable: true }),
    // default: confirm exactly the tier's least-priv set for the identity's OWN provider → ok/verified
    probePermissions: (id: ProbeIdentity, tier: OnboardingTier) => Promise.resolve(okProbe(expectedActions(id.provider, tier))),
    provisionAzureScopedSp: () => Promise.resolve({ spClientId: 'sp-x' }),
    ...over,
  };
}

function harness(over: { cloud?: Partial<CloudProbePort> } = {}) {
  const binds = new FakeBinds();
  const accounts = new FakeAccounts();
  const events = new InProcessOnboardingEvents();
  const audit = { append: jest.fn(() => Promise.resolve({} as never)) };
  const eventSource: ProvisionEventSourcePort = { provisionEventSource: jest.fn(() => Promise.resolve({ endpointId: 'e', ingestUrl: 'u' })), disableEventSource: jest.fn(() => Promise.resolve()) };
  const activatorKey: RegisterActivatorKeyPort = { registerActivatorKey: jest.fn(() => Promise.resolve({ kid: 'k', revocationEpoch: 0 })), revokeActivatorKey: jest.fn(() => Promise.resolve()) };
  const cloud = fakeCloud(over.cloud);
  // The express attempts repo, so a test can prove offboarding actually reaches it. Its absence is what let the
  // custody work ship with a helper nobody called.
  const expressAttempts = { clearTokensForAccount: jest.fn(async () => 0) };
  const svc = new MtOnboardingService(
    binds as never, fakeArtifacts() as never, cloud as never, accounts as never,
    eventSource as never, activatorKey as never, events as never, audit as never,
    expressAttempts as never,
  );
  return { svc, binds, accounts, events, audit, eventSource, activatorKey, expressAttempts };
}

/** Create an AWS bind for an org and return its id (the fixture every complete test starts from). */
async function awsBind(h: ReturnType<typeof harness>, ctx: OrgContext, requestedTier: OnboardingTier = 'power'): Promise<string> {
  const res = await h.svc.createBind(ctx, { provider: 'aws', requestedTier, expectedAccount: { awsAccountId: '123456789012' } }, 'cid');
  return res.bindId;
}

const completeAws = (arn: string): CompleteBindV1 => ({ aws: { assumeRoleArn: arn } });

/** Create a GCP bind claiming a specific project, return its id. */
async function gcpBind(h: ReturnType<typeof harness>, ctx: OrgContext, projectId: string, requestedTier: OnboardingTier = 'power'): Promise<string> {
  const res = await h.svc.createBind(ctx, { provider: 'gcp', requestedTier, expectedAccount: { gcpProjectId: projectId } }, 'cid');
  return res.bindId;
}
const completeGcp = (saEmail: string): CompleteBindV1 => ({
  gcp: { wifProvider: '//iam.googleapis.com/projects/0/locations/global/workloadIdentityPools/spot/providers/oidc', serviceAccountEmail: saEmail },
});

describe('createBind — Azure requires a pinned tenant (A4 — un-pinnable bind is rejected)', () => {
  it('rejects an Azure bind with no azureTenantId → consent_state_invalid (400), no bind written', async () => {
    const h = harness();
    await expect(h.svc.createBind(ctxA, { provider: 'azure', requestedTier: 'power', expectedAccount: {} }, 'cid'))
      .rejects.toMatchObject({ category: 'consent_state_invalid' });
    expect(h.binds.docs.size).toBe(0);
  });

  it('mints a NON-secret AWS ExternalId (base64url, not derived from ids) and never returns a credential', async () => {
    const h = harness();
    const res = await h.svc.createBind(ctxA, { provider: 'aws', requestedTier: 'readonly', expectedAccount: { awsAccountId: '123456789012' } }, 'cid');
    expect(res.bind.provider).toBe('aws');
    if (res.bind.provider === 'aws') {
      expect(res.bind.externalId).toMatch(/^[A-Za-z0-9_-]{20,}$/); // CSPRNG nonce
      /**
       * "Never derived from the ids" — proven by what a derivation could not do, not by a substring. This used to
       * assert the id did not contain 'oA' (the test org's id): two characters, which a random 32-character
       * base64url string contains about 0.8% of the time — it failed on exactly that (2026-09-19). A FRESH id for
       * the same org and account shows it is not a function of them; the account id, long enough to mean
       * something, must not appear in it.
       */
      const again = await h.svc.createBind(ctxA, { provider: 'aws', requestedTier: 'readonly', expectedAccount: { awsAccountId: '123456789012' } }, 'cid');
      expect(again.bind.provider === 'aws' && again.bind.externalId).not.toBe(res.bind.externalId);
      expect(res.bind.externalId).not.toContain('123456789012');
    }
  });
});

describe('complete — install-hijack / cross-org (A3)', () => {
  it('org B completing org A\'s bind → 409 bind_cross_org, NO account written to either org', async () => {
    const h = harness();
    const bindId = await awsBind(h, ctxA);
    await expect(h.svc.complete(ctxB, bindId, completeAws(AWS_ROLE_A), 'cid'))
      .rejects.toMatchObject({ category: 'bind_cross_org' });
    expect(h.accounts.registered).toHaveLength(0);
  });

  it('a cross-org READ (plan) → bind_not_found (404, no existence leak)', async () => {
    const h = harness();
    const bindId = await awsBind(h, ctxA);
    await expect(h.svc.plan(ctxB, bindId)).rejects.toMatchObject({ category: 'bind_not_found' });
  });
});

describe('complete — account-mismatch (A3): the proven account must equal the bound account', () => {
  it('an AWS role from a DIFFERENT account than the bind claimed → 422 account_mismatch, no account written', async () => {
    const h = harness();
    const bindId = await awsBind(h, ctxA); // bound to 123456789012
    await expect(h.svc.complete(ctxA, bindId, completeAws(AWS_ROLE_OTHER_ACCT), 'cid'))
      .rejects.toMatchObject({ category: 'account_mismatch' });
    expect(h.accounts.registered).toHaveLength(0);
  });

  it('a GCP SA from a DIFFERENT project than the bind claimed → 422 account_mismatch, no account written', async () => {
    const h = harness();
    const bindId = await gcpBind(h, ctxA, 'my-real-proj'); // bound to my-real-proj
    await expect(h.svc.complete(ctxA, bindId, completeGcp('runtime@other-proj-xyz.iam.gserviceaccount.com'), 'cid'))
      .rejects.toMatchObject({ category: 'account_mismatch' });
    expect(h.accounts.registered).toHaveLength(0);
  });

  it('a GCP SA from the SAME project the bind claimed → registers (the symmetric happy path)', async () => {
    const h = harness();
    const bindId = await gcpBind(h, ctxA, 'my-real-proj', 'readonly');
    const out = await h.svc.complete(ctxA, bindId, completeGcp('runtime@my-real-proj.iam.gserviceaccount.com'), 'cid');
    expect(out.accountState).toBe('verified');
    expect(h.accounts.registered).toHaveLength(1);
  });
});

describe('complete — discriminated-union / provider-mismatch (A13 confused deputy)', () => {
  it('a GCP arm on an AWS bind → 422 provider_mismatch, no cloud call, no account', async () => {
    const h = harness();
    const bindId = await awsBind(h, ctxA);
    await expect(h.svc.complete(ctxA, bindId, { gcp: { wifProvider: 'x', serviceAccountEmail: 'y' } } as never, 'cid'))
      .rejects.toMatchObject({ category: 'provider_mismatch' });
    expect(h.accounts.registered).toHaveLength(0);
  });

  it('an EMPTY body (no arm) on an AWS bind → 422 provider_mismatch', async () => {
    const h = harness();
    const bindId = await awsBind(h, ctxA);
    await expect(h.svc.complete(ctxA, bindId, {} as never, 'cid')).rejects.toMatchObject({ category: 'provider_mismatch' });
  });

  it('TWO arms on an AWS bind → 422 provider_mismatch (A13 — exactly one arm)', async () => {
    const h = harness();
    const bindId = await awsBind(h, ctxA);
    await expect(h.svc.complete(ctxA, bindId, { aws: { assumeRoleArn: AWS_ROLE_A }, gcp: { wifProvider: 'x', serviceAccountEmail: 'y' } } as never, 'cid'))
      .rejects.toMatchObject({ category: 'provider_mismatch' });
  });

  it('an Azure complete via the human body → consent_state_invalid (the consent-bypass is closed; callback is GATE-D)', async () => {
    const h = harness();
    const r = await h.svc.createBind(ctxA, { provider: 'azure', requestedTier: 'readonly', expectedAccount: { azureTenantId: '11111111-2222-3333-4444-555555555555' } }, 'cid');
    await expect(h.svc.complete(ctxA, r.bindId, { azure: {} }, 'cid')).rejects.toMatchObject({ category: 'consent_state_invalid' });
    expect(h.accounts.registered).toHaveLength(0); // no fabricated `pending-consent` account
  });
});

describe('complete — prototype-pollution body (A8)', () => {
  it('a __proto__ key in the body → 422 id_grammar, no account written', async () => {
    const h = harness();
    const bindId = await awsBind(h, ctxA);
    const evil = JSON.parse('{"aws":{"assumeRoleArn":"' + AWS_ROLE_A + '"},"__proto__":{"x":1}}') as CompleteBindV1;
    await expect(h.svc.complete(ctxA, bindId, evil, 'cid')).rejects.toMatchObject({ category: 'id_grammar' });
    expect(h.accounts.registered).toHaveLength(0);
  });
});

describe('complete — identity not assumable (A1/A2 ExternalId / audience)', () => {
  it('confirmAssumable=false on an AWS bind → 422 external_id_mismatch, account NOT verified/written', async () => {
    const h = harness({ cloud: { confirmAssumable: () => Promise.resolve({ assumable: false }) } });
    const bindId = await awsBind(h, ctxA);
    await expect(h.svc.complete(ctxA, bindId, completeAws(AWS_ROLE_A), 'cid'))
      .rejects.toMatchObject({ category: 'external_id_mismatch' });
    expect(h.accounts.registered).toHaveLength(0);
  });

  it('a failed confirmAssumable RELEASES the completion claim so a CORRECTED retry succeeds immediately (codex F3 — the claim is a single-use mutex, NOT a lockout)', async () => {
    // 1st attempt: the IaC ExternalId/audience is wrong → not assumable; then the customer fixes it and retries.
    let assumable = false;
    const h = harness({ cloud: { confirmAssumable: () => Promise.resolve({ assumable }) } });
    const bindId = await awsBind(h, ctxA, 'power');
    await expect(h.svc.complete(ctxA, bindId, completeAws(AWS_ROLE_A), 'cid'))
      .rejects.toMatchObject({ category: 'external_id_mismatch' });
    expect(h.accounts.registered).toHaveLength(0);
    // The claim must be released — the SAME bind re-completes RIGHT AWAY (without the fix the live claim would block
    // claimForCompletion → bind_already_completed until the stale-TTL window; this asserts it does NOT).
    assumable = true;
    const out = await h.svc.complete(ctxA, bindId, completeAws(AWS_ROLE_A), 'cid');
    expect(out.accountState).toBe('verified');
    expect(h.accounts.registered).toHaveLength(1);
  });
});

describe('complete — NO silent auto-downgrade (design §6 / codex MED-7)', () => {
  it('a PARTIAL install (missing a least-priv action) → needs-attention at the REQUESTED tier, power-flags FALSE (not a silent readonly grant)', async () => {
    // probe confirms only readonly's actions → 'power' is insufficient
    const cloud = { probePermissions: () => Promise.resolve(okProbe(expectedActions('aws', 'readonly'))) };
    const h = harness({ cloud });
    const bindId = await awsBind(h, ctxA, 'power');
    const out = await h.svc.complete(ctxA, bindId, completeAws(AWS_ROLE_A), 'cid');
    expect(out.accountState).toBe('needs-attention');
    expect(out.grantedTier).toBe('power'); // NOT silently downgraded to 'readonly'
    expect(out.permissionCheck.status).toBe('insufficient');
    expect(out.capabilityFlags).toEqual({ canRead: true, canCost: true, canPower: false, canActivate: false, canRunCommand: false }); // power not usable until accepted
  });

  it('a TRANSIENT probe error → unavailable + needs-attention (never collapsed into "no permission")', async () => {
    const cloud = { probePermissions: () => Promise.resolve({ transientError: true, presentActions: [], grantedPolicyActions: null } as ProbeResult) };
    const h = harness({ cloud });
    const bindId = await awsBind(h, ctxA, 'power');
    const out = await h.svc.complete(ctxA, bindId, completeAws(AWS_ROLE_A), 'cid');
    expect(out.permissionCheck.status).toBe('unavailable');
    expect(out.accountState).toBe('needs-attention');
    expect(out.capabilityFlags.canPower).toBe(false);
  });

  it('a fully-granted ok probe → verified at the requested tier with the tier flags lit', async () => {
    const h = harness();
    const bindId = await awsBind(h, ctxA, 'power');
    const out = await h.svc.complete(ctxA, bindId, completeAws(AWS_ROLE_A), 'cid');
    expect(out.accountState).toBe('verified');
    expect(out.grantedTier).toBe('power');
    expect(out.capabilityFlags).toEqual({ canRead: true, canCost: true, canPower: true, canActivate: false, canRunCommand: true });
    expect(h.accounts.registered).toHaveLength(1);
  });
});

describe('complete — single-use (A3 replay/double-register)', () => {
  it('a second complete after a verified one is idempotent (returns the same account, does NOT re-register)', async () => {
    const h = harness();
    const bindId = await awsBind(h, ctxA, 'power');
    const first = await h.svc.complete(ctxA, bindId, completeAws(AWS_ROLE_A), 'cid');
    const second = await h.svc.complete(ctxA, bindId, completeAws(AWS_ROLE_A), 'cid');
    expect(second.accountId).toBe(first.accountId);
    expect(h.accounts.registered).toHaveLength(1); // exactly one account, not two
  });

  it('TWO CONCURRENT completes register EXACTLY ONE account (the claim mutex closes the race)', async () => {
    const h = harness();
    const bindId = await awsBind(h, ctxA, 'power');
    // fire both before either resolves — the atomic claim must let only one through
    const [a, b] = await Promise.allSettled([
      h.svc.complete(ctxA, bindId, completeAws(AWS_ROLE_A), 'cid'),
      h.svc.complete(ctxA, bindId, completeAws(AWS_ROLE_A), 'cid'),
    ]);
    const fulfilled = [a, b].filter((r) => r.status === 'fulfilled');
    const rejected = [a, b].filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1); // exactly one wins
    expect(rejected).toHaveLength(1); // the loser is rejected (bind_already_completed), not a second register
    expect(h.accounts.registered).toHaveLength(1); // CRITICAL: never two accounts from one bind
  });

  it('a needs-attention bind is RE-COMPLETABLE after the customer fixes the partial install (design §6 re-apply)', async () => {
    // first complete: partial (only readonly actions present) → needs-attention
    let present = expectedActions('aws', 'readonly');
    const h = harness({ cloud: { probePermissions: (id, tier) => Promise.resolve(okProbe(present.length ? present : expectedActions(id.provider, tier))) } });
    const bindId = await awsBind(h, ctxA, 'power');
    const first = await h.svc.complete(ctxA, bindId, completeAws(AWS_ROLE_A), 'cid');
    expect(first.accountState).toBe('needs-attention');
    // customer re-applies → now all power actions present; re-complete must NOT 409, it re-probes and verifies
    present = expectedActions('aws', 'power');
    const second = await h.svc.complete(ctxA, bindId, completeAws(AWS_ROLE_A), 'cid');
    expect(second.accountState).toBe('verified');
    expect(second.grantedTier).toBe('power');
    expect(second.capabilityFlags.canPower).toBe(true);
  });

  it('an EXPIRED bind → 409 bind_expired, no account written', async () => {
    const h = harness();
    const bindId = await awsBind(h, ctxA, 'power');
    const d = h.binds.docs.get(bindId)!; d.expiresAt = new Date(Date.now() - 1000); // force-expire
    await expect(h.svc.complete(ctxA, bindId, completeAws(AWS_ROLE_A), 'cid')).rejects.toMatchObject({ category: 'bind_expired' });
    expect(h.accounts.registered).toHaveLength(0);
  });
});

describe('grant / permission-check / offboard — cross-org account is NOT FOUND (A6 IDOR, server-truth tier)', () => {
  it('org B granting on org A\'s account → bind_not_found (404), no tier change', async () => {
    const h = harness();
    const bindId = await awsBind(h, ctxA, 'readonly');
    const acct = await h.svc.complete(ctxA, bindId, completeAws(AWS_ROLE_A), 'cid');
    await expect(h.svc.grant(ctxB, acct.accountId, { tier: 'activator' }, 'cid')).rejects.toMatchObject({ category: 'bind_not_found' });
  });

  it('an unconfirmed UPGRADE does NOT advance the tier (§6) — readonly→activator stays readonly', async () => {
    // upgrade to activator but the probe only confirms power → effective tier stays at the prior (readonly)
    const h = harness({ cloud: { probePermissions: () => Promise.resolve(okProbe(expectedActions('aws', 'power'))) } });
    const bindId = await awsBind(h, ctxA, 'readonly');
    const acct = await h.svc.complete(ctxA, bindId, completeAws(AWS_ROLE_A), 'cid');
    const out = await h.svc.grant(ctxA, acct.accountId, { tier: 'activator' }, 'cid');
    expect(out.grantedTier).toBe('readonly'); // does NOT advance to activator on an unconfirmed grant (§6)
    expect(out.capabilityFlags.canActivate).toBe(false);
  });

  it('an unconfirmed UPGRADE must NOT degrade the CURRENT usable tier — a working power account keeps canPower', async () => {
    // start verified at power, then ask for activator with a probe that does NOT confirm activator
    const h = harness({ cloud: { probePermissions: (id, tier) => Promise.resolve(tier === 'activator' ? okProbe(expectedActions('aws', 'power')) : okProbe(expectedActions(id.provider, tier))) } });
    const bindId = await awsBind(h, ctxA, 'power');
    const acct = await h.svc.complete(ctxA, bindId, completeAws(AWS_ROLE_A), 'cid');
    expect(acct.capabilityFlags.canPower).toBe(true); // working at power
    const out = await h.svc.grant(ctxA, acct.accountId, { tier: 'activator' }, 'cid');
    expect(out.grantedTier).toBe('power'); // upgrade didn't land — stays at power
    expect(out.accountState).toBe('verified'); // the EXISTING power tier is still usable (not degraded to needs-attention)
    expect(out.capabilityFlags.canPower).toBe(true); // CRITICAL: canPower NOT stripped by the failed activator upgrade
    expect(out.capabilityFlags.canActivate).toBe(false); // the requested activator capability stays ungranted
  });

  it('complete(): an activator PROVISIONING failure leaves the account needs-attention — NEVER a stored verified activator without its event source/key (codex 2026-07-23 HIGH, both seams)', async () => {
    for (const seam of ['eventSource', 'activatorKey'] as const) {
      const h = harness();
      if (seam === 'eventSource') (h.eventSource.provisionEventSource as jest.Mock).mockRejectedValueOnce(new Error('install failed'));
      else (h.activatorKey.registerActivatorKey as jest.Mock).mockRejectedValueOnce(new Error('key failed'));
      const bindId = await awsBind(h, ctxA, 'activator');
      await expect(h.svc.complete(ctxA, bindId, completeAws(AWS_ROLE_A), 'cid')).rejects.toThrow(/install failed|key failed/);
      const stored = [...(h.accounts as unknown as { byId: Map<string, { grantedTier: string; accountState: string }> }).byId.values()][0];
      expect(stored?.accountState).toBe('needs-attention'); // provisional — canActivate stays off until deps exist
    }
  });

  it('complete(): a fully-provisioned activator COMMITS to verified (the provisional state is invisible on success)', async () => {
    const h = harness();
    const bindId = await awsBind(h, ctxA, 'activator');
    const acct = await h.svc.complete(ctxA, bindId, completeAws(AWS_ROLE_A), 'cid');
    expect(acct.capabilityFlags.canActivate).toBe(true);
    const stored = (h.accounts as unknown as { byId: Map<string, { accountState: string }> }).byId.get(acct.accountId);
    expect(stored?.accountState).toBe('verified');
  });

  it('a VERIFIED power→activator UPGRADE provisions the event source + activator key BEFORE the tier advances (codex 2026-07-23 — the upgrade path must match complete())', async () => {
    const h = harness();
    const bindId = await awsBind(h, ctxA, 'power');
    const acct = await h.svc.complete(ctxA, bindId, completeAws(AWS_ROLE_A), 'cid');
    expect(h.eventSource.provisionEventSource).not.toHaveBeenCalled(); // power completion installs no channel
    const out = await h.svc.grant(ctxA, acct.accountId, { tier: 'activator' }, 'cid');
    expect(out.grantedTier).toBe('activator');
    expect(h.eventSource.provisionEventSource).toHaveBeenCalledWith(expect.objectContaining({ orgId: ctxA.orgId, accountId: acct.accountId }));
    expect(h.activatorKey.registerActivatorKey).toHaveBeenCalledWith(expect.objectContaining({ accountId: acct.accountId }));
  });

  it('an activator-upgrade PROVISIONING failure aborts the grant with the tier UNCHANGED (nothing partial commits)', async () => {
    const h = harness();
    (h.eventSource.provisionEventSource as jest.Mock).mockRejectedValueOnce(new Error('event-source install failed'));
    const bindId = await awsBind(h, ctxA, 'power');
    const acct = await h.svc.complete(ctxA, bindId, completeAws(AWS_ROLE_A), 'cid');
    await expect(h.svc.grant(ctxA, acct.accountId, { tier: 'activator' }, 'cid')).rejects.toThrow('event-source install failed');
    // the tier write happens AFTER provisioning — a provisioning failure must leave it un-advanced
    const stored = (h.accounts as unknown as { byId: Map<string, { grantedTier: string }> }).byId.get(acct.accountId);
    expect(stored?.grantedTier).toBe('power');
  });

  it('a never-proven needs-attention account is NOT falsely promoted to verified by a no-op grant (A6, codex round-3)', async () => {
    // complete partial at power → needs-attention (power never proven, canPower false)
    let confirm: OnboardingTier = 'readonly';
    const h = harness({ cloud: { probePermissions: (id, tier) => Promise.resolve(okProbe(expectedActions(id.provider, confirm).filter((a) => expectedActions(id.provider, tier).includes(a)))) } });
    const bindId = await awsBind(h, ctxA, 'power');
    const acct = await h.svc.complete(ctxA, bindId, completeAws(AWS_ROLE_A), 'cid');
    expect(acct.accountState).toBe('needs-attention');
    expect(acct.capabilityFlags.canPower).toBe(false);
    // a grant(readonly) whose readonly probe is ALSO not fully confirmed must NOT flip the account to verified/canPower
    confirm = 'readonly';
    const out = await h.svc.grant(ctxA, acct.accountId, { tier: 'power' }, 'cid'); // re-attempt power, still unproven
    expect(out.accountState).toBe('needs-attention'); // stays needs-attention — never proven, never promoted
    expect(out.capabilityFlags.canPower).toBe(false); // CRITICAL: a no-op/unverified grant cannot light canPower
  });
});

describe('offboarding forgets the express tokens taken for the account (EXPRESS-TOKEN-CUSTODY)', () => {
  /**
   * This test exists because the control it checks was MISSING when custody first landed: `clearTokensForAccount`
   * was written, unit-tested by calling it directly, and never called by anything in production (independent
   * review, 2026-09-10). A test that exercises a helper rather than the path obliged to use it proves the helper
   * works and hides that nobody uses it.
   *
   * It matters most for this decision in particular: the owner chose to take REFRESH tokens, so what would have
   * been left behind is not an hour-long credential but one that keeps minting access to a customer's cloud after
   * they have asked us to leave.
   */
  it('clears them for THAT account when the customer de-registers', async () => {
    const h = harness();
    const ctx = { orgId: 'oA', userId: 'u1' } as OrgContext;
    const bindId = await awsBind(h, ctx);
    await h.svc.complete(ctx, bindId, completeAws(AWS_ROLE_A), 'cid');
    // The fake mints ids as `acct-N`; the first completion in a fresh harness is `acct-1`.
    const accountId = [...h.accounts.byId.keys()][0];

    await h.svc.offboard(ctx, accountId, 'cid');

    expect(h.expressAttempts.clearTokensForAccount).toHaveBeenCalledWith(
      expect.objectContaining({ orgId: 'oA' }), accountId,
    );
  });

  it('still de-registers when the clearing fails — the customer asked to leave, and that must not be blocked', async () => {
    const h = harness();
    const ctx = { orgId: 'oA', userId: 'u1' } as OrgContext;
    const bindId = await awsBind(h, ctx);
    await h.svc.complete(ctx, bindId, completeAws(AWS_ROLE_A), 'cid');
    // The fake mints ids as `acct-N`; the first completion in a fresh harness is `acct-1`.
    const accountId = [...h.accounts.byId.keys()][0];
    h.expressAttempts.clearTokensForAccount.mockRejectedValue(new Error('mongo down'));

    await expect(h.svc.offboard(ctx, accountId, 'cid')).resolves.toBeDefined();
    // Best-effort, but never silent: a token we failed to forget is exactly what somebody must be told about.
  });
});
