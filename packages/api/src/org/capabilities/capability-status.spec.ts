/**
 * W2 unit tests for the PURE capability-status derivation (design §4). Every converged rule is pinned here:
 * read≠write proof, intent∧grant, freshness, denied/one-shot, create scope+network, events not-applicable.
 */
import { capabilityStatus, type CapabilityEvidence } from './capability-status';
import { requiredCapability } from '../../../../contracts/src/azure-permission-model';
import type { CapabilityProofV1 } from '../../../../contracts/src/capability-intent';

const NOW = 1_700_000_000_000; // fixed clock (no Date.now flake)
const MAX = 7 * 24 * 60 * 60 * 1000;
const fresh = new Date(NOW - 60_000);
const stale = new Date(NOW - MAX - 60_000);

const status = (ev: CapabilityEvidence) => {
  const rows = capabilityStatus(ev, NOW, MAX);
  return (k: string) => rows.find((r) => r.key === k)!;
};

describe('PERM-01 operation-scoped verification', () => {
  const proof = (actions: string[], patch: Partial<CapabilityProofV1> = {}): CapabilityProofV1 => ({
    v: 1, source: 'authorization-check', actions, scope: '/subscriptions/sub/resourceGroups/rg', credentialGeneration: 3,
    checkedAt: fresh.toISOString(), expiresAt: new Date(NOW + MAX).toISOString(), verdict: 'allowed', ...patch,
  });
  const account: CapabilityEvidence = { subscriptionId: 'sub', scopeRg: 'rg', credentialGeneration: 3, lastRoleOkAt: fresh,
    capabilityIntent: { power: true, monitoring: true, 'cost-billed': true }, writeCheckAt: { power: fresh } };
  it('a complete current checkAccess proof survives unrelated inventory 403', () => {
    const row = status({ ...account, lastRoleErrorCategory: 'forbidden', capabilityEvidence: { power: proof([...requiredCapability('power').actions]) } })('power');
    expect(row.grantState).toBe('granted'); expect(row.effective).toBe(true);
    expect(row.verification).toMatchObject({ complete: true, scope: '/subscriptions/sub/resourceGroups/rg', credentialGeneration: 3 });
  });
  it.each([
    { scope: '/subscriptions/sub/resourceGroups/other' }, { credentialGeneration: 2 },
    { expiresAt: new Date(NOW - 1).toISOString() }, { checkedAt: new Date(NOW + 1).toISOString() },
  ])('wrong scope/generation/expired/future facts never become verified', (patch) => {
    const row = status({ ...account, capabilityEvidence: { power: proof([...requiredCapability('power').actions], patch) } })('power');
    expect(row.grantState).toBe('declared'); expect(row.effective).toBe(true);
    expect(row.verification?.complete).toBe(false);
  });
  it('inventory read is not instance-view, and activity-log read is not CPU metrics', () => {
    const rows = status({ ...account, lastMonitoringOkAt: fresh, capabilityEvidence: {
      inventory: proof(['Microsoft.Compute/virtualMachines/read'], { source: 'probe' }),
      activity: proof(['Microsoft.Insights/eventtypes/values/read'], { source: 'probe', scope: '/subscriptions/sub' }),
    } });
    // observe: the inventory probe proves VM read only — instance view and the group read stay unproven.
    expect(rows('observe').grantState).toBe('declared'); expect(rows('observe').effective).toBe(true);
    expect(rows('observe').verification?.verifiedActions).toHaveLength(1);
    expect(rows('observe').verification?.requiredActions).toHaveLength(3);
    // monitoring (GRANT-1, 2026-10-08): the bundle is the Activity Log read alone — `metrics/read` had no production
    // caller and was removed — so the activity probe now proves the WHOLE bundle; CPU metrics are no longer required.
    expect(rows('monitoring').verification?.requiredActions).toEqual(['Microsoft.Insights/eventtypes/values/read']);
    expect(rows('monitoring').verification?.verifiedActions).toHaveLength(1);
    expect(rows('monitoring').effective).toBe(true);
    expect(rows('monitoring').grantState).toBe('granted');
  });
  it('credential rejection blocks the operation even when its prior scoped proof is fresh', () => {
    const row = status({ ...account, lastErrorCategory: 'auth_failed', capabilityEvidence: { power: proof([...requiredCapability('power').actions]) } })('power');
    expect(row.effective).toBe(false); expect(row.grantState).toBe('unknown');
  });
  it('one successful power operation does not prove stop and tag permissions', () => {
    const row = status({ ...account, capabilityEvidence: { start: proof(['Microsoft.Compute/virtualMachines/start/action'], { source: 'operation' }) } })('power');
    expect(row.grantState).toBe('declared'); expect(row.verification?.verifiedActions).toHaveLength(1);
  });
  it('a newer legacy timestamp cannot make older scoped evidence look newly verified', () => {
    const checkedAt = new Date(NOW - 3_600_000).toISOString();
    const row = status({ ...account, capabilityEvidence: { power: proof([...requiredCapability('power').actions], { checkedAt }) } })('power');
    expect(row.lastSuccessAt).toBe(checkedAt);
  });
});

