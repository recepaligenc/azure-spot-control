/**
 * The Azure PowerControl adapter — the Azure realization of the shared `PowerControlV1` seam. ADDITIVE & thin: it
 * DELEGATES to the EXISTING `AzureComputeService` (`getManagedVm` / `start` / `deallocate` / `casOverrideTag`),
 * which is unchanged. It adds NO new Azure SDK calls; it only (1) parses the canonical ARM id into the `{rg,name}`
 * those methods take as separate params (`azure-locator.ts`), (2) re-gates the id authority (grammar + same-
 * subscription + parallel-field-can't-contradict), and (3) normalizes the existing `ManagedVm` → the cloud-agnostic
 * `ManagedBoxV1` and maps a raw start error → the SAME `azure-error` taxonomy the worker already uses (never diverged).
 *
 * PURE OF DECISIONS (§3.6) — it only EXECUTES a power action the pure domain already decided; the reconcile worker
 * stays READ-ONLY on intent (`casOverrideTag` is the activator/UI seam, never a worker tag write — the existing
 * service enforces the CAS). The managed/spot ISOLATION gate is the existing service's `getManagedVm` returning null
 * for an unmanaged VM — identical placement to the AWS reference adapter. ZERO live Azure here (live = GATE-D).
 */
import { Injectable, Logger, Optional } from '@nestjs/common';
import type { AccountRefV1, ManagedBoxV1, PowerControlV1, ProviderCredentialV1, ScheduleTagInputV1, TagMap, VmLocatorV1 } from '../provider-seam';
import { classifyAzureError, safeAzureMessage } from '../../azure/azure-error';
import { LiveTagWriteGatedError } from '../../azure/live-tag-write-gate';
import { TAG, type ManagedVm, type PowerState } from '../../azure/vm-tags';
import type { AccountRef } from '../../azure/azure-credential';
import { accountRefV1ToAzureAccountRef, armIdToLocator, toAzureAccountRefWithCred, type AzureVmLocator } from './azure-locator';
import type { DelegatedUserCredential } from '../../auth/obo/delegated-credential';

/**
 * The credential SOURCE the adapter mints through (the Azure analog of AWS's injected `ec2For` factory) — it is the
 * seam's `IdentityModelV1.credentialFor`. Injected (Steps 1-5 wire the real `AzureIdentityModel`); the @Optional
 * default returns null so an UNWIRED adapter derives the bare secretless ref EXACTLY as before this pass (no behavior
 * change until a source is wired). When a source IS present, the adapter mints + attaches the credential BEFORE
 * delegating, so a secretless ref never reaches the live service without its credential (seam-rewire-DESIGN §1.3).
 */
export type AzureCredentialSource = (acct: AccountRefV1) => Promise<ProviderCredentialV1>;

/**
 * The narrow surface of the existing AzureComputeService this adapter delegates to (§3.6 — a named seam so the
 * adapter is unit-testable with a fake, and so it imports a TYPE, never the concrete service into running modules).
 */
export interface AzureComputePort {
  getManagedVm(account: AccountRef, rg: string, name: string): Promise<ManagedVm | null>;
  start(account: AccountRef, rg: string, name: string, wait?: boolean): Promise<void>;
  deallocate(account: AccountRef, rg: string, name: string, wait?: boolean): Promise<void>;
  casOverrideTag(
    account: AccountRef,
    rg: string,
    name: string,
    expectActionId: string | null,
    patch: Record<string, string>,
  ): Promise<{ written: boolean }>;
  /** SAFE-MERGE the schedule intent tags (re-read + merge ONLY the schedule keys + 50-tag limit + ETag/412 + the
   *  default-off GATE-D guard) — the Wave-3 schedule-write primitive on the existing service. */
  mergeScheduleTags(account: AccountRef, rg: string, name: string, schedulePatch: Record<string, string>): Promise<void>;
}

/** A typed Azure power-control error carrying a SAFE category + the operation — never a raw SDK message (§3.7). */
export class AzurePowerError extends Error {
  constructor(
    readonly category: string,
    readonly op: string,
    safeMessage: string,
  ) {
    super(safeMessage);
    this.name = 'AzurePowerError';
  }
}

