import { KeptDisksService } from './kept-disks.service';
import { BadRequestException, ConflictException, ForbiddenException, HttpException, HttpStatus, Inject, Injectable, Logger, NotFoundException, Optional, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { MongoService } from '../../mongo/mongo.service';
import { randomBytes } from 'crypto';
import { RunCommandThrottle } from './run-command-throttle';
import { BoxOperationsService } from './box-operations.service';
import { MongoVmsRepo, type VmDoc } from '../repos/vms.repo';
import { MongoAccountsRepo, type AccountDoc } from '../repos/accounts.repo';
import { capabilityEvidenceFromAccount } from '../capabilities/capability-evidence';
import { MongoAuditRepo } from '../repos/audit.repo';
import { MtAzureCredentialFactory } from '../mt-reconcile/mt-azure-credential.factory';
import { maxPriceError } from '../../spot/spot-maxprice';
import { readPriority, decidePriorityMatch, PRIORITY_REFUSAL_MESSAGE } from '../vm-priority';
import { AzureDiskService } from '../../azure/azure-disk.service';
import { AzureComputeService } from '../../azure/azure-compute.service';
import { AzureNetworkService } from '../../azure/azure-network.service';
import { AzureLockService } from '../../azure/azure-lock.service';
import { AzurePlacementService } from '../../azure/azure-placement.service';
import { rankPlacement } from '../../azure/placement-rank';
import type { PlacementAdvice } from '@spot/contracts';
import { AzureQuotaService } from '../../azure/azure-quota.service';
import { EntitlementService } from '../../billing/entitlement.service';
import { resourceGroupFromId, TAG } from '../../azure/vm-tags';
import { vmBelongsToOrgAccount, tagValues, isBlankTagValue } from '../../azure/spot-org-gate';
import { validateCidr } from '../../azure/network-posture';
import { AzureOperationError, SafeAzureError, classifyAzureError } from '../../azure/azure-error';
import { liveVmCreateAllowed } from '../../azure/live-vm-create-gate';
import { validateScheduleInput, type NormalizedScheduleInput } from './schedule-validate';
import { accountRefFromAccountDoc } from '../../providers/account-ref';
import type { PowerControlV1, ProviderSeamFactory, ScheduleTagInputV1, VmLocatorV1 } from '../../providers/provider-seam';
import { OboService } from '../../auth/obo/obo.service';
import { OboError } from '../../auth/obo/obo-exchange.port';
import type { DelegatedUserCredential } from '../../auth/obo/delegated-credential';
import { toSafe, scheduleResponse, MtVmsService, type SafeVm, type MtVmSchedule } from './mt-vms.service';
import type { ReleaseResponseV1, BoxOperationV1, DataDiskChoiceV1, VmDisk, VmSnapshot, VmNetwork, VmLock, QuotaIncreaseResult } from '@spot/contracts';
import { boundGrantScope, withListingPolicy, type AccountRef } from '../../azure/azure-credential';
import { OutOfGrantScopeError, resourceInGrantScope } from '../capabilities/grant-scope';
import { EXPRESS_EXCLUDED_BUNDLES } from '../../../../contracts/src/express-manifest';
import type { OrgContext } from '../org.service';
import { trustedScopeFromContext } from '../trusted-org-scope';
import { envNumber } from '../../common/env-number';
import { ticketFromEntry } from '../ownership/ownership-ledger';
import { azureRefFromId, type ClaimView } from '../ownership/ownership-record';
import { OwnershipOperationsService, observeVm, type FailurePolicy, type OperationHandle } from '../ownership/ownership-operations.service';
import { OwnershipWriteAnswerError } from '../../azure/ownership-write-token';
import { BoxTemplatesService } from '../mt-box-templates/box-templates.service';
import { CreateAttemptsService } from '../mt-box-templates/create-attempts.service';
import { BOX_ADDRESS_PORT, releaseDeletedBoxAddresses, type BoxAddressPort } from '../mt-domains/box-address.port';

/** One live quota-increase request per VM per this window (an out-of-band-reviewed request → spamming it is pure
 *  abuse surface). Gated on the last `quota-increase` audit row in the org's own log. Mirrors the legacy const. */
const QUOTA_REQUEST_COOLDOWN_MS = envNumber('QUOTA_REQUEST_COOLDOWN_MS', 3_600_000);

/** The managed-name-prefix gate (shared with createServer / the worker): a cloned VM's name must start with it. */
const MANAGED_NAME_PREFIX = () => process.env.MANAGED_NAME_PREFIX ?? '';

/** The DI token for the per-context provider seam factory mt-vms drives its POWER slice through (the Step-3 rewire). */
export const VMOPS_SEAMS = Symbol('VMOPS_SEAMS');

/**
 * The interactive-request context for an OBO-gated op (AUTH-ARCHITECTURE §3d, W4) — carries the express session id so
 * the OBO service can resolve THIS session's SSO subject token (the delegated identity is session-bound, §4.4). The
 * controller reads `req.sessionID`; a background/non-interactive caller passes nothing (→ the op refuses when OBO is on,
 * never escalates to the workload identity).
 */
export interface OboInteractiveContext {
  sessionId: string;
}

/**
 * Org-scoped RICH VM operations (Wave 3 of the Postgres→Mongo cut-over: porting the single-tenant VM features to
 * the multi-tenant model). The PATTERN: resolve the VM in the caller's org collection → its owning org account →
 * decrypt that account's creds into an AccountRef → call the EXISTING Azure SDK service (reused, not rewritten).
 * Physical per-org collection isolation means a resolved VM is always the caller org's. LIVE Azure mutations are
 * GATE-D (owner) — the Azure service is injected + mockable; this layer is the org-scoped access + resolution.
 */
/**
 * An Azure refusal the operator must SEE (LIFE-1 Part P): "not created by the app", "already exists — never
 * overwritten", "refusing to reuse … not owned by this organization". These are SafeAzureErrors with an already-safe
 * message, which a plain rethrow turned into "Internal server error" (the global filter hides a 5xx's text). A typed
 * step failure (AzureOperationError) is a 502 naming the step and cause, like the create route.
 */
/**
 * THE MONEY SWITCH FOR BOX ACTIONS (LIFE-1 Part G, BOX-GATE-02, owner-approved 2026-10-07). An action that creates a
 * new billed resource (data disk, public IP, snapshot, restored disk, Bastion) or permanently enlarges one (grow a disk,
 * resize the VM) needs the owner's per-run consent `ALLOW_LIVE_VM_CREATE=true` — the same switch a live create needs.
 * Checked after the box's ownership/fence reads and before any Azure write. Deliberately NOT gated: starting a box
 * and setting its max price, which govern the running cost of a box that already exists (gating them would stop
 * schedules from working).
 */
function assertSpendAllowed(action: string): void {
  if (!liveVmCreateAllowed()) {
    throw new ConflictException(`${action} creates or enlarges a billed Azure resource and needs the owner's money switch (ALLOW_LIVE_VM_CREATE=true) for this run — it is off`);
  }
}

async function surfacingRefusals<T>(work: Promise<T> | T): Promise<T> {
  try {
    return await work;
  } catch (err) {
    return azureRefusalToHttp(err);
  }
}

/**
 * GRANT-1 (2026-10-08): an express connection bound to one resource group may not write outside it. The plain reason
 * names only the account's OWN bound group — never the other group or resource id, which `OutOfGrantScopeError` keeps
 * off the response on purpose. A distinct 403 prefix, like run-command's `capability-unavailable`, because turning on
 * a switch will not help here; the next step is the Azure portal.
 */
function outsideConnectionScope(boundGroup: string, what: string): ForbiddenException {
  return new ForbiddenException(
    `outside-connection-scope: ${what} would be created in the resource group of this machine's virtual network, which is not "${boundGroup}" — the only resource group this connection may manage. Set it up for that network in the Azure portal.`,
  );
}

/** Refuse, before any Azure call, a write the account's bound resource group does not cover (one rule: `resourceInGrantScope`). */
function refuseOutsideBoundGroup(account: AccountRef, resourceId: string, what: string): void {
  const bound = boundGrantScope(account);
  if (bound && !resourceInGrantScope(resourceId, bound)) throw outsideConnectionScope(bound.resourceGroup ?? '', what);
}

function azureRefusalToHttp(err: unknown): never {
  // The service-level copy of the same refusal (AzureNetworkService checks it again before its first Azure call).
  if (err instanceof OutOfGrantScopeError) {
    throw new ForbiddenException('outside-connection-scope: the resource is outside the resource group this connection may manage');
  }
  if (err instanceof AzureOperationError) {
    throw new HttpException({ statusCode: HttpStatus.BAD_GATEWAY, message: err.message, code: `azure-${err.category}`, category: err.category, step: err.step }, HttpStatus.BAD_GATEWAY);
  }
  // the same envelope the global filter gives a SafeAzureError (review W23R3-01)
  if (err instanceof SafeAzureError) throw new ConflictException({ statusCode: HttpStatus.CONFLICT, message: err.message, code: 'azure-refused' });
  throw err;
}

@Injectable()
export class MtVmOpsService {
  private readonly log = new Logger(MtVmOpsService.name);
  /**
   * SEAM REWIRE (seam-rewire-DESIGN Step 3, PARTIAL/HYBRID): only the POWER slice of mt-vms goes through the
   * multi-cloud provider seam (`PowerControlV1`) — the `resolveLive` live ownership RE-GATE
   * (`getManagedVm` → `getManagedBox`), the manual-override TAG write (`casOverrideTag`), and the manual power
   * actions (`start` / `deallocate` → `stop`). The seam's Azure adapter DELEGATES to the SAME unchanged
   * `AzureComputeService`, so the live behavior is byte-identical (a pure refactor, no functional gain until
   * multi-cloud goes live). Invariants preserved:
   *  - NAME-REUSE / IDOR guard (mt-vmops.service.ts resolveLive): the re-gate compares the LIVE box's own id
   *    (`getManagedBox().resourceId`, which the Step-0 Azure adapter fix returns as the live `vm.azureId`, NOT the
   *    echoed request id) against the mirror's `vm.azureId` — so a delete+recreate at the same RG+name (a DIFFERENT
   *    live id) is still detected BEFORE any power write. SPOT-ONLY re-gate + the cross-org spotOrg-tag gate unchanged.
   *  - OVERRIDE-TAG CONTRACT unchanged: the API writes the manual-intent tag via the serialized `casOverrideTag`
   *    seam (the worker stays read-only on intent); a fresh actionId + manualOverrideMeta are stamped exactly as
   *    before, and `expectActionId=null` keeps it the newest unconditional action.
   *  - SECRETLESS CREDENTIAL ROUTING (§5.3): the power slice hands the seam ONLY a secretless `AccountRefV1` via the
   *    one sanctioned producer `accountRefFromAccountDoc(ctx, account)`; the credential is minted+attached INSIDE the
   *    adapter. The seam factory is obtained PER-CONTEXT (`forContext(ctx)`) so its resolver is bound to the
   *    server-resolved `OrgContext`, never a caller-supplied `orgScopeId` (the IDOR defense).
   * HYBRID (NOT rewired — no DiskControl/SnapshotControl/NetworkControl/lifecycle-ops seam exists, a separate Phase-1
   * capability): disk (`listDisks`/`growDisk`/`attachDisk`/`detachDisk`), snapshot (`list`/`create`/`restore`/
   * `delete`), network (`describe`/`restrictNsgRule`/`attachPublicIp`/`detachPublicIp`/`bastion*`/`getPrimaryNicId`)
   * and lifecycle (`redeploy`/`reimage`/`resize`/`updateMaxPrice`/`runCommand`) STAY on the direct Azure services
   * with the decrypted, credential-bearing `AccountRef` — tracked HYBRID, NOT a silent omission.
   */
  constructor(
    private readonly vms: MongoVmsRepo,
    private readonly accounts: MongoAccountsRepo,
    // HYBRID (disk/snapshot/network/lifecycle stay on direct Azure, no seam): the module still decrypts a
    // credential-bearing AccountRef for those direct legs (the secretless seam ref cannot drive a live Azure call).
    // The decrypt stays in the one existing seam (MtAzureCredentialFactory, §5.3). When the disk/network/lifecycle
    // seams are built (Phase 1) this dependency goes away — tracked HYBRID, NOT a silent omission.
    private readonly creds: MtAzureCredentialFactory,
    private readonly disk: AzureDiskService,
    private readonly compute: AzureComputeService, // HYBRID: kept for getPrimaryNicId + lifecycle ops (no seam)
    private readonly network: AzureNetworkService,
    private readonly audit: MongoAuditRepo,
    // Abuse guard for run-command (per-user rate-limit + per-VM in-flight mutex, §5.2/§5.6).
    private readonly throttle: RunCommandThrottle,
    // The per-context provider seam factory the POWER slice (live re-gate + override tag + start/stop) drives through.
    @Inject(VMOPS_SEAMS) private readonly seams: ProviderSeamFactory<OrgContext>,
    // Cut-over Phase A twins (/vms → mt/vms): lock read (locks + delete preflight), quota-request submit, the
    // entitlement cap-reserve seam (a clone is a NEW server → counts), and the shared toSafe/confirm read helpers.
    // All three services are registered providers of AzureModule/BillingModule (already imported by mt-vms.module).
    private readonly locks: AzureLockService,
    private readonly quota: AzureQuotaService,
    private readonly entitlement: EntitlementService,
    // OBO (AUTH-ARCHITECTURE §3d, W4) — the INTERACTIVE-ONLY delegated-per-user-Azure-RBAC layer for start/stop.
    // @Optional so a deployment/test that never enables OBO needs no wiring (when absent AND the flag is on, the
    // interactive op refuses with obo-disabled rather than silently escalating to the workload identity). It is
    // NEVER injected into the reconcile worker (the CORE INVARIANT §1 — a background op cannot reach it, T4/T7).
    private readonly mongo: MongoService,
    // LIFE-1: the journaled delete of a real box (accept / resume, the registry, the executor).
    private readonly boxOps: BoxOperationsService,
    @Optional() @Inject(OboService) private readonly obo: OboService | undefined,
    /**
     * Spot PLACEMENT scores — "is capacity likely for this size, in these regions?" (decision D13, group C).
     *
     * @Optional and LAST on purpose. LAST because inserting a parameter mid-list silently shifts every positional
     * construction after it — a break that type-checks in tests using `as never` and surfaces later as an
     * inexplicable undefined. @Optional because the many hand-built unit tests construct this service positionally
     * and must keep compiling; when it is absent the advice degrades to `unavailable`, which is the same honest
     * answer the live preview API's own failure produces. A fabricated score is never an option.
     */
    @Optional() @Inject(AzurePlacementService) private readonly placement: AzurePlacementService | undefined,
    /**
     * LIFE-1 Part D4 (attach a kept disk). @Optional and LAST for the same positional reason as `placement`; production
     * DI always supplies it (pinned by the composition-root e2e), and the action refuses rather than guesses without it.
     */
    @Optional() @Inject(KeptDisksService) private readonly keptDisks: KeptDisksService | undefined,
    /**
     * The ONE schedule-zone rule (box `scheduleTz` tag → org default → deployment default) that the read and the worker
     * also use, so `setSchedule` validates and reports in the zone the worker enforces. REQUIRED (and LAST, for the
     * positional reason above): a missing wiring used to fall back silently to tag → deployment default, which skipped
     * the org layer and put the write in a different zone than the worker. The optional parameters before it are typed
     * `T | undefined` (still `@Optional()` for DI) because TypeScript forbids a required parameter after a `?` one —
     * and each carries an explicit `@Inject(<class>)`, because a union type annotation emits no class metadata and Nest
     * then injects `undefined` without a word (found by the composition-root e2e on 2026-10-27: keptDisks vanished).
     */
    private readonly vmsService: MtVmsService,
    /**
     * The ownership operations (design §13): `release` runs as one. @Optional and LAST for the positional reason above —
     * the many hand-built unit tests construct this service positionally; production DI always supplies it (the
     * composition-root e2e pins it) and `release` refuses loudly without it.
     */
    @Optional() @Inject(OwnershipOperationsService) private readonly ownership?: OwnershipOperationsService,
    /**
     * REQ-BOX-TEMPLATE: the delete's template receipt (save-before-accept) and the `deleted` tombstone of a journaled create.
     * @Optional and LAST for the positional reason above, each with an explicit `@Inject` (a union annotation emits no class
     * metadata and Nest would inject `undefined` without a word); production DI always supplies them — pinned by
     * test/box-templates-wired-adversarial.e2e-spec.ts, since an absent one would run every delete as a receipt-less delete.
     */
    @Optional() @Inject(BoxTemplatesService) private readonly boxTemplates?: BoxTemplatesService,
    @Optional() @Inject(CreateAttemptsService) private readonly attempts?: CreateAttemptsService,
    /**
     * UI-F-011: a deleted box gives up its wake addresses (`BOX_ADDRESS_PORT`, the @Global MtBoxAddressModule — this module never
     * imports MtDomainsModule, see box-address.port.ts). @Optional and LAST for the positional reason above; without it a delete
     * still succeeds and says so in a warning.
     */
    @Optional() @Inject(BOX_ADDRESS_PORT) private readonly boxAddress?: BoxAddressPort,
  ) {}

  /**
   * PRE-CREATE capacity advice: for one size, how likely is spot capacity in each candidate region?
   *
   * WHY IT IS CAPACITY AND ONLY CAPACITY (DOMAIN §4). Spot has four distinct start-blocking classes — capacity,
   * quota, price and an unavailable size — and the operator's next step differs in every one. The placement score
   * answers exactly ONE of them. It says nothing about whether the subscription's quota has room, nothing about
   * whether the bid will hold, and nothing about whether the size exists in that region. Letting it read as a
   * general "will this work?" verdict would collapse the four classes the domain keeps apart, so the caller is
   * told what the number is about and the other three stay where they already live.
   *
   * WHY IT DEGRADES RATHER THAN GUESSES. The Azure endpoint behind it is PREVIEW, so it can be missing, renamed,
   * or forbidden for this account's role. Each of those returns a `reason` and an empty list — never an invented
   * score — because a fabricated capacity number would send someone to a region on the strength of nothing.
   *
   * It costs nothing: one management-plane READ, no resource touched, no money.
   */
  async placementAdvice(ctx: OrgContext, accountId: string, size: string, regions: string[]): Promise<PlacementAdvice> {
    const asOf = new Date().toISOString();
    const note = "Capacity only — Azure's own word for the chance of getting spot capacity when it was asked (the time is shown). It is not eviction risk: a region with capacity now can still reclaim boxes often — see Eviction & spot. It says nothing about your max-price bid; quota and a size the region does not offer are shown separately when Azure reports them, and a region without quota is never recommended. At most eight regions are compared — Azure's limit for one question.";
    const base = { asOf, size, scores: [] as PlacementAdvice['scores'], best: null, note };

    // The account must belong to THIS org — the same gate every other account-bearing read passes through. A
    // foreign id is "no such account", never a read performed under somebody else's subscription.
    const acct = await this.accounts.get(ctx, accountId);
    if (!acct) throw new BadRequestException('no such account in this organization');

    // Nothing to ask about is not a failure: an empty candidate list returns `ok` with no scores rather than
    // reporting the API unavailable, which would blame Azure for the caller passing nothing.
    const wanted = [...new Set(regions)].filter((r) => r.length > 0);
    if (wanted.length === 0) return { ...base, reason: 'ok' };

    if (!this.placement) return { ...base, reason: 'unavailable' };

    const account = await this.credRef(ctx, acct);
    const result = await this.placement.getSpotPlacementScores(account, size, wanted);
    if (result.reason !== 'ok') return { ...base, reason: result.reason };

    const { scores, best } = rankPlacement(result.raw);
    // The time AZURE answered — a cached answer keeps its own (DA8); stamping "now" called a 14-minute-old answer fresh.
    const answered = Number.isFinite(result.answeredAt) ? result.answeredAt : Date.parse(asOf);
    return { asOf: new Date(answered).toISOString(), size, reason: 'ok', scores, best, note };
  }

  /** The access keystone: org VM (by id, from the org's own collection) → its raw AccountDoc + the VM + nonce.
   *  It does NOT decrypt the credential (§5.3): the SECRETLESS power slice mints `accountRefFromAccountDoc(ctx, acct)`,
   *  and only the HYBRID disk/snapshot/network/lifecycle legs decrypt a credential-bearing ref via `credRef(acct)` at
   *  point of use — so a pure power op (start/stop/clearOverride) never decrypts a secret it doesn't use (codex). */
  private async resolve(ctx: OrgContext, vmId: string): Promise<{ acct: AccountDoc; vm: VmDoc; nonce: string }> {
    const vm = await this.vms.get(ctx, vmId);
    if (!vm) throw new NotFoundException('vm not found'); // a cross-org id is simply not in this org's collection
    const acct = await this.accounts.get(ctx, vm.accountId);
    if (!acct) throw new NotFoundException('the VM\'s account no longer exists in this org');
    return { acct, vm, nonce: acct.spOrgNonce };
  }

  /** Decrypt a credential-bearing Azure `AccountRef` for the HYBRID legs (disk/snapshot/network/lifecycle ops on the
   *  DIRECT Azure services — the secretless seam ref cannot drive a live call). The decrypt stays in the one existing
   *  seam (`MtAzureCredentialFactory`, §5.3) and runs ONLY after `resolveLive`'s ownership re-gate has passed. */
  private async credRef(ctx: OrgContext, acct: AccountDoc): Promise<AccountRef> {
    // GRANT-1: the listing policy rides along from the STORED account record (express + a bound resource group) —
    // every snapshot/Bastion listing below reads it. The same ref, untouched, for every other account.
    return withListingPolicy(await this.creds.toAccountRef(trustedScopeFromContext(ctx), acct), acct);
  }

  /** The seam locator for a VM — the mirror's canonical ARM id (`vm.azureId`); the Azure adapter re-parses {rg,name}
   *  from it with the grammar gate, so the power slice stops passing rg/name separately (seam-rewire-DESIGN §3). */
  private locatorFor(vm: VmDoc): VmLocatorV1 {
    return { resourceId: vm.azureId, name: vm.name };
  }

  /**
   * Resolve with a LIVE ownership re-gate: in addition to the org-collection scoping, re-check against the LIVE Azure
   * spotOrg tag (codex) — a fresh getManagedBox + vmBelongsToOrgAccount(account nonce) + a resourceId identity bind.
   * Defends against a stale/spoofed mirror row, a spotOrg tag that changed after mirroring, or name reuse, so neither
   * a live mutation NOR a metadata read can ever hit a VM the worker would reject. Both reads and mutations pay this
   * extra Azure round-trip — matching the single-tenant getDisks/getSnapshots, which also verifyManaged before listing.
   *
   * SEAM REWIRE (Step 3): the live re-gate read goes through `PowerControlV1.getManagedBox` (the seam's Azure adapter
   * delegates to the SAME unchanged `getManagedVm`). The IDOR / name-reuse bind compares the LIVE box's own id
   * (`managed.resourceId`, the live `vm.azureId` per BLOCKER #1) against the mirror's `vm.azureId` — same defense,
   * expressed through the seam, firing BEFORE any power write. It returns the raw `acct` (NOT a decrypted ref): the
   * SECRETLESS power slice mints the seam ref from it, and the HYBRID legs decrypt via `credRef(acct)` at point of use
   * (AFTER this gate has passed — so a foreign/name-reused/on-demand VM never reaches a live disk/IP read OR a decrypt).
   *
   * QUARANTINED VMs (FEAT-003): a quarantined VM has left the org's live managed set and must be blocked from all
   * power operations. The check fires BEFORE the live ownership re-gate (sooner failure, no Azure read).
   */
  private async resolveLive(ctx: OrgContext, vmId: string): Promise<{ acct: AccountDoc; vm: VmDoc; nonce: string }> {
    const { acct, vm, nonce } = await this.resolve(ctx, vmId);
    // FEAT-003: Block power operations for quarantined VMs BEFORE any Azure call
    if (vm.quarantinedAt) {
      throw new BadRequestException(`VM is quarantined (${vm.quarantineReason ?? 'unknown reason'}) — power operations refused; re-adopt it first to resume management`);
    }
    await this.assertLiveOwnership(ctx, acct, vm, nonce);
    return { acct, vm, nonce };
  }

  /**
   * The LIVE ownership RE-GATE — a fresh getManagedBox + spotOrg-tag + canonical-id-bind + spot-only check. SHARED by
   * EVERY rich op through `resolveLive`. It is NEVER skipped for a mock azureId HERE: a mock box whose {rg, name}
   * collides with a REAL unmanaged VM would otherwise let a live op (reimage/redeploy/resize/…) drive onto that real
   * VM (codex 2026-07-25 HIGH). The ONLY safe short-circuit is `deleteVm`, which performs NO Azure op for a mock box.
   */
  private async assertLiveOwnership(ctx: OrgContext, acct: AccountDoc, vm: VmDoc, nonce: string): Promise<void> {
    // PER-CONTEXT seam: the credential mint/resolver is closed over THIS server-resolved ctx (IDOR defense) — a
    // forged/stale orgScopeId on the secretless ref can never select a foreign org's accounts collection (§1.1.1).
    const power: PowerControlV1 = this.seams.forContext(ctx).power;
    const ref = accountRefFromAccountDoc(ctx, acct); // the SECRETLESS seam ref (non-secret identity only, §5.3)
    const managed = await power.getManagedBox(ref, this.locatorFor(vm));
    const gate = managed ? vmBelongsToOrgAccount({ name: vm.name, tags: managed.tags }, nonce) : { ok: false, reason: 'not-managed' as const };
    if (!gate.ok) throw new NotFoundException(`VM is not a managed server of this organization (${gate.reason})`);
    // codex: bind the LIVE VM to the mirrored canonical id — defends against name-reuse / a stale or spoofed mirror row
    // resolving to a DIFFERENT live VM that happens to share this RG+name and carry a valid org tag. Through the seam,
    // `managed.resourceId` IS the live box's own id (BLOCKER #1: the adapter returns `vm.azureId`, not the echoed req).
    if (managed!.resourceId !== vm.azureId) {
      throw new NotFoundException('live VM identity does not match the mirrored record (name reuse / stale row) — refused');
    }
    /**
     * The live box must be the KIND OF BOX OUR RECORD DESCRIBES. This replaces a spot-only refusal, on owner
     * decision D10 = `ISLET` (2026-09-09): on-demand became an explicit create-time opt-in at GATE-A on
     * 2026-07-10, and this gate was still refusing every operation on a box the owner had authorised.
     *
     * WHAT THIS CHECK IS, said honestly, because the comment it replaces argued from a rule that no longer held
     * and a guard resting on a wrong stated reason is how the next reader removes it.
     * It is a CORRECTNESS check, NOT an anti-substitution control, and the difference is not academic: the
     * reconcile worker mirrors live → mirror UNCONDITIONALLY for every org-owned box
     * (`mt-reconcile.service.ts:513`, forty lines ahead of any priority branch), so the record this compares
     * against is refreshed FROM the thing being compared. A box swapped at the same coordinate therefore
     * reconciles into agreement within one worker pass, and this check would then pass. Calling it a defence
     * against a swap would be claiming a control we do not have.
     * What it DOES catch is a record that disagrees with reality at the moment of the operation: a mis-migrated
     * or hand-edited row, a restore from a stale backup, or a clone that recorded the wrong kind — that last one
     * being a live defect until `cloneVm` was fixed in this same wave.
     * The actual ownership defences are the two checks ABOVE: the org-tag bind (:173) and the canonical-id bind
     * (:178). Those are what stop a foreign or name-reused box, and neither is weakened here.
     *
     * NORMALISED, NEVER COMPARED RAW. Three vocabularies name the same two kinds — live `'spot'|'regular'`
     * (provider-seam.ts:152), the mirror at create `'spot'|'on-demand'` (mt-vms.service.ts:216), and the mirror
     * after the worker's first pass `'spot'|'ondemand'` (mt-reconcile.service.ts:115). A raw `!==` would compare
     * `'regular'` with `'on-demand'` and refuse EVERY on-demand box: the very defect this replaces, wearing a
     * different message. `decidePriorityMatch` folds all three and fails closed on anything it cannot read.
     *
     * WHAT MOVED OUT OF HERE. Operations that are genuinely spot-only no longer lean on this distant gate to be
     * true — `setMaxPrice` and `requestQuotaIncrease` now assert it at their own site, where the claim is made.
     */
    const priorityMatch = decidePriorityMatch(managed!.priority, vm.priority);
    if (!priorityMatch.ok) {
      throw new NotFoundException(PRIORITY_REFUSAL_MESSAGE);
    }
  }

  /** Isolation gate: a snapshot may only be acted on if it belongs to THIS VM's managed snapshot set AND this org's
   *  nonce (codex: the org-scoped list fails closed on the spotOrg tag, so a foreign snapshot never appears). */
  private async assertManagedSnapshot(account: AccountRef, vm: VmDoc, snapshotId: string, nonce: string): Promise<void> {
    const owned = await this.disk.listSnapshots(account, vm.resourceGroup, vm.name, nonce);
    if (!owned.some((s) => s.id === snapshotId)) {
      throw new NotFoundException('snapshot is not a managed snapshot of this VM — refused');
    }
  }

  /** A unique, Azure-safe (≤80-char) resource name: a VM-name prefix (TRUNCATED to make room) + kind + an optional
   *  label + a unique suffix that is ALWAYS preserved in full (codex: a long VM name must never truncate the
   *  uniqueness out of the name, and the random component closes a concurrent same-millisecond create race). */
  private uniqueResourceName(vmName: string, kind: string, label?: string): string {
    const uniq = `${Date.now().toString(36)}${randomBytes(4).toString('hex')}`; // ~8 + 8 chars, never truncated
    const tail = `-${kind}${label ? `-${label}` : ''}-${uniq}`;
    return `${vmName.slice(0, Math.max(1, 80 - tail.length))}${tail}`;
  }

  // ---- disks ----
  async listDisks(ctx: OrgContext, vmId: string): Promise<VmDisk[]> {
    const { acct, vm } = await this.resolveLive(ctx, vmId); // codex: reads gate live too (parity with single-tenant)
    // each data disk says whether the app created it — the rule a Delete applies, with the Delete's own scope
    return this.disk.listDisks(await this.credRef(ctx, acct), vm.resourceGroup, vm.name, {
      orgNonce: acct.spOrgNonce, scope: { subscriptionId: acct.subscriptionId, rg: acct.scopeRg ?? vm.resourceGroup },
    });
  }
  /** A disk may only be acted on if it belongs to THIS VM (codex): list the VM's disks, match by the trusted id,
   *  then operate via the TRUSTED rg/name derived from that id — never a raw client-supplied disk name. */
  private async assertVmDisk(account: AccountRef, vm: VmDoc, diskId: string): Promise<VmDisk> {
    const owned = await this.disk.listDisks(account, vm.resourceGroup, vm.name);
    const target = owned.find((d) => d.id === diskId);
    if (!target) throw new NotFoundException('disk is not a disk of this VM — refused');
    return target;
  }
  /** GROW a disk identified by its trusted id (not a client name). Disks can only expand, never shrink. */
  async growDisk(ctx: OrgContext, vmId: string, diskId: string, newSizeGiB: number): Promise<void> {
    const { acct, vm } = await this.resolveLive(ctx, vmId);
    const account = await this.credRef(ctx, acct);
    const target = await this.assertVmDisk(account, vm, diskId);
    if (newSizeGiB <= target.sizeGiB) throw new BadRequestException('disks can only grow, never shrink');
    assertSpendAllowed('Growing a disk');
    // operate via the membership-verified id's RG + the trusted name from listDisks, never the raw client input
    await surfacingRefusals(this.disk.growDisk(account, resourceGroupFromId(target.id), target.name, newSizeGiB));
  }
  async attachDisk(ctx: OrgContext, vmId: string, sizeGiB: number, sku: string): Promise<void> {
    const { acct, vm, nonce } = await this.resolveLive(ctx, vmId);
    assertSpendAllowed('Adding a data disk');
    await surfacingRefusals(this.disk.attachDisk(await this.credRef(ctx, acct), vm.resourceGroup, vm.name, sizeGiB, sku, nonce)); // stamp spotOrg for billed attribution
  }
  /**
   * Attach a KEPT disk to this box (LIFE-1 Part D4). Creates nothing new, so the money switch is not needed (Part G).
   * The box action registration (BoxMutationInterceptor) and the live ownership re-gate run first.
   */
  async attachExistingDisk(ctx: OrgContext, vmId: string, diskId: string): Promise<void> {
    if (!this.keptDisks) throw new ServiceUnavailableException('attaching a kept disk is not available on this server');
    const { acct, vm } = await this.resolveLive(ctx, vmId);
    const account = await this.credRef(ctx, acct);
    await surfacingRefusals(this.keptDisks.attachToBox(ctx, acct, account, vm, diskId));
  }
  async detachDisk(ctx: OrgContext, vmId: string, diskId: string, deleteDisk: boolean): Promise<{ deleted: boolean; reason?: string }> {
    const { acct, vm, nonce } = await this.resolveLive(ctx, vmId);
    const account = await this.credRef(ctx, acct);
    await this.assertVmDisk(account, vm, diskId); // codex: only detach a disk proven to belong to this VM
    // the disk is deleted only if the app created it (LIFE-1 Part P); otherwise it is detached and kept, and the
    // result says why
    return surfacingRefusals(this.disk.detachDisk(account, vm.resourceGroup, vm.name, diskId, deleteDisk, nonce));
  }

  // ---- snapshots ----
  async listSnapshots(ctx: OrgContext, vmId: string): Promise<VmSnapshot[]> {
    const { acct, vm, nonce } = await this.resolveLive(ctx, vmId); // codex: reads gate live too (parity with single-tenant)
    return this.disk.listSnapshots(await this.credRef(ctx, acct), vm.resourceGroup, vm.name, nonce); // org-isolated via the spotOrg tag
  }
  /** Create a snapshot. The resource name is GENERATED SERVER-SIDE, always VM-namespaced (codex: a client-chosen
   *  name could collide/upsert another snapshot in the shared RG). An optional sanitized label is appended for
   *  human readability; a same-name collision in this VM's set is refused (the timestamp makes it near-impossible). */
  async createSnapshot(ctx: OrgContext, vmId: string, source: 'os' | 'data', label?: string): Promise<void> {
    const { acct, vm, nonce } = await this.resolveLive(ctx, vmId);
    const account = await this.credRef(ctx, acct);
    const safeLabel = (label ?? '').trim().replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 24);
    const snapName = this.uniqueResourceName(vm.name, source, safeLabel || undefined);
    const existing = await this.disk.listSnapshots(account, vm.resourceGroup, vm.name, nonce);
    if (existing.some((s) => s.name === snapName)) throw new BadRequestException('a snapshot with that name already exists');
    assertSpendAllowed('Taking a snapshot');
    await surfacingRefusals(this.disk.createSnapshot(account, vm.resourceGroup, vm.name, source, snapName, nonce)); // stamp the org nonce
  }
  /** Restore a snapshot to a NEW disk (never in-place). The snapshot MUST be one of this VM's managed snapshots, and
   *  the destination disk name is GENERATED SERVER-SIDE (codex: never a client-chosen same-RG disk name). */
  async restoreSnapshot(ctx: OrgContext, vmId: string, snapshotId: string): Promise<string> {
    const { acct, vm, nonce } = await this.resolveLive(ctx, vmId);
    const account = await this.credRef(ctx, acct);
    await this.assertManagedSnapshot(account, vm, snapshotId, nonce); // codex: no restoring a foreign/arbitrary snapshot
    const newDiskName = this.uniqueResourceName(vm.name, 'restore'); // server-side, VM-namespaced, uniqueness preserved
    assertSpendAllowed('Restoring a snapshot');
    return surfacingRefusals(this.disk.restoreSnapshot(account, vm.resourceGroup, vm.region, snapshotId, newDiskName, nonce)); // stamp spotOrg for billed
  }
  /** Delete a snapshot BY ID — validated to be one of this VM's managed snapshots of THIS org (codex: no arbitrary or
   *  cross-org delete); the RG/name are derived from the trusted id, never taken from the client. */
  async deleteSnapshot(ctx: OrgContext, vmId: string, snapshotId: string): Promise<void> {
    const { acct, vm, nonce } = await this.resolveLive(ctx, vmId);
    const account = await this.credRef(ctx, acct);
    await this.assertManagedSnapshot(account, vm, snapshotId, nonce);
    await surfacingRefusals(this.disk.deleteSnapshot(account, resourceGroupFromId(snapshotId), snapshotId.split('/').pop() ?? '', nonce)); // refused unless the app created it (Part P)
  }

  // ---- manual power / override (the API writes the manual-intent TAG; the worker stays read-only on intent) ----
  /** Apply a manual override to the LIVE Azure tags + (start/stop) the power action, then optimistically mirror it.
   *  The override is written by THIS manual action (it IS the manual intent — the worker only reads it). SPOT-ONLY:
   *  `start` resumes the existing spot VM, never an on-demand fallback. The override is STICKY (no auto-expiry) — the
   *  schedule-aware "resume at next open" pairs with MT schedule-setting (not yet ported) and is a documented follow-on. */
  private async applyOverride(ctx: OrgContext, vmId: string, override: 'run' | 'stop' | 'none', power: 'start' | 'deallocate' | null, obo?: OboInteractiveContext): Promise<SafeVm> {
    // OBO PRE-CHECK (AUTH-ARCHITECTURE §5.5(b), codex conformance) — when OBO is required for this interactive start/stop,
    // obtain the delegated credential BEFORE ANY Azure call, so an OBO-refused op makes ZERO Azure calls (not even the
    // workload-authenticated `resolveLive` re-gate READ). Only a Mongo lookup (`resolve` — no Azure) precedes it, to get
    // the account for the tenant. A background op can never reach this (T7): the whole branch is interactive-only.
    let delegatedCred: DelegatedUserCredential | undefined;
    const oboRequiredHere = power !== null && this.oboRequired();
    if (oboRequiredHere) {
      if (!this.obo) {
        // FAIL-CLOSED on a misconfiguration: flag ON but no OBO service wired → refuse (never a silent workload downgrade).
        throw new ForbiddenException({ error: 'OBO is enabled (AUTH_OBO_ENABLED) but the OBO service is not configured on this deployment', code: 'obo-disabled' });
      }
      const { acct: acctForObo } = await this.resolve(ctx, vmId); // Mongo-only (no Azure) — just to read the account tenant
      delegatedCred = await this.obtainDelegatedCredential(acctForObo, ctx.userId, obo); // throws typed on any OBO failure → ZERO Azure call
    }

    // The live ownership re-gate (spotOrg tag + live-id bind + spot-only). For the OBO path this now runs AFTER the
    // delegated credential is in hand (so an OBO refusal short-circuited above with no Azure call); the re-gate READ
    // itself stays on the workload seam (a read-only isolation gate, not a mutation/power op — documented HYBRID).
    const { acct, vm } = await this.resolveLive(ctx, vmId);
    // SEAM REWIRE (Step 3): the override TAG write + the power action go through `PowerControlV1` (the seam's Azure
    // adapter delegates to the SAME unchanged casOverrideTag/start/deallocate). PER-CONTEXT seam (ctx-bound resolver,
    // IDOR defense) + the SECRETLESS ref (the credential is minted+attached inside the adapter, §5.3).
    const seamPower: PowerControlV1 = this.seams.forContext(ctx).power;
    const ref = accountRefFromAccountDoc(ctx, acct);
    const loc = this.locatorFor(vm);
    // M6 §2.1 (codex BLOCKER #2): a manual override is an override-TAG write, so it MUST stamp a FRESH actionId +
    // refresh manualOverrideMeta — exactly like wake ingress + WakeExpiryService — and go through the SAME serialized
    // casOverrideTag seam (the per-VM tagMutex keyed sub/rg/name, enforced inside the Azure service). Without this, a
    // manual stop/run would leave a stale wake-meta, and a previously-scheduled WakeExpiryService CAS (keyed on the
    // OLD actionId) could still match and clobber this fresh manual action. expectActionId=null → this is the newest
    // action, an unconditional write (the API writes the manual intent; the worker stays READ-ONLY on intent).
    const actionId = 'k' + randomBytes(12).toString('hex');
    const meta = override === 'none'
      ? '' // clearing the override clears its provenance too (no stale meta survives a clear)
      : JSON.stringify({ actionId, wakeRequestId: null, source: 'ui', expiresAt: null });
    const overrideTag = {
      [TAG.manualOverride]: override,
      [TAG.manualOverrideUntil]: '',
      [TAG.manualOverrideMeta]: meta,
    };

    // OBO (AUTH-ARCHITECTURE §3d/§3e, W4) — an INTERACTIVE start/stop under the USER's OWN Azure RBAC. Gated ONLY for
    // start/stop (`power !== null`), the W4 slice; clear-override (power === null) stays on the current path. When
    // OBO is ON (§7-W4) the whole interactive start/stop runs under the delegated identity with a CRITICAL ordering:
    // obtain the delegated credential + perform the delegated POWER op FIRST, and write the worker-consumable override
    // TAG ONLY AFTER the power op succeeds — so a refused user op (no token / claims-challenge / Azure-403) leaves NO
    // worker-consumable intent the 24/7 worker could later converge under the WORKLOAD identity (T4 privilege
    // confusion). There is NO fallback to the workload identity (§3e default-refuse).
    //
    // The delegated credential was already obtained ABOVE (STEP 1), BEFORE `resolveLive` — so an OBO refusal made ZERO
    // Azure call (§5.5(b)). Here we perform STEP 2 (delegated power) then STEP 3 (delegated tag), power-before-tag.
    if (oboRequiredHere) {
      const cred = delegatedCred!; // obtained in the pre-check above (non-null when oboRequiredHere)
      // STEP 2 — the delegated POWER op AS THE USER, BEFORE any worker-consumable tag write. An Azure 403 (user lacks
      // RBAC) throws here → mapped to a 403 obo-forbidden → nothing downstream runs → no override tag, no mirror, no
      // audit (the residual-T4 defense: a refused user op leaves NO worker-consumable intent). NOT retried as workload.
      try {
        if (power === 'start') await seamPower.startAsUser(ref, loc, cred);
        else await seamPower.stopAsUser(ref, loc, cred); // deallocate → the seam's `stopAsUser` (retain-disk)
        // STEP 3 — the override intent tag AS THE USER (a user-RBAC'd mutation too, §5). It runs ONLY after the power
        // op succeeded — power-before-tag, so a power refusal never reaches it and leaves no worker-consumable intent.
        const oboCas = await seamPower.casOverrideTagAsUser(ref, loc, cred, null, overrideTag);
        if (oboCas && oboCas.written === false) {
          // power-before-tag is a deliberate T4 invariant (a refused power op must leave no worker-consumable
          // intent), so the power op HAS run here. Honest signal (codex R2): say so — the newer intent tag now
          // governs and the reconcile worker will converge the VM to IT; our mirror commit is skipped (below),
          // so the org mirror never claims an intent that lost.
          throw new ConflictException('your power action ran, but a newer power action superseded it — the newest intent now governs the box; refresh to see its state');
        }
      } catch (err) {
        if (err instanceof ConflictException) throw err;
        throw this.delegatedPowerErrorToHttp(err); // map a delegated-ARM error (403/auth/etc) → the §3e refusal; NO workload retry
      }
      return this.commitOverrideMirror(ctx, vm, override, power, overrideTag, meta);
    }

    // Default/OBO-off path (unchanged): the override TAG write + the power action on the workload/account seam. Used
    // when OBO is off ("feature not rolled out" — no behavior change) and for clear-override (not in the W4 slice).
    const casResult = await seamPower.casOverrideTag(ref, loc, null, overrideTag);
    if (!casResult.written) {
      // codex 2026-07-23 HIGH: our override lost to a concurrently-written fresher action — running the power
      // op now would fight the newest intent. Surface a retryable conflict instead (no side effect).
      throw new ConflictException('a newer power action was applied concurrently — refresh and retry');
    }
    if (power === 'start') await seamPower.start(ref, loc);
    else if (power === 'deallocate') await seamPower.stop(ref, loc); // deallocate → the seam's `stop` (retain-disk)
    return this.commitOverrideMirror(ctx, vm, override, power, overrideTag, meta);
  }

  /** Whether OBO is REQUIRED for an interactive start/stop — read directly from the env flag (§7-W4), so a
   *  flag-on-but-unwired deployment is detected and fails closed rather than silently using the workload identity. */
  private oboRequired(): boolean {
    const v = process.env.AUTH_OBO_ENABLED;
    return v === '1' || v?.toLowerCase() === 'true';
  }

  /**
   * Obtain the USER's delegated ARM credential for an interactive start/stop (STEP 1). Maps a typed `OboError` → the
   * HTTP-appropriate refusal (§3e degradation) so the interactive op degrades to a clear "needs Azure consent/
   * permission" — NEVER a workload-identity fallback. A claims-challenge is surfaced as a 401 (re-consent); an
   * Azure-forbidden as a 403; the rest as a typed 400/409. NO Azure side effect precedes this.
   */
  private async obtainDelegatedCredential(acct: AccountDoc, principalUserId: string, obo?: OboInteractiveContext): Promise<DelegatedUserCredential> {
    if (!this.obo) {
      // the flag is on but no OBO service is wired — refuse honestly, never a silent workload escalation.
      throw new ForbiddenException({ error: 'OBO is enabled but not configured on this deployment', code: 'obo-disabled' });
    }
    if (!obo?.sessionId) {
      // no session id threaded (a non-interactive caller) — refuse; the delegated identity is session-bound.
      throw new UnauthorizedException({ error: 'no interactive session for a delegated Azure operation', code: 'obo-no-subject-token' });
    }
    const tenantId = acct.azureTenantId; // the VM's account tenant — where the user's Azure RBAC is scoped
    if (!tenantId) {
      throw new BadRequestException({ error: 'account has no Azure tenant for a delegated operation', code: 'obo-no-subject-token' });
    }
    try {
      // The PERSON acting (ctx.userId — gateway-first) must own the subject; see OboService.getDelegatedArmToken.
      return await this.obo.getDelegatedArmToken(obo.sessionId, tenantId, principalUserId);
    } catch (err) {
      if (err instanceof OboError) throw this.oboErrorToHttp(err);
      throw err;
    }
  }

  /** Map a typed `OboError` → the HTTP refusal envelope (§3e). Each code is a DISTINCT, actionable failure mode. */
  private oboErrorToHttp(err: OboError): HttpException {
    const body = (code: string, message: string, extra: Record<string, unknown> = {}) => ({ error: message, code, ...extra });
    switch (err.code) {
      case 'obo-claims-challenge':
        // Conditional-Access step-up — surfaced ACTIONABLE (401 + the allow-listed claims challenge), never swallowed.
        return new HttpException(
          body('obo-claims-challenge', 'additional Azure verification is required — re-consent to continue', { claimsChallenge: err.claimsChallenge }),
          HttpStatus.UNAUTHORIZED,
        );
      case 'obo-forbidden':
        // the delegated token authorized as the USER but Azure refused (the user lacks Azure RBAC on this VM) — honest.
        return new HttpException(body('obo-forbidden', 'you do not have Azure permission to perform this action on this VM', {}), HttpStatus.FORBIDDEN);
      case 'obo-no-subject-token':
        return new HttpException(body('obo-no-subject-token', err.message, {}), HttpStatus.UNAUTHORIZED);
      case 'obo-disabled':
        return new HttpException(body('obo-disabled', err.message, {}), HttpStatus.FORBIDDEN);
      default:
        return new HttpException(body('obo-exchange-failed', 'the Azure authorization exchange failed — try again', {}), HttpStatus.BAD_GATEWAY);
    }
  }

  /**
   * Map a DELEGATED-ARM power/tag error (STEP 2/3) → the §3e HTTP refusal. The delegated ARM call runs UNDER THE USER's
   * OWN Azure RBAC, so an Azure 403 (`AzurePowerError` category `forbidden`) is the user's lack-of-permission — a 403
   * `obo-forbidden`, surfaced honestly, NEVER retried as the workload identity. A conditional-access/auth failure
   * (`auth_failed`) is surfaced as a 401 re-consent. An `OboError` (a fake/adapter that already typed it) passes
   * through its own mapping. Any other category is a typed 502 (the ARM op failed) — still NO workload fallback.
   */
  private delegatedPowerErrorToHttp(err: unknown): HttpException {
    if (err instanceof OboError) return this.oboErrorToHttp(err);
    const body = (code: string, message: string, extra: Record<string, unknown> = {}) => ({ error: message, code, ...extra });
    // AzurePowerError carries a `category` in the shared azure-error taxonomy (read structurally to avoid an import cycle).
    const category = (err as { category?: string })?.category;
    if (category === 'forbidden') {
      return new HttpException(body('obo-forbidden', 'you do not have Azure permission to perform this action on this VM', {}), HttpStatus.FORBIDDEN);
    }
    if (category === 'auth_failed') {
      // conditional-access / credential step-up on the delegated call — surface as a re-consent (401), never swallow.
      return new HttpException(body('obo-claims-challenge', 'additional Azure verification is required — re-consent to continue', {}), HttpStatus.UNAUTHORIZED);
    }
    if (typeof category === 'string') {
      // a DISTINCT provider category (capacity/quota/etc.) — surface it typed (§3.7), still no workload fallback.
      return new HttpException(body('obo-power-failed', 'the Azure operation failed under your account', { category }), HttpStatus.BAD_GATEWAY);
    }
    // an unexpected, non-typed error — re-throw as a 502 without leaking detail (§5.3).
    return new HttpException(body('obo-power-failed', 'the Azure operation failed under your account', {}), HttpStatus.BAD_GATEWAY);
  }

  /** Commit the optimistic mirror + audit for a manual override (shared by the OBO and the default paths). */
  private async commitOverrideMirror(ctx: OrgContext, vm: VmDoc, override: 'run' | 'stop' | 'none', power: 'start' | 'deallocate' | null, overrideTag: Record<string, string>, _meta: string): Promise<SafeVm> {
    void _meta;
    const tagsJson = { ...(vm.tagsJson ?? {}), ...overrideTag };
    const desiredState = override === 'run' ? 'running' : override === 'stop' ? 'stopped' : vm.desiredState;
    const powerState = power === 'start' ? 'starting' : power === 'deallocate' ? 'deallocating' : vm.powerState;
    await this.vms.applyManualIntent(ctx, vm._id, { powerState, desiredState, tagsJson, action: power ?? undefined });
    // audit the manual action into the org's own log — the power transitions ('start'/'deallocate') are also the
    // event history the cost running-hours reconstruction reads (parity with the single-tenant audited power ops).
    const auditAction = power ?? (override === 'none' ? 'override-clear' : 'override');
    await this.audit.append(ctx, { actorUserId: ctx.userId, action: auditAction, detail: `manual ${override}`, vmAzureId: vm.azureId });
    const updated = await this.vms.get(ctx, vm._id);
    return toSafe(updated ?? vm);
  }

  /** Manual run: override='run' + start the spot VM now. `obo` carries the session id for the OBO delegated path. */
  start(ctx: OrgContext, vmId: string, obo?: OboInteractiveContext): Promise<SafeVm> {
    return this.applyOverride(ctx, vmId, 'run', 'start', obo);
  }
  /** Manual stop: override='stop' + deallocate now. `obo` carries the session id for the OBO delegated path. */
  stop(ctx: OrgContext, vmId: string, obo?: OboInteractiveContext): Promise<SafeVm> {
    return this.applyOverride(ctx, vmId, 'stop', 'deallocate', obo);
  }
  /** Clear the manual override → back to the schedule (no power action; the worker reconciles to the schedule).
   *  NOT in the W4 OBO slice (no power op) — stays on the current path; the broader mutation surface is W4b. */
  clearOverride(ctx: OrgContext, vmId: string): Promise<SafeVm> {
    return this.applyOverride(ctx, vmId, 'none', null);
  }

  /**
   * Wave 3 (design Decision B) — SET the per-VM SCHEDULE by writing the Azure SCHEDULE TAGS (`scheduleEnabled`/
   * `openUk`/`closeUk`/`days`). The API writes the intent EXACTLY like manual override; the reconcile worker READS
   * those tags and converges power (read-only on intent). This lives BEHIND `MtVmOpsService` (the home of the
   * live-re-gated ops), NOT a thin MtVmsService passthrough, so it reuses the SAME `resolveLive()` live ownership
   * re-gate every rich op uses: re-check the live spotOrg tag + bind the live id to the mirror id, REJECTING a
   * non-spot / quarantined / unmanaged / name-reused / tag-drifted VM BEFORE any tag write (the IDOR/confused-deputy
   * defense — without it a stale mirror row could push schedule intent onto a wrong/again-reused VM).
   *
   * The tz is the box's own schedule zone (scheduleTz tag → org default → deployment default), the same chain the read
   * and the worker use — read from the MIRROR row (Mongo, not live) so a bad schedule is still a 400 before any live work.
   *
   * Flow: resolveLive re-gate → validate (luxon tz/DST-aware; days ISO 1..7) → `seam.setScheduleTag` (mutex + merge-
   * only-schedule-keys + 50-tag-limit + ETag, the live SDK write GATE-D-gated by default-off ALLOW_LIVE_TAG_WRITES)
   * → an audit row → return the `scheduleView` + tz (the Wave-2 `MtVmSchedule` shape, so "real matches mock" holds).
   * On EVERY failure (re-gate reject, bad schedule) ZERO provider tag call fires (the §5.5 invariant, asserted).
   */
  async setSchedule(ctx: OrgContext, vmId: string, dto: NormalizedScheduleInput): Promise<MtVmSchedule> {
    // 1. validate FIRST — a bad schedule is a 400 with ZERO live work (no re-gate read, no tag write). The tz the
    // window is expressed in is the box's OWN schedule zone (scheduleTz tag → org default → deployment default) — the
    // chain the read and the reconcile worker use. Only the mirror row is read here (Mongo, not live); validation is
    // tz/DST-aware.
    const mirror = await this.vms.get(ctx, vmId);
    if (!mirror) throw new NotFoundException('vm not found'); // a cross-org id is not in this org's collection
    const mirrorTags = (mirror.tagsJson ?? {}) as Record<string, string>;
    const tz = await this.vmsService.scheduleTzFor(ctx, mirrorTags);
    const reject = validateScheduleInput(dto, tz);
    if (reject) throw new BadRequestException(reject);

    // 2. the LIVE ownership re-gate (spotOrg tag + live-id bind + spot-only) — refuses a foreign / name-reused /
    // on-demand / unmanaged VM BEFORE any tag write (the same gate start/stop/disk ops pass).
    const { acct, vm } = await this.resolveLive(ctx, vmId);

    // 2b. (codex MAJOR) reject a QUARANTINED VM BEFORE any tag write. A quarantined mirror row left the org's live
    // managed set; pushing schedule intent onto it is meaningless/unsafe (the worker would not act on it), and its
    // live tags could still transiently match the re-gate — so the quarantine flag is the authoritative refusal.
    if (vm.quarantinedAt) {
      throw new BadRequestException('VM is quarantined (it left this organization\'s live managed set) — schedule change refused; un-quarantine it first');
    }

    const seamPower: PowerControlV1 = this.seams.forContext(ctx).power;
    const ref = accountRefFromAccountDoc(ctx, acct);
    const schedule: ScheduleTagInputV1 = {
      enabled: dto.enabled,
      openUk: dto.enabled ? dto.openUk ?? null : null, // a disabled schedule clears its window
      closeUk: dto.enabled ? dto.closeUk ?? null : null,
      days: dto.enabled ? dto.days : [],
    };

    // 3. audit the schedule-change ATTEMPT into the org's own log (WHO requested WHICH VM's schedule + the window).
    // This records the request and runs BEFORE the gated live write — so an attempt is auditable even when the live
    // ARM write is owner-deferred (GATE-D), matching the design's "route+validation+audit run" testability rule. The
    // re-gate (step 2) has already proven the VM is genuinely this org's, so the audit row is never about a foreign VM.
    await this.audit.append(ctx, {
      actorUserId: ctx.userId,
      action: 'schedule-change',
      detail: JSON.stringify(schedule),
      vmAzureId: vm.azureId,
    });

    // 4. write the schedule INTENT tags through the seam (PER-CONTEXT, IDOR-bound) with the SECRETLESS ref — the
    // credential is minted+attached INSIDE the adapter; the live SDK write is GATE-D (default-off flag) and a
    // SAFE MERGE (re-read + merge only the schedule keys, never dropping override/spotOrg/managedBy tags). With the
    // gate OFF this throws the gated error AFTER the audit row — ZERO live SDK write fires (the mocked-build invariant).
    await seamPower.setScheduleTag(ref, this.locatorFor(vm), schedule);

    // 5. return the scheduleView + tz (the Wave-2 MtVmSchedule shape) DERIVED through the SAME parser the worker
    // uses — so the response never claims an invalid schedule is "enabled" and "real matches mock".
    const tagPatch = {
      [TAG.scheduleEnabled]: String(schedule.enabled),
      [TAG.openUk]: schedule.openUk ?? '',
      [TAG.closeUk]: schedule.closeUk ?? '',
      [TAG.days]: schedule.days.join(','),
    };
    return scheduleResponse(tagPatch, tz); // the SAME builder the read uses, preview included
  }

  // ---- compute / lifecycle (manual ops; the reconcile worker still drives scheduled power) ----
  async redeploy(ctx: OrgContext, vmId: string): Promise<void> {
    const { acct, vm } = await this.resolveLive(ctx, vmId);
    await this.compute.redeploy(await this.credRef(ctx, acct), vm.resourceGroup, vm.name);
  }
  async reimage(ctx: OrgContext, vmId: string): Promise<void> {
    const { acct, vm } = await this.resolveLive(ctx, vmId);
    await this.compute.reimage(await this.credRef(ctx, acct), vm.resourceGroup, vm.name);
  }
  async resize(ctx: OrgContext, vmId: string, size: string): Promise<void> {
    const { acct, vm } = await this.resolveLive(ctx, vmId);
    assertSpendAllowed('Resizing the box');
    await surfacingRefusals(this.compute.resize(await this.credRef(ctx, acct), vm.resourceGroup, vm.name, size));
  }
  /**
   * Update the SPOT max-price bid ceiling (spot-only — never changes priority).
   *
   * The spot-only half of that sentence used to be true only because the LIVE re-gate refused every non-spot box.
   * Owner decision D10 = `ISLET` removed that refusal, so this operation now asserts its own precondition instead
   * of inheriting it from a distant gate: a bid ceiling is meaningless without bidding, and PATCHing one onto a
   * Regular VM would be a write the caller cannot have meant. One canonical validity rule, at the boundary that
   * makes the claim (§1.6 author rule 2) — not a copy of the gate's rule sitting beside it.
   */
  async setMaxPrice(ctx: OrgContext, vmId: string, maxPrice: number): Promise<void> {
    // Domain rule (shared with single-tenant, §3.6): reject 0 / sub-$0.001 caps that guarantee instant eviction.
    const invalid = maxPriceError(maxPrice);
    if (invalid) throw new BadRequestException(invalid);
    const { acct, vm } = await this.resolveLive(ctx, vmId);
    if (readPriority(vm.priority) === 'ondemand') {
      throw new BadRequestException('a max-price bid ceiling applies to spot servers only — this server is on-demand');
    }
    await this.compute.updateMaxPrice(await this.credRef(ctx, acct), vm.resourceGroup, vm.name, maxPrice);
  }
  async runCommand(ctx: OrgContext, vmId: string, script: string): Promise<{ output: string; exitCode: number | null }> {
    // §5.2/§5.6 abuse guard, BEFORE any resolve/audit/Azure work (a rejected call has ZERO side effect):
    //  1. per-(org,user) sliding-window rate limit → 429 (each org+user gets its own budget; cross-org can't starve).
    const rateKey = `${ctx.orgId}:${ctx.userId}`;
    const rate = this.throttle.checkRate(rateKey);
    if (!rate.allowed) {
      throw new HttpException(
        { error: 'too many run-commands — slow down', code: 'run_command_rate_limited', retryAfterSec: rate.retryAfterSec },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    // Consume the per-user budget NOW, BEFORE the mutex: a concurrent-VM 409 is a rejected attempt too, so counting it
    // here stops a spammer from hammering ONE busy VM with unlimited cheap 409s that would otherwise dodge the cap
    // (codex). A later resolve/audit/Azure failure still counts — no retry-loop dodge either.
    this.throttle.recordRate(rateKey);
    //  2. per-VM in-flight mutex → a second concurrent command on the SAME box is rejected (conflicting guest scripts
    //     + a doubled ~120s worker hold). Keyed by (org,vm) so it never collides across orgs. NOTE: on a LOCAL 120s
    //     timeout the finally releases this lock while the guest script may still be running — the full fix is the
    //     deferred async-job/LRO-tracker (see RunCommandThrottle's LIMITATION note); this bounds the common case.
    const vmKey = `${ctx.orgId}:${vmId}`;
    if (!this.throttle.acquire(vmKey)) {
      throw new ConflictException('a command is already running on this VM — wait for it to finish before starting another');
    }
    try {
      const { acct, vm } = await this.resolveLive(ctx, vmId);
      // CAPABILITY §6: run-command DISABLED by admin → 403 capability-disabled BEFORE the guest exec / audit (no Azure
      // side effect). The route is already org-admin-gated; this adds the per-account intent gate (design §6).
      if (capabilityEvidenceFromAccount(acct).capabilityIntent?.['run-command'] === false) {
        throw new ForbiddenException('capability-disabled: run-command is disabled for this account by an org-admin');
      }
      /**
       * The SECOND reason this can be refused, and deliberately a separate one with its own message.
       *
       * An express-connected subscription granted us a role we wrote ourselves, and that role contains no action
       * that runs code inside a machine (owner decision `RUNCOMMAND=HAYIR`, 2026-09-10 — see
       * `express-role-definition.ts`). So the call cannot succeed, and the honest place to say so is here rather
       * than at Azure: without this the operator gets an opaque `AuthorizationFailed` naming an action they never
       * heard of, and their reasonable next move is to go hunting for a broken grant.
       *
       * It reads as its own check because the two refusals send an operator to different places. The gate above
       * means an administrator switched something off and can switch it back on; this one means the permission was
       * never asked for, and the way to have it is to connect the subscription through the route that asks.
       */
      if (acct.connectRoute === 'express') {
        throw new ForbiddenException(
          'capability-unavailable: running commands inside a machine is not part of the permissions this subscription granted (express connection)',
        );
      }
      // Audit root-level guest execution (codex Phase-4): WHO ran a command on WHICH VM + the script LENGTH only —
      // never the script body (it may carry secrets) and never the output. Parity with the single-tenant audit.
      await this.audit.append(ctx, { actorUserId: ctx.userId, action: 'run-command', detail: `script ${script.length} chars`, vmAzureId: vm.azureId });
      const out = await this.compute.runCommand(await this.credRef(ctx, acct), vm.resourceGroup, vm.name, script);
      // Runtime demotion (design §6): a real successful run-command PROVES the write grant — upgrade declared→granted.
      await this.accounts.stampCapability(ctx, acct._id, 'provenAt', 'run-command', new Date(), {
        generation: acct.credentialGeneration ?? null, scopeRg: acct.scopeRg ?? null,
        scope: vm.azureId, actions: ['Microsoft.Compute/virtualMachines/runCommand/action'],
      });
      return out;
    } finally {
      this.throttle.release(vmKey); // always release, even if resolve/audit/exec throws — no permanent lock on error
    }
  }

  // ---- network (describe / nsg / public-ip / bastion) — Wave 3 port, same isolation pattern ----
  /** Live-gated resolution to the VM's PRIMARY NIC id (the keystone all network ops hang off, like single-tenant
   *  nicIdFor): resolveLive proves org ownership + live spotOrg/azureId, then the NIC id comes from the live VM. */
  private async nicIdFor(ctx: OrgContext, vmId: string): Promise<{ account: AccountRef; vm: VmDoc; nicId: string; nonce: string }> {
    const { acct, vm, nonce } = await this.resolveLive(ctx, vmId);
    const account = await this.credRef(ctx, acct); // HYBRID network keystone: decrypt AFTER the live ownership re-gate has passed
    const nicId = await this.compute.getPrimaryNicId(account, vm.resourceGroup, vm.name);
    if (!nicId) throw new NotFoundException('VM has no network interface');
    return { account, vm, nicId, nonce };
  }

  /** Describe the VM's network posture (NSG rules, public IP, reachable Bastions when private). */
  async getNetwork(ctx: OrgContext, vmId: string): Promise<VmNetwork> {
    const { account, nicId } = await this.nicIdFor(ctx, vmId);
    const { network, refs } = await this.network.describe(account, nicId);
    if (!network.publicIp) {
      try {
        // `.searched` (subscription vs the bound resource group) has no field on VmNetwork yet — the contract change
        // that lets the screen say "none in <rg>; other groups are not visible" is GRANT-1 W5 work.
        const discovery = await this.network.bastionHostsForVnet(account, refs.vnetId ?? '');
        network.bastionHostsAvailable = discovery.names;
        network.bastionSearch = discovery.searched;
      } catch {
        network.bastionHostsAvailable = undefined; // not checked → say nothing rather than imply none
      }
    }
    return network;
  }

  /** Restrict an inbound NSG rule's source CIDR. ISOLATION GATE (codex): only a NIC-scoped, managedBy NSG may be
   *  edited — a shared/subnet/untagged NSG could change OTHER VMs' exposure, so it is refused. */
  async restrictNsgSource(ctx: OrgContext, vmId: string, ruleName: string, source: string): Promise<VmNetwork> {
    const cidr = validateCidr(source);
    if (!cidr.ok) throw new BadRequestException(`invalid source CIDR — ${cidr.reason}`);
    const { account, nicId, nonce } = await this.nicIdFor(ctx, vmId);
    const { network, refs } = await this.network.describe(account, nicId);
    if (!refs.nsgName || !refs.nsgRg) throw new BadRequestException('VM has no NSG to restrict');
    // ISOLATION: NIC-scoped + managedBy + THIS org's nonce (codex: managedBy is control-plane-wide, not org-wide —
    // a managed NSG from another org sharing the subscription must NOT be editable).
    if (refs.nsgScope !== 'nic' || !refs.nsgManaged || refs.nsgOrgNonce !== nonce) {
      throw new BadRequestException('refusing to modify a shared/unmanaged/other-org NSG — only a NIC-scoped NSG claimed by this organization can be edited');
    }
    if (!network.nsgInbound.find((r) => r.name === ruleName)) throw new NotFoundException('NSG rule not found');
    await this.network.restrictNsgRule(account, refs.nsgRg, refs.nsgName, ruleName, source);
    return (await this.network.describe(account, nicId)).network;
  }

  /** Add a Standard static public IP (it bills). Idempotent: already-public → no-op. Stamps the org nonce + refuses
   *  to adopt a foreign same-name IP (codex). */
  async attachPublicIp(ctx: OrgContext, vmId: string): Promise<VmNetwork> {
    const { account, vm, nicId, nonce } = await this.nicIdFor(ctx, vmId);
    const { network, refs } = await this.network.describe(account, nicId);
    if (network.publicIp) return network; // already internet-reachable — idempotent
    assertSpendAllowed('Adding a public IP');
    await surfacingRefusals(this.network.attachPublicIp(account, refs.nicRg, refs.nicName, vm.region, `${vm.name}-pip`, nonce));
    return (await this.network.describe(account, nicId)).network;
  }

  /** Remove the public IP → private-only (Bastion/VPN). Idempotent: already-private → no-op. */
  async detachPublicIp(ctx: OrgContext, vmId: string): Promise<VmNetwork> {
    const { account, nicId } = await this.nicIdFor(ctx, vmId);
    const { network, refs } = await this.network.describe(account, nicId);
    if (!network.publicIp) return network; // already private — idempotent
    await this.network.detachPublicIp(account, refs.nicRg, refs.nicName);
    return (await this.network.describe(account, nicId)).network;
  }

  /** Provision an Azure Bastion on the VM's VNet (JIT private access — billable ~$140/mo, GATE-D live). One per VNet.
   *  ISOLATION (codex): the VNet must itself be CLAIMED by THIS org (vnetOrgNonce === nonce) — VM ownership does not
   *  imply VNet ownership, and a Bastion mutates shared VNet/subnet state, so auto-provisioning on a shared/unclaimed
   *  VNet is refused (fails closed when the VNet's claim can't be read). */
  async provisionBastion(ctx: OrgContext, vmId: string): Promise<{ bastionId: string; name: string }> {
    const { account, vm, nicId, nonce } = await this.nicIdFor(ctx, vmId);
    const { refs } = await this.network.describe(account, nicId);
    const vnetId = refs.vnetId;
    if (!vnetId) throw new BadRequestException('could not resolve the VM VNet to place a Bastion host');
    // GRANT-1: first, because no switch or claim can change it — the host is written in the VNet's own group.
    refuseOutsideBoundGroup(account, vnetId, 'Azure Bastion');
    if (refs.vnetOrgNonce !== nonce) {
      throw new BadRequestException('refusing to provision a Bastion on a VNet not claimed by this organization (shared/unmanaged VNet) — provision it out-of-band');
    }
    // For an express account bound to one resource group this search covers that group only (GRANT-1): a Bastion in
    // another group that already serves this VNet is invisible to it. The create then reuses the VNet's existing
    // AzureBastionSubnet, where Azure is expected (not verified live) to refuse a second host; that refusal surfaces
    // typed below and the public IP made on the way is compensated.
    const { names: existing } = await this.network.bastionHostsForVnet(account, vnetId);
    if (existing.length > 0) {
      // U3 (2026-07-26): the NAMES came from a SUBSCRIPTION-WIDE listing matched to this VNet, and
      // `AllExceptionsFilter` echoes an HttpException's response verbatim. On a shared subscription a Bastion on
      // this VNet may have been created by someone else, so joining those names into a client-visible message
      // discloses resource names for no benefit — the caller only needs to know that one exists. Detail → operator
      // log; message → generic.
      this.log.warn(`bastion provision conflict on ${vnetId}: existing ${existing.join(', ')}`);
      throw new ConflictException('a Bastion host already serves this VNet');
    }
    const bastionName = `${vm.name}-bastion`;
    if (bastionName.length > 64) throw new BadRequestException(`derived Bastion name "${bastionName}" exceeds 64 chars — rename the VM`);
    const subnetPrefix = process.env.PROVISION_BASTION_SUBNET_PREFIX ?? '10.0.255.0/26';
    assertSpendAllowed('Provisioning Bastion');
    const bastionId = await surfacingRefusals(this.network.provisionBastionHost(account, { vnetId, bastionName, subnetPrefix, region: vm.region }, nonce));
    return { bastionId, name: bastionName };
  }

  // ==== Cut-over Phase A twins (/vms → mt/vms): locks read + clone/release/project/delete/quota-increase ====

  /** Read the effective Azure management lock on the VM (twin of legacy `GET /vms/:id/locks`). Read-only; the live
   *  ownership re-gate runs first (parity with the disk/snapshot reads — a read pays the same isolation re-check). */
  async getLocks(ctx: OrgContext, vmId: string): Promise<VmLock> {
    const { acct, vm } = await this.resolveLive(ctx, vmId);
    return this.locks.getEffectiveLock(await this.credRef(ctx, acct), vm.azureId);
  }

  /** Validate a candidate VM name (shared with createServer / the worker): 2–64 chars + the managed name prefix. */
  private validateNewVmName(name: string): string {
    const n = (name ?? '').trim();
    if (!/^[a-z0-9][a-z0-9-]{0,62}[a-z0-9]$/i.test(n)) throw new BadRequestException('VM name must be 2–64 chars (letters/digits/-)');
    const prefix = MANAGED_NAME_PREFIX();
    if (prefix && !n.startsWith(prefix)) throw new BadRequestException(`name must start with the managed prefix "${prefix}"`);
    return n;
  }

  /**
   * MOCK clone provisioner — the snapshot(OS) → disk-from-snapshot → NIC → VM-from-disk cascade the LIVE clone runs
   * (real @azure/arm-compute = real money + irreversible). Owner-gated (GATE-D): swapped in behind this method at
   * deploy time. The VM-from-disk SDK step does NOT exist yet: the old `AzureComputeService.createVmFromDisk` was
   * removed on 2026-10-23 because it hard-coded Spot (a clone keeps its source's kind, decision D10) and upserted over
   * any VM of the same name. The live clone must bring its own create with the kind, an existence preflight and
   * compensation, under the money gate (live-vm-create-gate.spec.ts refuses an unwired billable create).
   */
  protected async provisionClone(ctx: OrgContext, source: VmDoc, newName: string, newId: string): Promise<string> {
    this.log.log(`[mock] cloning ${source.name} → ${newName} for org ${ctx.orgId} — LIVE clone is GATE-D`);
    return `/subscriptions/mock/resourceGroups/spot-rg/providers/Microsoft.Compute/virtualMachines/${newName}-${newId}`;
  }

  /**
   * Clone a managed VM into a NEW VM OF THE SAME KIND from a snapshot of its OS disk (twin of legacy
   * `POST /vms/:id/clone`). It used to say "a NEW spot VM" and hard-code `priority: 'spot'` on the pending row,
   * which was unreachable while the live re-gate refused every on-demand box — and became a live defect the moment
   * owner decision D10 (`ISLET`, 2026-09-09) made those boxes operable: cloning one would have recorded a box that
   * is not the box that exists, which the new live-vs-mirror consistency check then refuses forever.
   * org-admin only (billable/irreversible → GATE-D live; the provisioning is MOCKED). CODEX FIX (HIGH): a clone is
   * a NEW server, so it follows createServer's reserve→provision→compensate→confirm SAGA — reserve a cap slot FIRST
   * (402 before any provision), MOCK-provision, and compensate (remove the pending row) on provision failure.
   */
  async cloneVm(ctx: OrgContext, sourceVmId: string, newName: string): Promise<SafeVm> {
    const name = this.validateNewVmName(newName);
    // resolveLive proves the SOURCE is genuinely this org's live-managed spot VM BEFORE we reserve/provision.
    const { vm: source } = await this.resolveLive(ctx, sourceVmId);

    // The clone inherits its source's KIND. `?? 'spot'` is reachable only for a row written before the priority
    // field existed: an unreadable-but-present value would already have been refused by `resolveLive` above, so
    // this default cannot launder garbage into a confident answer.
    const clonePriority: 'spot' | 'on-demand' = (readPriority(source.priority) ?? 'spot') === 'spot' ? 'spot' : 'on-demand';

    const id = 'v' + randomBytes(12).toString('hex');
    const pending: Omit<VmDoc, 'orgId'> = {
      _id: id, accountId: source.accountId, azureId: `pending:${id}`, name, resourceGroup: source.resourceGroup,
      region: source.region, size: source.size, priority: clonePriority,
      // A bid ceiling is meaningless without bidding, so on-demand carries none — the same rule and the same
      // shape as the create path (`mt-vms.service.ts`), not a second opinion about it.
      maxPrice: clonePriority === 'on-demand' ? null : (source.maxPrice ?? -1),
      evictionPolicy: 'Deallocate', powerState: 'creating', desiredState: 'running', project: source.project,
      tagsJson: source.project ? { [TAG.project]: source.project } : null, lastSeenAt: new Date(), lastActionAt: new Date(),
    };

    // 1) atomically reserve a slot under the plan cap (the pending doc counts; 402/403 if over/read-only) — FIRST.
    await this.entitlement.reserveServerSlot(ctx.orgId, pending as never, 'clone');

    // 2) provision Azure (MOCKED — live is GATE-D). On failure, compensate the reservation (remove the pending row).
    let azureId: string;
    try {
      azureId = await this.provisionClone(ctx, source, name, id);
    } catch (err) {
      await this.vms.remove(ctx, id);
      if (err instanceof BadRequestException) await this.entitlement.finishServerAdmission(ctx.orgId, id, 'definitely-not-created', 'clone');
      throw err;
    }

    // 3) confirm: stamp the real azure id, mark provisioned; audit the clone into the org's own log.
    await this.vms.markProvisioned(ctx, id, azureId);
    await this.entitlement.finishServerAdmission(ctx.orgId, id, 'managed', 'clone');
    await this.audit.append(ctx, { actorUserId: ctx.userId, action: 'clone', detail: `cloned from ${source.name} (snapshot)`, vmAzureId: azureId });
    const created = await this.vms.get(ctx, id);
    if (!created) throw new NotFoundException('cloned vm vanished after create'); // defensive
    return toSafe(created);
  }

  /**
   * Release a VM from management (twin of legacy `POST /vms/:id/release`): drop the `managedBy` tag → the worker
   * stops touching it (left running as-is), then drop the org mirror row (it is no longer ours). org-admin only.
   *
   * It is the `release` OPERATION of design §13.6.3, run on the VM's registry document:
   *   accepted → requested-recorded → tag-issued → verified → mirror-removed → done, or `failed` before the tag write.
   * · The proof of a FRESH release is the mirror row plus today's live re-gate (`resolveLive`), checked in phase `accepted`.
   * · The write goes through the ledger (a real token, not the legacy one); `released` is written ONCE, in the terminal
   *   step, only after the tag removal was verified and the mirror row removed — never before the write (§13.6.3 wording).
   * · A retry resumes the operation BY OPERATION ID or BY MIRROR ID, also after the mirror row is gone (the registry
   *   indexes), and a retry that names a finished operation gets its receipt.
   * · The already-released proof (the tag removal landed and the attempt died) is the live VM's ARM id AND instance id
   *   equal to the ones recorded at acceptance, no `managedBy` in any spelling, every `spotOrg` value ours — the old
   *   release-retry rule, now with the instance id.
   * · Other outcomes, each terminal with its own audit wording: the VM is gone (nothing left to untag), the VM was
   *   replaced (a different instance at that address — the new one is NOT touched), and an unavailable account (the
   *   operation stays unfinished; only abandon or the platform override can finish it).
   */
  async release(ctx: OrgContext, vmId: string, opts: { operationId?: string } = {}): Promise<ReleaseResponseV1> {
    const ops = this.ownership;
    if (!ops) throw new Error('release: the ownership operations service is not wired');
    if (opts.operationId !== undefined) {
      const receipt = await ops.namedMirrorReceipt(ctx, vmId, opts.operationId, 'release');
      if (receipt) return { operationId: receipt.opId, outcome: receipt.outcome };
    }
    const actor = `user:${ctx.userId}`;
    // 1. WHICH registry document: the mirror row names it; once the row is gone, the registry's own indexes do (§13.6.3)
    const row = await this.vms.get(ctx, vmId); // the org's own collection: another org's id resolves to nothing
    let held: ClaimView | null = null;
    if (!row) {
      held = (await ops.repo.findByMirror(ctx.orgId, vmId)) ?? (opts.operationId ? await ops.repo.findByOperationId(ctx.orgId, opts.operationId) : null);
      if (!held) throw new NotFoundException('vm not found');
      const finished = held.receipts.filter((r) => r.mirrorId === vmId && r.request === 'release' && (opts.operationId === undefined || r.opId === opts.operationId)).at(-1);
      const running = held.state === 'op' && held.op?.request === 'release' && held.op.target.mirrorId === vmId;
      if (!running) {
        if (finished) return { operationId: finished.opId, outcome: finished.outcome };
        throw new NotFoundException('vm not found');
      }
    }
    const azureRef = row ? azureRefFromId(row.azureId) : held!.azure;
    const accountId = row ? row.accountId : held!.accountId;
    if (!azureRef || !accountId) throw new NotFoundException('vm not found');
    const acct = await this.accounts.get(ctx, accountId);
    if (!acct) {
      // a release that already started cannot finish without its account: it stays unfinished (§13.6.3), and only abandon
      // or the platform override ends it. A release that never started is refused exactly as before.
      const unfinished = held ?? await ops.repo.get(azureRef.resourceId);
      if (unfinished?.orgId === ctx.orgId && unfinished.state === 'op' && unfinished.op?.request === 'release') {
        throw ops.conflict('ownership-account-unavailable', `the cloud account of this VM is no longer available, so the release (operation ${unfinished.op.id}) cannot finish — ask an org-admin to abandon it`, unfinished.op);
      }
      throw new NotFoundException('the VM\'s account no longer exists in this org');
    }
    const account = await this.credRef(ctx, acct);
    const rg = azureRef.resourceGroup;
    const name = azureRef.name;
    const outcome = await ops.begin({
      ctx, accountId, azure: { ...azureRef, ...(row?.vmId ? { instanceId: row.vmId } : {}) }, vmAzureId: row?.azureId ?? azureRef.resourceId, request: 'release', actor,
      target: { mirrorId: vmId }, operationId: opts.operationId,
      observe: () => observeVm(this.compute, account, rg, name, acct.spOrgNonce), account,
    });
    if (outcome.kind === 'receipt') return { operationId: outcome.receipt.opId, outcome: outcome.receipt.outcome };
    const h = outcome.handle;
    const policy: FailurePolicy = {
      failablePhases: ['accepted', 'requested-recorded'], // §13.6.3: `failed` before `tag-issued`
      failureFact: (reason) => ({
        actorUserId: actor, action: 'release-refused', vmAzureId: row?.azureId ?? azureRef.resourceId,
        detail: `release of ${name} was refused — nothing was changed in Azure (${reason})`, providerEventId: `op:${h.opId}:failed`,
      }),
    };
    try {
      return await this.driveRelease(h, { ctx, vmId, row, acct, account, rg, name, nonce: acct.spOrgNonce, actor, azureId: row?.azureId ?? azureRef.resourceId });
    } catch (err) {
      // an account Azure no longer accepts: after the request was recorded the operation STAYS unfinished (§13.6.3)
      if (h.phase !== 'accepted' && this.accountUnavailable(err)) {
        await ops.endAttempt(h);
        throw ops.conflict('ownership-account-unavailable', `the cloud account of this VM is not accepted by Azure, so the release (operation ${h.opId}) is unfinished — retry when it works again, or ask an org-admin to abandon it`, h.op);
      }
      return await ops.settleFailure(h, err, policy);
    } finally {
      ops.release(h);
    }
  }

  /** 401 / 403 from a read or an answered write: the account (not the VM) is the problem. */
  private accountUnavailable(err: unknown): boolean {
    if (err instanceof OwnershipWriteAnswerError) return err.answer.state === 'rejected' && (err.answer.status === 401 || err.answer.status === 403);
    const code = classifyAzureError(err);
    return code === 'auth_failed' || code === 'forbidden';
  }

  private async driveRelease(h: OperationHandle, r: {
    ctx: OrgContext; vmId: string; row: VmDoc | null; acct: AccountDoc; account: AccountRef; rg: string; name: string; nonce: string; actor: string; azureId: string;
  }): Promise<ReleaseResponseV1> {
    const ops = this.ownership!;
    const fact = (event: string, detail: string) => ops.auditWrite(h, { actorUserId: r.actor, action: 'release', detail, vmAzureId: r.azureId, providerEventId: `op:${h.opId}:${event}` });
    for (;;) {
      switch (h.phase) {
        case 'accepted': {
          // FRESH-RELEASE PROOF: the mirror row exists and the live re-gate passes (a quarantined box is refused, as before)
          if (!r.row) throw new NotFoundException('vm not found');
          await this.resolveLive(r.ctx, r.vmId);
          const live = await this.compute.getVmIdentityTags(r.account, r.rg, r.name);
          await ops.advance(h, 'requested-recorded', {
            set: live?.instanceId ? { 'azure.instanceId': live.instanceId } : {},
            write: fact('requested', `release of ${r.name} requested`),
          });
          break;
        }
        case 'requested-recorded': await this.releaseTagStep(h, r); break;
        case 'tag-issued': await ops.advance(h, 'verified'); break;
        case 'verified': {
          const found = h.op.outcome ?? 'released';
          const words: Record<string, string> = {
            released: `released ${r.name} — managedBy tag removed and verified, left as-is`,
            'already-released': `release completed for ${r.name} — the tag was already removed by a prior attempt`,
            'vm-gone': `released ${r.name} locally — the VM no longer exists in Azure, so there was nothing to untag`,
            'vm-replaced': `released ${r.name} locally — a different machine now lives at this address; it was not touched`,
          };
          await ops.advance(h, 'mirror-removed', {
            write: async (session) => {
              await this.vms.removeInSession(r.ctx, r.vmId, session);
              await fact('recorded', words[found] ?? words.released)(session);
            },
          });
          break;
        }
        case 'mirror-removed': {
          const found = h.op.outcome ?? 'released';
          // UI-F-012: the mirror row's step has committed, so the box has left management and its wake addresses go with it,
          // with the ctx this operation audits with. Before the terminal step, so a Resume after a crash here still releases
          // them (idempotent). Every outcome: the org no longer has a box at this id (the port skips if one is back). Never throws.
          await releaseDeletedBoxAddresses(this.boxAddress, r.ctx, r.azureId, `release ${r.vmId} (operation ${h.opId})`, this.log);
          await ops.terminal(h, 'released', found);
          return { operationId: h.opId, outcome: found };
        }
        default:
          throw new Error(`release: operation ${h.opId} is at phase '${h.phase}', which a release does not run`);
      }
    }
  }

  /** `requested-recorded → tag-issued`: read the VM, then remove `managedBy` through the ledger — or find it already removed. */
  private async releaseTagStep(h: OperationHandle, r: { ctx: OrgContext; row: VmDoc | null; account: AccountRef; rg: string; name: string; nonce: string; azureId: string }): Promise<void> {
    const ops = this.ownership!;
    const op = await ops.refresh(h);
    const live = await this.compute.getVmIdentityTags(r.account, r.rg, r.name);
    const recordedInstance = (await ops.repo.get(h.id))?.azure.instanceId;
    const setOutcome = async (found: string, phase: 'tag-issued') => ops.advance(h, phase, { set: { 'op.outcome': found }, patch: { outcome: found } });
    if (!live) return void (await setOutcome('vm-gone', 'tag-issued')); // 404: nothing left to untag
    const replaced = live.azureId.toLowerCase() !== r.azureId.toLowerCase()
      || (!!recordedInstance && !!live.instanceId && recordedInstance.toLowerCase() !== live.instanceId.toLowerCase());
    if (replaced) return void (await setOutcome('vm-replaced', 'tag-issued')); // the new machine is NOT touched
    const deletes = op.writes.filter((w) => w.kind === 'vm-tags-delete');
    const ourRemovalLanded = deletes.some((w) => w.state === 'landed' || w.state === 'verified' || (w.state === 'resolved-settled' && (w.evidence as { observed?: string } | undefined)?.observed !== 'ours'));
    const managedBy = tagValues(live.tags, TAG.managedBy).filter((v) => !isBlankTagValue(v));
    if (managedBy.length > 0) {
      // still managed: the removal has not landed (or was undone) — only OUR claim may be removed
      const gate = vmBelongsToOrgAccount({ name: r.name, tags: live.tags }, r.nonce);
      if (!gate.ok) throw new NotFoundException(`VM is not a managed server of this organization (${gate.reason})`);
      await ops.withThrottleRetry(() => this.compute.removeTags(r.account, r.rg, r.name, [TAG.managedBy], h.token)); // GATE-D inside
      await setOutcome('released', 'tag-issued');
      return;
    }
    // ALREADY-RELEASED PROOF: same ARM id and instance id (checked above), no managedBy in any spelling, every spotOrg value ours
    const spotOrg = tagValues(live.tags, TAG.spotOrg);
    const ours = spotOrg.length > 0 && spotOrg.every((v) => v === r.nonce);
    if (!ours && !ourRemovalLanded) throw new NotFoundException('VM is not a managed server of this organization (not-managed)');
    for (const w of deletes.filter((x) => x.state === 'landed')) await ticketFromEntry(ops.repo, h.session, w, ops.clocks).recordVerified({ rule: 'removed', removedTagNames: [TAG.managedBy] });
    await setOutcome(ourRemovalLanded || deletes.length ? 'released' : 'already-released', 'tag-issued');
  }

  /**
   * Re-assign the VM's `project` cost-allocation tag (twin of legacy `POST /vms/:id/project`). org-admin OR operator
   * (a tag tweak, not intent/power — DIVERGENCE from legacy admin-only, per the task's explicit RBAC; documented). An
   * empty value CLEARS it. NOT an intent tag (override/schedule), so the read-only-on-intent worker is untouched.
   * CODEX FIX (MED): idempotent no-op if unchanged; audit FIRST, then the GATE-D tag write, then sync the mirror.
   */
  async setProject(ctx: OrgContext, vmId: string, project: string): Promise<SafeVm> {
    const trimmed = (project ?? '').trim();
    if (trimmed && !/^[A-Za-z0-9_.-]{1,64}$/.test(trimmed)) {
      throw new BadRequestException('project must be 1–64 chars (letters, digits, . _ -) or empty to clear');
    }
    const { acct, vm } = await this.resolveLive(ctx, vmId);
    if ((vm.project ?? '') === trimmed) return toSafe(vm); // idempotent no-op (no mutation, no audit)
    await this.audit.append(ctx, { actorUserId: ctx.userId, action: 'set-project', detail: `project ${vm.project ?? '(none)'} → ${trimmed || '(cleared)'}`, vmAzureId: vm.azureId });
    const account = await this.credRef(ctx, acct);
    if (trimmed) await this.compute.mergeTags(account, vm.resourceGroup, vm.name, { [TAG.project]: trimmed }); // GATE-D
    else await this.compute.removeTags(account, vm.resourceGroup, vm.name, [TAG.project]); // GATE-D
    // sync the mirror ONLY after the live tag write succeeds (a gated throw leaves the mirror at its old project):
    const tagsJson = { ...((vm.tagsJson && typeof vm.tagsJson === 'object' ? vm.tagsJson : {}) as Record<string, unknown>) };
    if (trimmed) tagsJson[TAG.project] = trimmed;
    else delete tagsJson[TAG.project];
    await this.vms.applyManualIntent(ctx, vm._id, { tagsJson });
    await this.vms.setProjectScalar(ctx, vm._id, trimmed || null);
    const updated = await this.vms.get(ctx, vm._id);
    return toSafe(updated ?? vm);
  }

  /**
   * Delete a box (LIFE-1 Part 2, design/BOX-LIFECYCLE-PLAN.md; owner-approved 2026-10-07). org-admin only.
   *
   * MOCK box: no Azure resource exists, so only the record goes (204, unchanged). REAL box: one journaled operation
   * (BoxOperationsService + BoxDeleteExecutor) that deletes only what the app created, the VM first, and returns the
   * operation (200). A Delete on a box that still has an unresolved operation resumes that one instead of starting a
   * second. Guards, in this order: the box registration (no other action may run), a FRESH read of the row (the
   * fence), the live ownership re-gate, the Azure lock preflight, then the creation-provenance and data-disk checks
   * inside `acceptAndRun`. A refusal at any of them changes nothing.
   */
  async deleteVm(ctx: OrgContext, vmId: string, input: {
    dataDisks?: DataDiskChoiceV1;
    /** REQ-BOX-TEMPLATE: the template saved from this box — the delete is refused unless it names THIS machine. */
    templateReceipt?: { templateId: string };
    /** REQ-BOX-TEMPLATE F1-01: the exact data disks the dialog showed; the choice applies only to them. */
    dataDiskIds?: Array<{ id: string; instanceId: string }>;
  }): Promise<BoxOperationV1 | null> {
    const { acct, vm, nonce } = await this.resolve(ctx, vmId); // org-scoped lookup (isolation) — NOT the live re-gate yet

    // A box mid-provision (`pending:`): refuse cleanly (409) — deleting its mirror while ARM creation is in flight
    // could ORPHAN a real live VM and free its cap slot (codex 2026-07-25 MEDIUM). The stale-pending reaper owns it.
    if (vm.azureId.startsWith('pending:')) {
      throw new ConflictException('box is still being provisioned — wait for it to finish (it is auto-reaped if it stalls) before deleting');
    }
    // MOCK-provisioned box: there is NO real Azure resource, so delete performs NO Azure op. Short-circuit BEFORE the
    // live re-gate (which 500's on the 'mock' subscription) and before every other live read — just audit + drop the
    // mirror. Org isolation was already enforced by `resolve`. The skip is DELETE-ONLY and mock-ONLY.
    if (vm.azureId.startsWith('/subscriptions/mock/')) {
      // REQ-BOX-TEMPLATE (design §3.2 "Receipt", mock branch): a receipt must name THIS box (id + ARM id), else 409 and the box is
      // NOT removed; an id-less receipt-less delete is exactly today's. The audit row, the removal, the append of the audit id to
      // the template's `deleteOperationIds` and the tombstone of a journaled create commit in ONE transaction.
      if (input.templateReceipt) {
        if (!this.boxTemplates) throw new ServiceUnavailableException('templates are not available on this server');
        await this.boxTemplates.checkReceipt(ctx, input.templateReceipt, { boxId: vm._id, azureId: vm.azureId, vmId: null, kind: 'mock' });
      }
      if (input.templateReceipt || (vm.createRequestId && this.attempts)) {
        await this.audit.prepare(ctx);
        await this.mongo.withTransaction(async (session) => {
          const row = await this.audit.append(ctx, { actorUserId: ctx.userId, action: 'delete', detail: 'requested: delete (mock box — mirror only, no live Azure)', vmAzureId: vm.azureId }, session);
          if (input.templateReceipt) {
            // re-checked INSIDE the transaction: the template read above is advice, this is the decision
            await this.boxTemplates!.checkReceipt(ctx, input.templateReceipt, { boxId: vm._id, azureId: vm.azureId, vmId: null, kind: 'mock' }, session);
            await this.boxTemplates!.appendDeleteOperationId(ctx, input.templateReceipt.templateId, row._id, session);
          }
          await this.vms.removeInSession(ctx, vm._id, session);
          await this.attempts?.tombstoneDeleted(ctx, vm, session);
        });
        // UI-F-011: only after the transaction committed — the record is gone, so its wake addresses go too (never throws)
        await releaseDeletedBoxAddresses(this.boxAddress, ctx, vm.azureId, `delete ${vm._id}`, this.log);
        return null;
      }
      await this.audit.append(ctx, { actorUserId: ctx.userId, action: 'delete', detail: 'requested: delete (mock box — mirror only, no live Azure)', vmAzureId: vm.azureId });
      await this.vms.remove(ctx, vm._id);
      await releaseDeletedBoxAddresses(this.boxAddress, ctx, vm.azureId, `delete ${vm._id}`, this.log); // UI-F-011, as above
      return null;
    }

    const open = await this.boxOps.findOpenForBox(ctx, vm._id);
    if (open) return this.boxOps.resume(ctx, open._id);

    return this.boxOps.withDelete(vm._id, async () => {
      // register → FRESH checks: the row as it is now, after no other action can start on this box
      const fresh = await this.vms.get(ctx, vm._id);
      if (!fresh) throw new NotFoundException('vm not found');
      if (fresh.deleting) throw new ConflictException('this box is already being deleted — see Operations in progress and finished');
      await this.assertLiveOwnership(ctx, acct, fresh, nonce);
      const account = await this.credRef(ctx, acct);
      // a ReadOnly OR CanNotDelete lock blocks a destructive delete (before any record or mutation)
      const lock = await this.locks.getEffectiveLock(account, fresh.azureId);
      if (lock.level === 'read-only' || lock.level === 'cannot-delete') {
        throw new ConflictException(
          `VM is protected by a ${lock.level === 'read-only' ? 'ReadOnly' : 'CanNotDelete'} Azure lock (${lock.names.join(', ') || 'inherited'}) — remove the lock before deleting`,
        );
      }
      return this.boxOps.acceptAndRun(ctx, {
        acct, account, vm: fresh, nonce, dataDisks: input.dataDisks ?? null,
        templateReceipt: input.templateReceipt ?? null, dataDiskIds: input.dataDiskIds ?? null,
      });
    });
  }

  /**
   * Request a SPOT vCPU QUOTA increase for this VM's region (twin of legacy `POST /vms/:id/quota-increase`;
   * DOMAIN §4 — quota ≠ capacity). org-admin only. Resolves the regional spot/low-priority vCPU family, validates
   * the new limit exceeds the current, throttles one live request per VM per cooldown (via the ORG audit log — a
   * same `vmAzureId` in another org never throttles this one), then submits (external mutation → degrades w/ status).
   */
  async requestQuotaIncrease(ctx: OrgContext, vmId: string, newLimit: number): Promise<QuotaIncreaseResult> {
    const { acct, vm, nonce } = await this.resolve(ctx, vmId); // Mongo only — no Azure call yet
    /**
     * GRANT-1 AC3b (2026-10-08): the express connection does not include asking Azure for more quota. That request is
     * a WRITE at subscription scope, and the express subscription role stays read-only (owner decision SCOPE=RG+SUB),
     * so the quota write is deliberately left out of the manifest (EXPRESS_EXCLUDED_BUNDLES['quota-request']).
     *
     * Refused HERE, before the live ownership re-gate, the usage read and the audit row — so an express account makes
     * no Azure call at all, instead of failing late with an opaque AuthorizationFailed. The same distinct 403 prefix
     * as run-command (`capability-unavailable`): the operator's next step is the Azure portal, not a broken grant.
     */
    if (acct.connectRoute === 'express') {
      throw new ForbiddenException(
        `capability-unavailable: asking Azure for more quota is not part of the permissions this subscription granted (express connection). ${EXPRESS_EXCLUDED_BUNDLES['quota-request']}`,
      );
    }
    await this.assertLiveOwnership(ctx, acct, vm, nonce);
    // Same reasoning as setMaxPrice: this resolves the regional SPOT/low-priority vCPU family, so asking it for an
    // on-demand server would request the wrong quota. Until D10 that was prevented by the live gate; now it is
    // stated where the claim is.
    if (readPriority(vm.priority) === 'ondemand') {
      throw new BadRequestException('spot vCPU quota applies to spot servers only — this server is on-demand');
    }
    const account = await this.credRef(ctx, acct);
    let spot: { family: string; key: string; used: number; limit: number } | undefined;
    try {
      const usages = await this.compute.getVcpuUsage(account, vm.region);
      spot = usages.find((u) => /spot|low.?priority/i.test(`${u.key} ${u.family}`));
    } catch {
      spot = undefined; // usage read unavailable → honest, not a guess
    }
    const base = { region: vm.region, requestedLimit: newLimit };
    // defense-in-depth: re-assert the DTO bounds at the mutation boundary (an internal caller can't push a bad value)
    if (!Number.isInteger(newLimit) || newLimit < 1 || newLimit > 10000) {
      return { ...base, status: 'invalid', family: spot?.family ?? null, currentLimit: spot?.limit ?? null, message: 'The new limit must be a whole number between 1 and 10000.' };
    }
    if (!spot) {
      return { ...base, status: 'no_quota_family', family: null, currentLimit: null, message: 'Could not resolve the regional spot vCPU quota family — request it in the Azure portal.' };
    }
    if (newLimit <= spot.limit) {
      return { ...base, status: 'invalid', family: spot.family, currentLimit: spot.limit, message: `The new limit must exceed the current limit (${spot.limit}).` };
    }
    // throttle: one live quota request per VM per cooldown, gated on the last quota-increase audit row IN THIS ORG.
    const recent = await this.audit.lastByActionForVm(ctx, vm.azureId, 'quota-increase', new Date(Date.now() - QUOTA_REQUEST_COOLDOWN_MS));
    if (recent) {
      return { ...base, status: 'throttled', family: spot.family, currentLimit: spot.limit, message: 'A spot vCPU quota increase was already requested for this VM recently — wait before requesting again (Azure reviews it out-of-band).' };
    }
    // audit the INTENT before the external submit (recorded even if the submit then fails)
    await this.audit.append(ctx, { actorUserId: ctx.userId, action: 'quota-increase', detail: `request spot vCPU quota ${spot.limit} → ${newLimit} (${spot.family} @ ${vm.region})`, vmAzureId: vm.azureId });
    const result = await this.quota.requestSpotVcpuIncrease(account, vm.region, spot.key, newLimit);
    const message =
      result.status === 'submitted'
        ? `Quota increase requested (${spot.limit} → ${newLimit}); Azure reviews it out-of-band.`
        : result.status === 'forbidden'
          ? 'Quota requests need the Quota Request Operator role on the subscription.'
          : 'The Quota API is unavailable here — submit the request in the Azure portal (verify on your Azure).';
    return { ...base, status: result.status, family: spot.family, currentLimit: spot.limit, message };
  }
}