describe('capabilityStatus — pure derivation', () => {
  it('observe is the always-on floor: legacy inventory evidence remains attemptable but unverified', () => {
    const s = status({ lastRoleOkAt: fresh });
    expect(s('observe').toggleable).toBe(false);
    expect(s('observe').intent).toBe(true);
    expect(s('observe').grantState).toBe('declared');
    expect(s('observe').effective).toBe(true);
  });

  it('a READ probe never makes a WRITE capability granted (round-2 F3): power is at most declared', () => {
    const s = status({ lastRoleOkAt: fresh, capabilityIntent: { power: true } });
    expect(s('power').grantState).toBe('declared'); // NOT 'granted'
    expect(s('power').effective).toBe(true); // declared is effective (can't do better without mutating)
  });

  it('a legacy mutation timestamp stays attemptable without claiming scoped bundle verification', () => {
    const s = status({ lastRoleOkAt: fresh, capabilityIntent: { power: true }, provenAt: { power: fresh } });
    expect(s('power').grantState).toBe('declared');
    expect(s('power').effective).toBe(true);
  });

  it('intent off makes a granted capability NOT effective (admin switch)', () => {
    const s = status({ lastCostOkAt: fresh, capabilityIntent: { 'cost-billed': false } });
    expect(s('cost-billed').grantState).toBe('declared');
    expect(s('cost-billed').effective).toBe(false);
    expect(s('cost-billed').reason).toMatch(/./); // a disclosed reason exists
  });

  it('absent intent key fails closed (off) for a toggleable capability', () => {
    const s = status({ lastCostOkAt: fresh }); // no capabilityIntent at all
    expect(s('cost-billed').intent).toBe(false);
    expect(s('cost-billed').effective).toBe(false);
  });

  it('a confirmed forbidden → denied and NOT effective; retryGrant shows in the reason', () => {
    const s1 = status({ capabilityIntent: { power: true }, deniedAt: { power: fresh } });
    expect(s1('power').grantState).toBe('denied');
    expect(s1('power').effective).toBe(false);
    const s2 = status({ capabilityIntent: { power: true }, deniedAt: { power: fresh }, retryGrant: { power: { nonce: 'n', at: fresh } } });
    expect(s2('power').reason).toMatch(/retry/i);
  });

  it('cost-billed with a forbidden category is denied (not a fake granted)', () => {
    const s = status({ lastCostOkAt: fresh, lastCostErrorCategory: 'forbidden', capabilityIntent: { 'cost-billed': true } });
    expect(s('cost-billed').grantState).toBe('denied');
    expect(s('cost-billed').effective).toBe(false);
  });

  it('stale evidence past the age → unknown (not effective); a transient does not (freshness)', () => {
    const aged = status({ lastRoleOkAt: stale, capabilityIntent: { power: true } });
    expect(aged('power').grantState).toBe('unknown');
    expect(aged('power').effective).toBe(false);
    const transient = status({ lastRoleOkAt: fresh, credentialFailing: true, capabilityIntent: { power: true } });
    expect(transient('power').grantState).toBe('declared'); // retained within age
    expect(transient('power').probeHealth).toBe('failing'); // surfaced, not downgraded
    expect(transient('power').effective).toBe(true);
  });

  it('create needs BOTH scopeRg and the network declaration: declared vs partial vs missing', () => {
    const both = status({ scopeRg: 'spot-rg', declaredNetworkContributorAt: fresh, capabilityIntent: { create: true } });
    expect(both('create').grantState).toBe('declared');
    expect(both('create').effective).toBe(true);
    const onlyScope = status({ scopeRg: 'spot-rg', capabilityIntent: { create: true } });
    expect(onlyScope('create').grantState).toBe('partial');
    expect(onlyScope('create').missing).toContain('Network Contributor');
    expect(onlyScope('create').effective).toBe(false);
    const neither = status({ capabilityIntent: { create: true } });
    expect(neither('create').grantState).toBe('missing');
    expect(neither('create').missing).toEqual(expect.arrayContaining(['scopeRg']));
  });

  it('an inventory forbidden affects inventory but does not erase independent write evidence', () => {
    const s = status({
      lastRoleOkAt: fresh, lastRoleErrorCategory: 'forbidden', provenAt: { power: fresh },
      scopeRg: 'rg', declaredNetworkContributorAt: fresh,
      capabilityIntent: { power: true, create: true, 'run-command': true },
    });
    expect(s('power').grantState).toBe('declared');
    expect(s('power').effective).toBe(true);
    expect(s('run-command').grantState).toBe('declared');
    expect(s('create').grantState).toBe('declared');
    // observe (the read) is also denied on a role forbidden
    expect(s('observe').grantState).toBe('denied');
  });

  it('legacy checkAccess timestamps preserve first-use without asserting complete scoped proof', () => {
    const s = status({ lastRoleOkAt: fresh, capabilityIntent: { power: true }, writeCheckAt: { power: fresh } });
    expect(s('power').grantState).toBe('declared'); // proven by checkAccess, not a mutation
    expect(s('power').effective).toBe(true);
  });

  it('create legacy checkAccess still requires scopeRg, but remains unverified', () => {
    const noScope = status({ capabilityIntent: { create: true }, writeCheckAt: { create: fresh } });
    expect(noScope('create').grantState).not.toBe('granted'); // no scopeRg → checkAccess proof not honored
    const withScope = status({ scopeRg: 'rg', capabilityIntent: { create: true }, writeCheckAt: { create: fresh } });
    expect(withScope('create').grantState).toBe('declared');
  });

  it('a fresh checkAccess denial (writeCheckDenied) → denied and PRECEDES a coexisting fresh provenAt (§15R F2)', () => {
    const s = status({ lastRoleOkAt: fresh, capabilityIntent: { power: true }, writeCheckDenied: { power: fresh }, provenAt: { power: fresh } });
    expect(s('power').grantState).toBe('denied'); // a fresh denial always wins over a coexisting positive
    expect(s('power').effective).toBe(false);
  });

  it('a STALE checkAccess denial → unknown (never silently declared), but a fresh positive still precedes it', () => {
    const staleDenied = status({ lastRoleOkAt: fresh, capabilityIntent: { power: true }, writeCheckDenied: { power: stale } });
    expect(staleDenied('power').grantState).toBe('unknown');
    const freshPositive = status({ lastRoleOkAt: fresh, capabilityIntent: { power: true }, writeCheckDenied: { power: stale }, writeCheckAt: { power: fresh } });
    expect(freshPositive('power').grantState).toBe('declared'); // fresh positive precedes a stale denial
  });

  it('a STALE runtime deniedAt → unknown (not permanently denied), and a fresh positive precedes it (impl review)', () => {
    const staleDenied = status({ lastRoleOkAt: fresh, capabilityIntent: { power: true }, deniedAt: { power: stale } });
    expect(staleDenied('power').grantState).toBe('unknown'); // aged-out denial is "re-verify", never permanent denied
    const freshWins = status({ lastRoleOkAt: fresh, capabilityIntent: { power: true }, deniedAt: { power: stale }, writeCheckAt: { power: fresh } });
    expect(freshWins('power').grantState).toBe('declared'); // a fresh positive outranks a STALE runtime denial
    const freshDenyWins = status({ lastRoleOkAt: fresh, capabilityIntent: { power: true }, deniedAt: { power: fresh }, writeCheckAt: { power: fresh } });
    expect(freshDenyWins('power').grantState).toBe('denied'); // a FRESH runtime denial still wins over a fresh positive
  });

  it('events is not-applicable (install-time, not an account grant)', () => {
    const s = status({});
    expect(s('events').grantState).toBe('not-applicable');
    expect(s('events').toggleable).toBe(false);
    expect(s('events').effective).toBe(false);
  });

  it('monitoring: old probe and declaration timestamps do not prove CPU metrics', () => {
    expect(status({ lastMonitoringOkAt: fresh, capabilityIntent: { monitoring: true } })('monitoring').grantState).toBe('declared');
    const declared = status({ declaredMonitoringReaderAt: fresh, capabilityIntent: { monitoring: true } })('monitoring');
    expect(declared.grantState).toBe('declared');
    expect(declared.effective).toBe(true);
  });
});