/** Azure VM power states → the canonical seam states. `deallocated` is the scaled-to-zero state; `deallocating`
 *  collapses to the canonical `stopping` (the seam has no separate `deallocating`). */
function normalizePower(state: PowerState): ManagedBoxV1['powerState'] {
  switch (state) {
    case 'running':
    case 'deallocated':
    case 'stopped':
    case 'starting':
    case 'stopping':
      return state;
    case 'deallocating':
      return 'stopping';
    default:
      return 'unknown';
  }
}

@Injectable()
export class AzurePowerControl implements PowerControlV1 {
  private readonly logger = new Logger(AzurePowerControl.name);

  /**
   * @param compute the EXISTING AzureComputeService (an `AzureComputePort`). In tests a fake; in a future wiring the
   *        real `AzureComputeService`. Optional default throws loudly so an unwired adapter never silently no-ops
   *        (mirrors the AWS reference; @Optional per the ctor-default DI rule).
   *
   * ⚠️ CREDENTIAL CONTRACT (rewire wave): the seam's `AccountRefV1` is SECRETLESS by design (§5.3) — so the
   * `AccountRef` this adapter derives via `accountRefV1ToAzureAccountRef` carries NO `spSecret`/`spCertPem`. A future
   * wiring MUST supply the decrypted credential via the DECRYPT path (`MtAzureCredentialFactory` / `AzureIdentityModel`)
   * or a credential-bearing port — the Azure analog of AWS's injected `ec2For` factory — NOT by handing this bare ref to
   * the live `AzureComputeService` (which would reject in `credentialFor`). Out of scope here (no real call in this wave).
   */
  constructor(
    @Optional()
    private readonly compute: AzureComputePort = {
      getManagedVm: () => {
        throw new AzurePowerError('not_wired', 'getManagedBox', 'AzureComputeService not wired (inject it; live = GATE-D)');
      },
      start: () => {
        throw new AzurePowerError('not_wired', 'start', 'AzureComputeService not wired (inject it; live = GATE-D)');
      },
      deallocate: () => {
        throw new AzurePowerError('not_wired', 'stop', 'AzureComputeService not wired (inject it; live = GATE-D)');
      },
      casOverrideTag: () => {
        throw new AzurePowerError('not_wired', 'casOverrideTag', 'AzureComputeService not wired (inject it; live = GATE-D)');
      },
      mergeScheduleTags: () => {
        throw new AzurePowerError('not_wired', 'setScheduleTag', 'AzureComputeService not wired (inject it; live = GATE-D)');
      },
    },
    /**
     * The credential SOURCE (= `IdentityModelV1.credentialFor`). @Optional default returns null so an UNWIRED adapter
     * delegates the bare secretless ref EXACTLY as before (no behavior change this pass); a wired source mints +
     * attaches the credential adapter-side BEFORE delegating (seam-rewire-DESIGN §1.3 Option A). Mocked-only here.
     */
    @Optional()
    private readonly credentialFor: AzureCredentialSource = async () => null as unknown as ProviderCredentialV1,
  ) {}

  /**
   * Resolve the locator into the existing service's `(account, rg, name)` params from the canonical ARM id (the
   * grammar-gated single source of truth). The ARM id is ALWAYS the authority: a malformed id is refused; the id's
   * embedded SUBSCRIPTION must equal the account scope (cross-account IDOR refusal); and any parallel `loc.name`
   * field may NOT contradict the ARM-derived name (a tampered locator that would redirect the call). Refused with
   * ZERO delegation in every case. When a credential source is wired, it mints + attaches the credential to the
   * Azure-internal `AccountRef` HERE (so every delegated call carries it); unwired, the bare ref is returned as before.
   */
  private async resolve(acct: AccountRefV1, loc: VmLocatorV1, op: string): Promise<{ account: AccountRef; parsed: AzureVmLocator }> {
    const { account: bare, parsed } = this.resolveIdAuthority(acct, loc, op);
    // credential-bearing port: ONLY after the id authority gates pass (never mint for a refused/cross-account id), and
    // ONLY when a source is wired — mint the WORKLOAD credential internally + attach the opaque TokenCredential.
    const cred = await this.credentialFor(acct);
    const account = cred ? toAzureAccountRefWithCred(bare, cred) : bare;
    return { account, parsed };
  }

