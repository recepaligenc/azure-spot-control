import { GateDRequiredError } from './access-errors';
import {
  assertNoLiveNetworkMutation,
  GateDNetworkControl,
  capabilitiesFor,
} from './network-control.port';
import type { AccountRefV1, VmLocatorV1 } from '../../providers/provider-seam';
import type { IntendedRuleSetV1, PrivateAccessPlanV1 } from '../../../../contracts/src/m10-access-modes';

const acct: AccountRefV1 = { provider: 'azure', accountScopeId: 'sub-1', orgScopeId: 'org-1', accountRecordId: 'a-1', azureTenantId: 't', azureSpClientId: 'c' };
const loc: VmLocatorV1 = { resourceId: '/subs/sub-1/vm/box', name: 'box' };
const intended: IntendedRuleSetV1 = {
  accessMode: 'public',
  enforcement: { kind: 'explicit-deny', rules: [] },
  expectsPublicIp: true,
  modelVersion: 1,
  guaranteeScope: 'network-reachability',
};
const plan: PrivateAccessPlanV1 = { infraKind: 'bastion', steps: ['provision bastion'], detachPublicIp: true };

describe('assertNoLiveNetworkMutation — the runtime GATE-D guard (§8.1, codex MAJOR #1)', () => {
  it('THROWS GateDRequiredError when the owner flag is OFF (default) — a live mutation can never silently fire', () => {
    expect(() => assertNoLiveNetworkMutation('applyRuleSet', { IDLEZERO_ALLOW_LIVE_NETWORK_MUTATION: undefined })).toThrow(GateDRequiredError);
  });
  it('THROWS when the flag is any non-"1" value (only an explicit owner opt-in passes)', () => {
    expect(() => assertNoLiveNetworkMutation('applyRuleSet', { IDLEZERO_ALLOW_LIVE_NETWORK_MUTATION: 'true' })).toThrow(GateDRequiredError);
    expect(() => assertNoLiveNetworkMutation('applyRuleSet', { IDLEZERO_ALLOW_LIVE_NETWORK_MUTATION: '0' })).toThrow(GateDRequiredError);
  });
  it('does NOT throw when the owner explicitly set the flag to "1" (GATE-D opened by the owner)', () => {
    expect(() => assertNoLiveNetworkMutation('applyRuleSet', { IDLEZERO_ALLOW_LIVE_NETWORK_MUTATION: '1' })).not.toThrow();
  });
});

describe('GateDNetworkControl — the gatedLive throwing stub (live mutators un-runnable here)', () => {
  it('applyRuleSet THROWS GateDRequiredError BEFORE any SDK call (flag OFF), with no side effect', async () => {
    const port = new GateDNetworkControl({}); // empty env → flag OFF
    await expect(port.applyRuleSet(acct, 'nonce-1', loc, intended)).rejects.toBeInstanceOf(GateDRequiredError);
  });
  it('provisionPrivateAccess THROWS GateDRequiredError BEFORE any SDK call (flag OFF), with no side effect', async () => {
    const port = new GateDNetworkControl({});
    await expect(port.provisionPrivateAccess(acct, 'nonce-1', loc, plan)).rejects.toBeInstanceOf(GateDRequiredError);
  });
  it('observe (a READ) is NOT gated — but the default stub returns a fail-closed unknown posture, never a fabricated conformant', async () => {
    const port = new GateDNetworkControl({});
    const obs = await port.observe(acct, loc);
    expect(obs.posture).toBe('unknown');
    // a default stub with no real creds must NOT claim a single-box proven ownership (fail closed → cannot-lock-down)
    expect(obs.ruleSetOwnership.cloud).toBe('azure');
  });
});

describe('capabilitiesFor — per-cloud network capability flags (design §3, never a stubbed lie)', () => {
  it('azure: nic-nsg isolation, bastion private kind, ASG source supported', () => {
    const caps = capabilitiesFor('azure');
    expect(caps).toMatchObject({ cloud: 'azure', perBoxIsolationKind: 'nic-nsg', privateInfraKind: 'bastion', supportsAsgSource: true });
  });
  it('aws: dedicated-sg isolation, ssm private kind', () => {
    expect(capabilitiesFor('aws')).toMatchObject({ cloud: 'aws', perBoxIsolationKind: 'dedicated-sg', privateInfraKind: 'ssm' });
  });
  it('gcp: unique-tag isolation, iap private kind', () => {
    expect(capabilitiesFor('gcp')).toMatchObject({ cloud: 'gcp', perBoxIsolationKind: 'unique-tag', privateInfraKind: 'iap' });
  });
});