/**
 * `RUNCOMMAND=HAYIR` (owner, 2026-09-10). The express route's role definition holds no action that runs code
 * inside a machine, so this is the one place the whole product decides what it can honestly claim about it.
 */
describe('run-command on an EXPRESS-connected account', () => {
  it('is not-applicable, and the reason does not send an operator to grant something', () => {
    const s = status({ connectRoute: 'express', capabilityIntent: { 'run-command': true } });
    expect(s('run-command').grantState).toBe('not-applicable');
    expect(s('run-command').effective).toBe(false);
    // `missing` is what the UI turns into "grant this role". Naming anything here would point an operator at a
    // role assignment that is behaving exactly as designed.
    expect(s('run-command').missing).toEqual([]);
    expect(s('run-command').reason).toMatch(/express connection grants/);
  });

  it('outranks a proof from BEFORE the connection changed', () => {
    // A stale `provenAt` would otherwise report a capability the current grant does not carry — the branch sits
    // ahead of every evidence path for exactly this case.
    const s = status({
      connectRoute: 'express',
      capabilityIntent: { 'run-command': true },
      provenAt: { 'run-command': fresh },
    });
    expect(s('run-command').grantState).toBe('not-applicable');
  });

  it('changes NOTHING else on that account', () => {
    // Refusing one action must not read as a broken account. Power is what an express box exists for.
    const s = status({ connectRoute: 'express', lastRoleOkAt: fresh, capabilityIntent: { power: true } });
    expect(s('power').effective).toBe(true);
    expect(s('observe').grantState).toBe('declared');
  });

  it('leaves an ORDINARY account\'s run-command alone', () => {
    // Without this the branch could refuse everyone and the tests above would still pass.
    const s = status({ capabilityIntent: { 'run-command': true }, provenAt: { 'run-command': fresh } });
    expect(s('run-command').grantState).toBe('declared');
    expect(s('run-command').effective).toBe(true);
  });
});