  /**
   * The id-authority gates shared by the workload `resolve` and the delegated `resolveAsUser` (§3.6 — one gate, no
   * drift): the ARM id is the authority (grammar-gated), its embedded subscription must equal the account scope
   * (cross-account IDOR refusal), and any parallel `loc.name` may NOT contradict the ARM-derived name. Returns the
   * bare (credential-less) Azure ref + the parsed {rg,name}; refuses with ZERO delegation in every case.
   */
  private resolveIdAuthority(acct: AccountRefV1, loc: VmLocatorV1, op: string): { account: AccountRef; parsed: AzureVmLocator } {
    const account = accountRefV1ToAzureAccountRef(acct); // throws on a non-azure / unscopeable account, before any call
    const parsed = armIdToLocator(loc?.resourceId);
    if (!parsed) {
      throw new AzurePowerError('malformed_id', op, 'Box id is not a well-formed Azure VM resource id');
    }
    if (parsed.subscriptionId.toLowerCase() !== account.subscriptionId.toLowerCase()) {
      throw new AzurePowerError('cross_account', op, 'Box ARM id subscription does not match the account scope');
    }
    if (loc?.name && loc.name !== parsed.name) {
      throw new AzurePowerError('malformed_id', op, 'Locator name contradicts the canonical ARM id');
    }
    return { account, parsed };
  }

  /**
   * Resolve for an INTERACTIVE, USER-DELEGATED op (AUTH-ARCHITECTURE §3d, W4). It runs the SAME id-authority gates as
   * `resolve`, but attaches the USER's DELEGATED ARM credential (`cred.tokenCredential`) — NOT the workload credential.
   * It DELIBERATELY does NOT call `this.credentialFor` (the workload mint via `IdentityModelV1`): the delegated path
   * never routes through the workload identity (the T4 boundary). The delegated credential is a NOMINAL brand distinct
   * from the workload `ProviderCredentialV1`, so it can never be confused with the workload identity at the type level.
   */
  private resolveAsUser(acct: AccountRefV1, loc: VmLocatorV1, cred: DelegatedUserCredential, op: string): { account: AccountRef; parsed: AzureVmLocator } {
    const { account: bare, parsed } = this.resolveIdAuthority(acct, loc, op);
    // Attach the USER's delegated ARM TokenCredential to the Azure-internal ref (the credential-bearing port pattern),
    // so the delegated ARM call authorizes as the USER (their own Azure RBAC). No workload mint is ever consulted here.
    const account: AccountRef = { ...bare, tokenCredential: cred.tokenCredential };
    return { account, parsed };
  }

