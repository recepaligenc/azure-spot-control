/**
 * The `NetworkControlV1` provider seam (the §3.6 narrow named edge) + the runtime GATE-D guard (§8.1).
 *
 * It lives beside the provider seam (api-side) because its method surface needs the api seam types
 * (`AccountRefV1`/`VmLocatorV1`); the cloud-neutral DTOs it speaks (Observed/Intended/drift/capabilities) live in
 * `@idlezero/contracts`. `observe` + `capabilities` are READS / pure metadata → SAFE. `applyRuleSet` +
 * `provisionPrivateAccess` are LIVE customer-network mutators → GATE-D.
 *
 * Runtime GATE-D guard (codex MAJOR #1): the live-mutating methods are wrapped by `assertNoLiveNetworkMutation`,
 * which THROWS a typed `GateDRequiredError` BEFORE any SDK call unless the explicit owner flag
 * `IDLEZERO_ALLOW_LIVE_NETWORK_MUTATION === '1'` is set (default OFF). This makes the gate MACHINE-ENFORCED, not just
 * documented: "SAFE to build" can never silently become "a live customer-network mutation ran in CI/dev". The real
 * Azure SDK realization of these mutators is built behind the SAME isolation gate as `mt-vmops.restrictNsgSource`
 * (NIC-scoped/managed/this-org NSG) and is wired by the owner stage — NOT here.
 */
import { Injectable } from '@nestjs/common';
import { GateDRequiredError } from './access-errors';
import type { AccountRefV1, VmLocatorV1 } from '../../providers/provider-seam';
import type {
  CloudProvider,
  IntendedRuleSetV1,
  NetworkCapabilitiesV1,
  ObservedNetworkV1,
  PrivateAccessPlanV1,
  PrivateAccessRefV1,
} from '../../../../contracts/src/m10-access-modes';

/** The seam the PURE lockdown/drift domain calls — the SDK sits at the edge inside an adapter (never in the domain). */
export interface NetworkControlPort {
  observe(acct: AccountRefV1, loc: VmLocatorV1): Promise<ObservedNetworkV1>;
  applyRuleSet(acct: AccountRefV1, orgNonce: string, loc: VmLocatorV1, intended: IntendedRuleSetV1): Promise<ObservedNetworkV1>;
  provisionPrivateAccess(acct: AccountRefV1, orgNonce: string, loc: VmLocatorV1, plan: PrivateAccessPlanV1): Promise<PrivateAccessRefV1>;
  capabilities(cloud: CloudProvider): NetworkCapabilitiesV1;
}

export const NETWORK_CONTROL = Symbol('NETWORK_CONTROL');

/**
 * The runtime GATE-D guard. THROWS `GateDRequiredError` unless the owner explicitly opted in
 * (`IDLEZERO_ALLOW_LIVE_NETWORK_MUTATION === '1'`). Called at the TOP of every live mutator, before any SDK call.
 */
export function assertNoLiveNetworkMutation(op: string, env: Record<string, string | undefined> = process.env): void {
  if (env.IDLEZERO_ALLOW_LIVE_NETWORK_MUTATION !== '1') {
    throw new GateDRequiredError(op);
  }
}

/** Per-cloud network capability flags (design §3 — never a stubbed lie; a cloud lacking a primitive hides the control). */
export function capabilitiesFor(cloud: CloudProvider): NetworkCapabilitiesV1 {
  switch (cloud) {
    case 'azure':
      return { cloud, supportsAsgSource: true, supportsPrivateMode: true, privateInfraKind: 'bastion', perBoxIsolationKind: 'nic-nsg' };
    case 'aws':
      return { cloud, supportsAsgSource: true, supportsPrivateMode: true, privateInfraKind: 'ssm', perBoxIsolationKind: 'dedicated-sg' };
    case 'gcp':
      return { cloud, supportsAsgSource: true, supportsPrivateMode: true, privateInfraKind: 'iap', perBoxIsolationKind: 'unique-tag' };
  }
}

/** A fail-closed unknown posture — a default-stub observe that has no real creds must NEVER fabricate `conformant`. */
function unknownPosture(cloud: CloudProvider): ObservedNetworkV1 {
  const ownership =
    cloud === 'aws'
      ? { cloud: 'aws' as const, sgManaged: false, sgOrgNonce: null, attachedInstanceCount: null }
      : cloud === 'gcp'
        ? { cloud: 'gcp' as const, labelManaged: false, labelOrgNonce: null, targetTagExclusive: null }
        : { cloud: 'azure' as const, nsgScope: 'unknown' as const, nsgManaged: false, nsgOrgNonce: null };
  return {
    hasPublicIp: false,
    publicIpCidr: null,
    boxIdentity: { privateIp: null, nicAsgIds: [], tagsOrSas: [] },
    inbound: [],
    ruleSetOwnership: ownership,
    posture: 'unknown',
    providerDefaultRuleNames: [],
  };
}

/**
 * The default GATE-D-gated NetworkControl (the SAFE-build provider). `observe` returns a fail-closed unknown posture
 * (no real cloud read wired here → the drift check yields `unknown`, never a fabricated conformant — design §4); the
 * live mutators THROW the GATE-D guard before any SDK call. The owner stage replaces this with the real
 * SDK-backed adapter (built behind the existing isolation gate), keeping the live path behind the SAME guard.
 */
@Injectable()
export class GateDNetworkControl implements NetworkControlPort {
  constructor(private readonly env: Record<string, string | undefined> = process.env) {}

  async observe(acct: AccountRefV1, _loc: VmLocatorV1): Promise<ObservedNetworkV1> {
    void _loc;
    // No live creds wired in the safe build → a fail-closed unknown posture (the drift check treats it as `unknown`).
    return unknownPosture(acct.provider);
  }

  async applyRuleSet(_acct: AccountRefV1, _orgNonce: string, _loc: VmLocatorV1, _intended: IntendedRuleSetV1): Promise<ObservedNetworkV1> {
    assertNoLiveNetworkMutation('applyRuleSet', this.env); // ⛔ GATE-D — throws before any SDK call
    // unreachable in the safe build; the owner-wired adapter performs the real, isolation-gated NSG mutation here.
    throw new GateDRequiredError('applyRuleSet');
  }

  async provisionPrivateAccess(_acct: AccountRefV1, _orgNonce: string, _loc: VmLocatorV1, _plan: PrivateAccessPlanV1): Promise<PrivateAccessRefV1> {
    assertNoLiveNetworkMutation('provisionPrivateAccess', this.env); // ⛔ GATE-D — throws before any SDK call
    throw new GateDRequiredError('provisionPrivateAccess');
  }

  capabilities(cloud: CloudProvider): NetworkCapabilitiesV1 {
    return capabilitiesFor(cloud);
  }
}