/**
 * §2 core 2: the Permissions screen must not prescribe a grant that cannot help
 * (finding `cost-unauthorized-prescribes-a-role-that-cannot-help`, 2026-09-25).
 */
describe('cost-billed: an Azure Cost Management `unauthorized` is not a missing role', () => {
  it('unauthorized → unknown with NO missing role, and a reason that names the real cause', () => {
    const s = status({ lastCostOkAt: fresh, lastCostErrorCategory: 'unauthorized' });
    expect(s('cost-billed').grantState).toBe('unknown');
    expect(s('cost-billed').missing).toEqual([]);
    expect(s('cost-billed').reason).toMatch(/not a role issue/);
    expect(s('cost-billed').reason).toMatch(/offer type/);
  });

  it('forbidden is UNCHANGED — that one really is a missing grant', () => {
    expect(status({ lastCostOkAt: fresh, lastCostErrorCategory: 'forbidden' })('cost-billed').grantState).toBe('denied');
  });

  /**
   * THIS TEST USED TO ASSERT THE OPPOSITE — that the carve-out was cost-only — and it was pinning a defect.
   * All three probes derive `unauthorized` from `auth_failed`: the CREDENTIAL was rejected, not the role. Keeping
   * it cost-only left the monitoring row still prescribing "grant Monitoring Reader" for a broken credential
   * (round-5 review). The class, not the instance.
   */
  it('EVERY bundle: unauthorized means the credential, so no bundle prescribes a grant', () => {
    const observe = status({ lastRoleOkAt: fresh, lastRoleErrorCategory: 'unauthorized' })('observe');
    expect(observe.grantState).toBe('unknown');
    expect(observe.missing).toEqual([]);
    expect(observe.reason).toMatch(/not a role issue/);

    const mon = status({ lastMonitoringOkAt: fresh, lastMonitoringErrorCategory: 'unauthorized' })('monitoring');
    expect(mon.grantState).toBe('unknown');
    expect(mon.reason).toMatch(/credential/i);
  });

  it('the WRITE bundles too — power, create, run-command, governance (the THIRD place this class appeared)', () => {
    const s = status({ lastRoleOkAt: fresh, lastRoleErrorCategory: 'unauthorized',
      capabilityIntent: { power: true, create: true, 'run-command': true, governance: true } as never });
    for (const k of ['power', 'create', 'run-command', 'governance']) {
      expect(s(k).grantState).toBe('unknown');
      expect(s(k).missing).toEqual([]);
      expect(s(k).reason).toMatch(/not a role issue/);
      expect(s(k).effective).toBe(false);   // still fail-closed — only the ADVICE changed
    }
  });

  it('forbidden still means a missing role, for every bundle', () => {
    expect(status({ lastRoleOkAt: fresh, lastRoleErrorCategory: 'forbidden' })('observe').grantState).toBe('denied');
    expect(status({ lastMonitoringOkAt: fresh, lastMonitoringErrorCategory: 'forbidden' })('monitoring').grantState).toBe('denied');
  });

  it('a fresh unauthorized is never EFFECTIVE, even with earlier success', () => {
    expect(status({ lastCostOkAt: fresh, lastCostErrorCategory: 'unauthorized' })('cost-billed').effective).toBe(false);
  });
});