  async getManagedBox(acct: AccountRefV1, loc: VmLocatorV1): Promise<ManagedBoxV1 | null> {
    const { account, parsed } = await this.resolve(acct, loc, 'getManagedBox');
    let vm: ManagedVm | null;
    try {
      vm = await this.compute.getManagedVm(account, parsed.resourceGroup, parsed.name);
    } catch (err) {
      // an already-typed adapter error (e.g. the not-wired guard) is surfaced as-is, never masked as an SDK category.
      if (err instanceof AzurePowerError) throw err;
      const cat = classifyAzureError(err);
      // a not-found / forbidden scoped read is a clean "not managed here" → null (not an alarm); identical to AWS.
      if (cat === 'not_found' || cat === 'forbidden') return null;
      throw new AzurePowerError(cat, 'getManagedBox', safeAzureMessage(err));
    }
    if (!vm) return null; // the existing service applies the managedBy isolation gate (null = not ours / vanished)
    return {
      // BLOCKER #1 (seam-rewire-DESIGN §2.0): the LIVE box's own canonical id from the cloud read (`vm.azureId`), NOT
      // the echoed REQUEST id (`loc.resourceId`). Azure's native call is by the MUTABLE `(rg,name)` coordinate, so a
      // delete+recreate at the same RG+name yields a DIFFERENT `vm.id`; echoing the request id would hide it and the
      // consumer's name-reuse / IDOR guard (`managed.resourceId === expected`) would be trivially-true → defeated.
      // The id is grammar-gated identically to the request (getManagedVm only returns a real ARM-id'd VM).
      resourceId: vm.azureId,
      powerState: normalizePower(vm.powerState),
      priority: vm.priority === 'spot' ? 'spot' : vm.priority === 'ondemand' ? 'regular' : 'unknown', // never a guessed kind
      rootDeviceType: 'managed-disk', // Azure VM roots are always managed disks (retained on deallocate)
      tags: vm.tags as TagMap,
      ...(vm.vmId ? { instanceId: vm.vmId } : {}), // absent when Azure did not return one — never invented
      ...(vm.zones ? { zones: vm.zones } : {}),
      ...(vm.createdAt ? { createdAt: vm.createdAt } : {}), // Azure `timeCreated`; absent when not returned
      // RICH WORKER FIELDS (seam-rewire-DESIGN open-question 10) — a pure RE-SHAPE of the SAME `getManagedVm` read
      // (NO new live call). `getManagedVm` already returns name/resourceGroup/region/size/maxPrice/evictionPolicy
      // (azure-compute.service.ts:108-119), so the worker's mirror/eviction-audit/external-resize inputs are carried
      // through the seam unchanged. maxPrice/evictionPolicy stay DISTINCT (spot taxonomy not collapsed).
      name: vm.name,
      resourceGroup: vm.resourceGroup,
      region: vm.region,
      size: vm.size,
      maxPrice: vm.maxPrice, // `-1` = up to on-demand; undefined for on-demand — passed through verbatim, never $0-faked
      evictionPolicy: vm.evictionPolicy,
      // parsed coordinates: Azure's native call is by `(resourceGroup, name)` — the same `parsed` the delegation used.
      coordinates: { group: parsed.resourceGroup, name: parsed.name },
    };
  }

  async start(acct: AccountRefV1, loc: VmLocatorV1): Promise<void> {
    const { account, parsed } = await this.resolve(acct, loc, 'start');
    try {
      await this.compute.start(account, parsed.resourceGroup, parsed.name);
    } catch (err) {
      if (err instanceof AzurePowerError) throw err;
      // map into the DISTINCT taxonomy (capacity ≠ quota ≠ price ≠ sku ≠ auth/network) — reuse azure-error, never diverge.
      throw new AzurePowerError(classifyAzureError(err), 'start', safeAzureMessage(err));
    }
  }

  async stop(acct: AccountRefV1, loc: VmLocatorV1): Promise<void> {
    const { account, parsed } = await this.resolve(acct, loc, 'stop');
    try {
      // deallocate KEEPS the managed-disk root (the spot eviction-policy = retain data) — never a delete.
      await this.compute.deallocate(account, parsed.resourceGroup, parsed.name);
    } catch (err) {
      if (err instanceof AzurePowerError) throw err;
      throw new AzurePowerError(classifyAzureError(err), 'stop', safeAzureMessage(err));
    }
  }

  async casOverrideTag(
    acct: AccountRefV1,
    loc: VmLocatorV1,
    expectActionId: string | null,
    next: TagMap,
  ): Promise<{ written: boolean }> {
    const { account, parsed } = await this.resolve(acct, loc, 'casOverrideTag');
    // the CAS (in-mutex re-read + post-write-verified (formerly If-Match) staleness gate) lives in the existing service — pass the precondition
    // through and surface its {written} so a lost race is observable, never a silent clobber.
    try {
      return await this.compute.casOverrideTag(account, parsed.resourceGroup, parsed.name, expectActionId, next);
    } catch (err) {
      if (err instanceof AzurePowerError) throw err;
      throw new AzurePowerError(classifyAzureError(err), 'casOverrideTag', safeAzureMessage(err));
    }
  }

