/**
 * The Azure per-CONTEXT seam factory (BLOCKER #0 wiring-lifetime, seam-rewire-DESIGN §1.1.1 lines 150-158) — the
 * Azure realization of `ProviderSeamFactory`. It is the structural fix for the "singleton trusts the ref" IDOR: a
 * module/worker calls `forContext(ctx)` with its ALREADY-SERVER-RESOLVED `OrgContext`, and the factory closes the
 * ctx-bound `resolveAccountDoc` (account-ref.ts) over THAT ctx — so `acct.orgScopeId === ctx.orgId` is re-checked
 * BEFORE any decrypt, and a forged/stale `orgScopeId` can never select a foreign org's `o_<org>_accounts` collection.
 *
 * It then builds the Azure seams with the credential MINT wired in (the credential-bearing port, §1.3 Option A):
 * `AzureIdentityModel.credentialFor` (bound to this ctx's resolver) is handed to `AzurePowerControl`/`AzureCostReader`/
 * `AzureInventory` as their credential SOURCE, so a secretless `AccountRefV1` is minted+attached adapter-side and never
 * reaches the live service without its credential.
 *
 * ADDITIVE & NOT YET CONSUMED: nothing in a running module imports this (the MODULE/WORKER wiring that CALLS
 * `forContext` is Steps 1-5). This pass ships the ARTIFACT + its construction + tests; the real `AzureComputeService`/
 * `CostManagementService`/`MtAzureCredentialFactory` + the accounts-repo lookup are injected at the rewire wave (their
 * @Optional defaults throw loudly until then — never a silent no-op). ZERO live Azure here (live = GATE-D).
 */
import { Injectable, Optional } from '@nestjs/common';
import type { ContextBoundSeams, ProviderSeamFactory } from '../provider-seam';
import type { OrgContext } from '../../org/org.service';
import { makeOrgBoundAccountDocResolver, type OrgScopedAccountLookup } from '../account-ref';
import { AzureIdentityModel, type AzureCredentialFactoryPort, type AccountDocResolver } from './azure-identity';
import { AzurePowerControl, type AzureComputePort } from './azure-power-control';
import { AzureCostReader, type AzureCostPort } from './azure-cost-reader';
import { AzureInventory, type AzureInventoryPort } from './azure-inventory';
import { AzureMonitoringReader, type AzureActivityProbePort } from './azure-monitoring-reader';
import { trustedScopeFromContext } from '../../org/trusted-org-scope';

/** The infrastructure the factory needs ONCE (cross-context): the existing Azure services + the org-scoped account
 *  lookup + the decrypt factory. Each is @Optional with a throw-loud default so an unwired factory never silently
 *  no-ops; the rewire wave injects the real instances. None of these is request/context-scoped — only the resolver is. */
export interface AzureSeamFactoryDeps {
  compute: AzureComputePort;
  cost: AzureCostPort;
  inventory: AzureInventoryPort;
  /** OPTIONAL (A5): the Activity-Log probe source (the existing AzureActivityService). Absent → the seam set
   *  omits `monitoring` and the verify check degrades honestly to unavailable — never a silent fake ok. */
  activity?: AzureActivityProbePort;
  credentialFactory: AzureCredentialFactoryPort;
  /** The org-scoped accounts-repo lookup `get(ctx, id)` — the SAME safe path used today (org-collection-scoped). */
  accountLookup: OrgScopedAccountLookup;
}

@Injectable()
export class AzureSeamFactory implements ProviderSeamFactory<OrgContext> {
  constructor(
    @Optional()
    private readonly deps: AzureSeamFactoryDeps = {
      compute: throwingCompute(),
      cost: throwingCost(),
      inventory: throwingInventory(),
      credentialFactory: { credentialFor: () => unwired('MtAzureCredentialFactory') },
      accountLookup: () => unwired('accounts repo lookup'),
    },
  ) {}

  /**
   * Build the ctx-bound seam set. The credential mint is closed over THIS server-resolved ctx: a forged/stale
   * `orgScopeId` on a ref handed to these seams resolves to `null` (no decrypt, never cross-org) — the IDOR defense.
   */
  forContext(ctx: OrgContext): ContextBoundSeams {
    // the SECURITY-LOAD-BEARING piece: resolveAccountDoc bound to the server-resolved ctx, NOT a singleton trusting acct.
    const resolveAccountDoc: AccountDocResolver = makeOrgBoundAccountDocResolver(ctx, this.deps.accountLookup);
    const identity = new AzureIdentityModel(this.deps.credentialFactory, resolveAccountDoc, trustedScopeFromContext(ctx));
    // the credential SOURCE the adapters mint+attach through (the credential-bearing port, §1.3).
    const credentialFor = (acct: Parameters<typeof identity.credentialFor>[0]) => identity.credentialFor(acct);
    return {
      identity,
      power: new AzurePowerControl(this.deps.compute, credentialFor),
      cost: new AzureCostReader(this.deps.cost, credentialFor),
      inventory: new AzureInventory(this.deps.inventory, credentialFor),
      // A5: only offered when the activity port is wired — an absent port means "monitoring unprobeable here",
      // surfaced by the consumer as unavailable (never fabricated).
      ...(this.deps.activity ? { monitoring: new AzureMonitoringReader(this.deps.activity, credentialFor) } : {}),
    };
  }
}

function unwired(what: string): never {
  throw new Error(`AzureSeamFactory: ${what} not wired (inject AzureSeamFactoryDeps; live = GATE-D)`);
}
function throwingCompute(): AzureComputePort {
  return {
    getManagedVm: () => unwired('AzureComputeService'),
    start: () => unwired('AzureComputeService'),
    deallocate: () => unwired('AzureComputeService'),
    casOverrideTag: () => unwired('AzureComputeService'),
    mergeScheduleTags: () => unwired('AzureComputeService'),
  };
}
function throwingCost(): AzureCostPort {
  return { subscriptionTotal: () => unwired('CostManagementService'), monthToDate: () => unwired('CostManagementService') };
}
function throwingInventory(): AzureInventoryPort {
  return { listManagedVmRefsWithTags: () => unwired('AzureComputeService') };
}