/**
 * ROUND-8 REVIEW, 2026-09-25 — the FOURTH appearance of one class, and the one that proves a closure claim was
 * premature. `unauthorized` was fixed for cost, then for monitoring, then for the four write bundles, and each fix
 * keyed on a per-capability error CATEGORY. When the credential itself is refused, sign-in fails first and no probe
 * runs at all, so there is no category — the row fell through to `missing` and the screen prescribed a role.
 */
describe('a failing CREDENTIAL never renders as a missing role — not even when no probe ran', () => {
  it('a READ bundle with no probe result and a failing credential is unknown, not missing', () => {
    const s = status({ credentialFailing: true });
    const row = s('cost-billed');
    expect(row.grantState).toBe('unknown');
    expect(row.missing).toEqual([]);              // the defect: ['Cost Management Reader']
    expect(row.reason).toMatch(/never checked/);
    expect(row.probeHealth).toBe('failing');
  });

  it('a WRITE bundle behaves the same — the class is fixed in both paths this time', () => {
    const row = status({ credentialFailing: true })('power');
    expect(row.grantState).toBe('unknown');
    expect(row.missing).toEqual([]);
    expect(row.reason).toMatch(/never checked/);
  });

  it('with a HEALTHY credential and no evidence, "missing" is still the honest answer', () => {
    // The fix must not swallow a real absence: "nothing ran BECAUSE the credential failed" is a different fact
    // from "nothing was granted", and only the first one is unknowable.
    const s = status({});
    for (const key of ['cost-billed', 'power']) {
      expect(s(key).grantState).toBe('missing');
      expect(s(key).missing.length).toBeGreaterThan(0);
    }
  });
});