  /**
   * Write the SCHEDULE intent tags (Wave 3, design Decision B). The Azure realization DELEGATES to the existing
   * `AzureComputeService.mergeScheduleTags` — the SAFE merge (re-read live tags + merge ONLY the four `TAG.schedule*`
   * keys + 50-tag limit + ETag/412 + the default-off GATE-D guard). It maps the cloud-neutral `ScheduleTagInputV1`
   * to the four canonical schedule tag keys: `scheduleEnabled` (`'true'`/`'false'`), `openUk`/`closeUk` (`HH:MM` or
   * `''` when null), and `days` (CSV of the ISO weekdays). The id-authority gates (grammar + cross-account +
   * non-contradicting name) and the credential mint+attach run in `resolve()` BEFORE any delegation, identical to
   * the power methods — so a malformed/cross-account id is refused with ZERO delegation. ⛔ Live write = GATE-D.
   */
  async setScheduleTag(acct: AccountRefV1, loc: VmLocatorV1, schedule: ScheduleTagInputV1): Promise<void> {
    const { account, parsed } = await this.resolve(acct, loc, 'setScheduleTag');
    const patch: Record<string, string> = {
      [TAG.scheduleEnabled]: String(schedule.enabled),
      [TAG.openUk]: schedule.openUk ?? '',
      [TAG.closeUk]: schedule.closeUk ?? '',
      [TAG.days]: (schedule.days ?? []).join(','),
    };
    try {
      await this.compute.mergeScheduleTags(account, parsed.resourceGroup, parsed.name, patch);
    } catch (err) {
      if (err instanceof AzurePowerError) throw err;
      // GATE-D: surface the gated error DISTINCTLY (§3.7 typed taxonomy) rather than collapsing it into a generic
      // provider error — the caller/owner must see "this is owner-gated", not a misleading SDK category.
      if (err instanceof LiveTagWriteGatedError) throw err;
      throw new AzurePowerError(classifyAzureError(err), 'setScheduleTag', safeAzureMessage(err));
    }
  }

  // ── OBO delegated per-user methods (AUTH-ARCHITECTURE §3d, W4) — INTERACTIVE ONLY, mocked ────────────────────
  // Each performs the ARM op UNDER THE USER's DELEGATED credential (their own Azure RBAC). They fully AWAIT the ARM
  // call and THROW on refusal (an Azure 403 → the mapped `forbidden` category) — never fire-and-forget (codex R3),
  // so a lack-of-RBAC refusal cannot arrive after the caller has committed worker-consumable intent. They never
  // route through the workload mint (`credentialFor`/`IdentityModelV1`) — the delegated credential is the ONLY
  // identity used, so a lower-Azure-RBAC user is refused BY AZURE, never silently retried as the workload identity.

  async startAsUser(acct: AccountRefV1, loc: VmLocatorV1, cred: DelegatedUserCredential): Promise<void> {
    const { account, parsed } = this.resolveAsUser(acct, loc, cred, 'startAsUser');
    try {
      // fully awaited — an Azure 403 (user lacks RBAC) throws here and is mapped to `forbidden`, before any caller
      // side effect (the caller writes the override tag ONLY after this resolves — power-before-tag, §5a STEP 2/3).
      await this.compute.start(account, parsed.resourceGroup, parsed.name);
    } catch (err) {
      if (err instanceof AzurePowerError) throw err;
      throw new AzurePowerError(classifyAzureError(err), 'startAsUser', safeAzureMessage(err));
    }
  }

  async stopAsUser(acct: AccountRefV1, loc: VmLocatorV1, cred: DelegatedUserCredential): Promise<void> {
    const { account, parsed } = this.resolveAsUser(acct, loc, cred, 'stopAsUser');
    try {
      await this.compute.deallocate(account, parsed.resourceGroup, parsed.name); // deallocate KEEPS the managed-disk root
    } catch (err) {
      if (err instanceof AzurePowerError) throw err;
      throw new AzurePowerError(classifyAzureError(err), 'stopAsUser', safeAzureMessage(err));
    }
  }

  async casOverrideTagAsUser(
    acct: AccountRefV1,
    loc: VmLocatorV1,
    cred: DelegatedUserCredential,
    expectActionId: string | null,
    next: TagMap,
  ): Promise<{ written: boolean }> {
    // uses ONLY the delegated credential (no workload fallback) — the tag write is a user-RBAC'd mutation too (§5).
    const { account, parsed } = this.resolveAsUser(acct, loc, cred, 'casOverrideTagAsUser');
    try {
      return await this.compute.casOverrideTag(account, parsed.resourceGroup, parsed.name, expectActionId, next);
    } catch (err) {
      if (err instanceof AzurePowerError) throw err;
      throw new AzurePowerError(classifyAzureError(err), 'casOverrideTagAsUser', safeAzureMessage(err));
    }
  }
}