describe('GRANT-1 W4 — an express account on manifest v1 cannot use what its role certainly lacks (AC7)', () => {
  const createActions = [...requiredCapability('create').actions, ...requiredCapability('network').actions];
  const proof = (actions: string[], patch: Partial<CapabilityProofV1> = {}): CapabilityProofV1 => ({
    v: 1, source: 'authorization-check', actions, scope: '/subscriptions/sub/resourceGroups/rg', credentialGeneration: 3,
    checkedAt: fresh.toISOString(), expiresAt: new Date(NOW + MAX).toISOString(), verdict: 'allowed', ...patch,
  });
  const v1: CapabilityEvidence = { subscriptionId: 'sub', scopeRg: 'rg', credentialGeneration: 3, lastRoleOkAt: fresh, connectRoute: 'express',
    capabilityIntent: { power: true, create: true, governance: true, 'cost-billed': true, monitoring: true } };
  const v2: CapabilityEvidence = { ...v1, expressManifest: { version: 2, credentialGeneration: 3 } };

  it('v1, no proof: create and governance are MISSING with the update reason — never the effective "declared"', () => {
    const rows = status(v1);
    for (const key of ['create', 'governance']) {
      expect(rows(key).grantState).toBe('missing');
      expect(rows(key).effective).toBe(false);
      expect(rows(key).reason).toMatch(/update the permissions/);
    }
    expect(rows('create').missing).toEqual(expect.arrayContaining(['Microsoft.Network/virtualNetworks/write']));
  });

  it('v1 + an OLD bundle-level marker (provenAt / writeCheckAt) does not override — still missing', () => {
    const rows = status({ ...v1, provenAt: { create: fresh }, writeCheckAt: { create: fresh, governance: fresh } });
    expect(rows('create').grantState).toBe('missing');
    expect(rows('governance').grantState).toBe('missing');
  });

  it('v1 + a proof covering only the OLD action set (newly added actions missing) → missing, not declared, not granted', () => {
    const old = ['Microsoft.Compute/virtualMachines/write', 'Microsoft.Compute/virtualMachines/delete'];
    const row = status({ ...v1, capabilityEvidence: { create: proof(old) } })('create');
    expect(row.grantState).toBe('missing'); expect(row.effective).toBe(false);
  });

  it('v1 + a COMPLETE action-level proof ALONE (no bundle marker) is the grant (AC7)', () => {
    const row = status({ ...v1, capabilityEvidence: { create: proof(createActions) } })('create');
    expect(row.grantState).toBe('granted'); expect(row.effective).toBe(true);
    expect(row.verification?.complete).toBe(true);
  });

  it('v1 + a complete proof but a REJECTED credential (role-level unauthorized): not granted', () => {
    const row = status({ ...v1, lastRoleErrorCategory: 'unauthorized', capabilityEvidence: { create: proof(createActions) } })('create');
    expect(row.effective).toBe(false); expect(row.grantState).not.toBe('granted');
  });

  it('v1 + a complete SUBSCRIPTION-scope proof without a bound resource group: create keeps its resource-group requirement', () => {
    const row = status({ ...v1, scopeRg: null, capabilityEvidence: { create: proof(createActions, { scope: '/subscriptions/sub' }) } })('create');
    expect(row.grantState).not.toBe('granted'); expect(row.effective).toBe(false);
  });

  it('v1 + a complete proof but a FRESH denial: the denial still wins', () => {
    const row = status({ ...v1, writeCheckDenied: { create: fresh }, capabilityEvidence: { create: proof(createActions) } })('create');
    expect(row.effective).toBe(false); expect(row.grantState).toBe('denied');
  });

  it('the v1 reason names the remedy the connection can use: update in place for a resource group, connect again for a whole subscription', () => {
    const rg = status(v1)('create').reason!;
    expect(rg).toMatch(/update the permissions: an Azure administrator signs in again/);
    const whole = status({ ...v1, scopeRg: null })('create').reason!;
    expect(whole).toMatch(/covers a whole subscription, which cannot be updated in place: connect again and choose a resource group/);
    expect(whole).not.toMatch(/signs in again/);
    // it states the confirmed permissions, never when the connection was made (review R5W2-N5)
    for (const text of [rg, whole]) expect(text).not.toMatch(/predate|made before/);
  });

  it('every EXPRESS_V1_CANNOT entry is a capability the status actually SURFACES — no unreachable rule', async () => {
    const { EXPRESS_V1_CANNOT } = await import('../mt-onboarding/express-role-definition');
    const surfaced = capabilityStatus(v1, NOW, MAX).map((r) => r.key as string);
    for (const key of Object.keys(EXPRESS_V1_CANNOT)) expect(surfaced).toContain(key);
    for (const key of Object.keys(EXPRESS_V1_CANNOT)) expect(status(v1)(key).grantState).toBe('missing');
  });

  it.each([{ scope: '/subscriptions/sub' }, { credentialGeneration: 2 }])('a complete proof at the wrong scope/generation does not count: %j', (patch) => {
    const row = status({ ...v1, capabilityEvidence: { create: proof(createActions, patch) } })('create');
    expect(row.grantState).toBe('missing');
  });

  it('power is NOT marked missing on v1 — the worker reads this status, and v1 start/stop works', () => {
    const row = status({ ...v1, writeCheckAt: { power: fresh } })('power');
    expect(row.grantState).not.toBe('missing'); expect(row.effective).toBe(true);
  });

  it('v2 installed: create follows the normal path, and a later denial still wins', () => {
    expect(status({ ...v2, writeCheckAt: { create: fresh } })('create').grantState).not.toBe('missing');
    const denied = status({ ...v2, writeCheckDenied: { create: fresh } })('create');
    expect(denied.effective).toBe(false); expect(denied.reason).not.toMatch(/update the permissions/);
  });

  it('a manifest reference from ANOTHER credential generation is not trusted — the account is treated as v1', () => {
    const row = status({ ...v1, expressManifest: { version: 2, credentialGeneration: 2 } })('create');
    expect(row.grantState).toBe('missing');
  });

  it('a non-express account is untouched by the manifest rule', () => {
    const row = status({ ...v1, connectRoute: undefined, writeCheckAt: { create: fresh } })('create');
    expect(row.grantState).not.toBe('missing');
  });
});
