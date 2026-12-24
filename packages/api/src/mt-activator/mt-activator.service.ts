import { BoxActivityRegistry } from '../org/mt-vms/box-activity-registry';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { MongoVmsRepo, type VmDoc } from '../org/repos/vms.repo';
import { MongoAccountsRepo, type AccountDoc } from '../org/repos/accounts.repo';
import { MongoAuditRepo } from '../org/repos/audit.repo';
import { TAG } from '../azure/vm-tags';
import { effectiveOverride } from '../reconcile-shared/desired-state';
import { boundedOverrideUntil } from '../reconcile-shared/schedule-time';
import { deploymentScheduleTz, resolveScheduleTz } from '../reconcile-shared/schedule-tz';
import { parseHolidays } from '../reconcile-shared/now';
import { decidePriorityMatch, PRIORITY_REFUSAL_MESSAGE } from '../org/vm-priority';
import { vmBelongsToOrgAccount } from '../azure/spot-org-gate';
import { MongoSettingsRepo } from '../org/mt-settings/mt-settings.module';
import { safeAzureMessage } from '../azure/azure-error';
import { accountRefFromAccountDoc } from '../providers/account-ref';
import type { AccountRefV1, PowerControlV1, ProviderSeamFactory, VmLocatorV1 } from '../providers/provider-seam';
import type { OrgContext } from '../org/org.service';
import {
  WakeIntentsRepo,
  newActionId,
  newWakeRequestId,
  type WakeIntentDoc,
} from './wake-intents.repo';
import { HostRegistryRepo } from './host-registry.repo';
import { WakeBudget } from './wake-budget';
import { canonicalizeHost, classifyWakeBlock, decideWake, dedupeKeyFor, isUpstreamSafe } from './wake-decision';
import {
  verifyActivatorToken,
  type ActivatorKeyRecord,
} from './activator-token';
import { WakeError } from './wake-error';
import { WAKE_EVENTS, type WakeEvents } from './wake-events';
import {
  WAKE_OPERATOR_ACTION,
  wakeBlockedAuditAction,
  type SpotBlockClass,
  type WakeResultV1,
  type WakeSource,
} from '../../../contracts/src/m6-activator';

/** The narrow seam that reads the GLOBAL activator-key registry + the org/account active state (design §3.1.1). */
export interface ActivatorIdentityProvider {
  /** The signing-key record for a kid (the only global read on the wake hot path), or null. */
  keyForKid(kid: string): Promise<ActivatorKeyRecord | null>;
  /** Has this jti been seen inside the replay window? (records it as seen as a side effect.) */
  seenJti(jti: string): boolean;
  /** Is the org active (not platform-suspended)? */
  orgActive(orgId: string): Promise<boolean>;
}
export const ACTIVATOR_IDENTITY = Symbol('ACTIVATOR_IDENTITY');

/** The DI token for the per-context provider seam factory the wake POWER slice drives through (the Step-4 rewire). */
export const ACTIVATOR_SEAMS = Symbol('ACTIVATOR_SEAMS');

/** The §3.1 ingress request — the token + the canonicalization inputs + the versioned body. */
export interface WakeIngressRequest {
  token: string;
  host: string | string[];
  forwardedHost?: string | string[];
  sni?: string;
  registryVersion: number;
  probe: { backendUp: boolean; lastProbeMs: number };
  correlationId: string;
  source?: WakeSource; // 'activator' (default) | 'activator-local' (offline replay)
  wakeRequestId?: string; // present for an offline-replay record (§4.2 idempotent fold)
  nowMs?: number; // injectable clock for tests
}

const FRESHNESS_MS = 60_000;
const RETRY_AFTER_STARTING = 5;
const RETRY_AFTER_BLOCKED = 30;
const DEFAULT_WAKE_TTL_MIN = 120; // §9 Q1 default (2h)

/**
 * M6 — the wake-on-request activator control plane (data-plane decision module). Owns: the wake decision +
 * dedupe + idempotency, wake = a run-override USER action the reconciler converges up (NEVER a worker intent-tag
 * write), the host-allowlist / signed-registry security boundary, and the connector trust surface. Every external
 * dependency (the cloud power seam, Mongo repos, the key registry, the event bus) is injected behind a narrow seam
 * (§3.6); the pure decisions live in wake-decision.ts. MOCKED BUILD: the live tag write + ARM start are GATE-D
 * (owner) — here the SDK seam is mocked and ZERO live cloud calls are made.
 *
 * SEAM REWIRE (seam-rewire-DESIGN Step 4): the THREE cloud POWER ops on the wake hot path go through the multi-cloud
 * provider seam (`PowerControlV1`), whose Azure adapter DELEGATES to the SAME unchanged `AzureComputeService` — so
 * the live behavior is byte-identical (a pure refactor, no functional gain until multi-cloud goes live):
 *  - `assertManagedSpot` live re-gate: `getManagedVm` → `PowerControlV1.getManagedBox` (the live spotOrg/azureId/spot
 *    bind; the name-reuse defense now compares the LIVE box's own id `managed.resourceId` — the Step-0 adapter returns
 *    `vm.azureId`, NOT the echoed request id — against the mirror's `vm.azureId`, BLOCKER #1);
 *  - the wake override TAG write: `casOverrideTag` → `PowerControlV1.casOverrideTag` (CAS unchanged; the worker stays
 *    READ-ONLY on intent — this is the activator/UI intent seam);
 *  - the ARM start: `start` → `PowerControlV1.start`.
 * The auth/security gates (the verifyActivatorToken row-rebind/scope_mismatch, exact revocationEpoch, host
 * canonicalization/allowlist, SSRF upstream guard, dedupe, wake-budget, the generic-401) are UNCHANGED and ALL fire
 * BEFORE any seam call — a forged/cross-org/unregistered-host/SSRF/replayed wake is refused with NO override write and
 * NO start. SECRETLESS CREDENTIAL ROUTING (§5.3): the power slice hands the seam ONLY a secretless `AccountRefV1` via
 * the one sanctioned producer `accountRefFromAccountDoc(ctx, account)`; the credential is minted+attached INSIDE the
 * adapter. The seam is obtained PER-CONTEXT (`forContext(ctx)`) so its resolver is bound to the server-resolved
 * `OrgContext`, never a caller-supplied `orgScopeId` (the IDOR defense).
 */
/** What a wake answers when the box is being deleted (LIFE-1). */
const BEING_DELETED = 'this box is being deleted — nothing was started';

@Injectable()
export class MtActivatorService {
  private readonly logger = new Logger(MtActivatorService.name);

  constructor(
    private readonly vms: MongoVmsRepo,
    private readonly accounts: MongoAccountsRepo,
    private readonly audit: MongoAuditRepo,
    private readonly intents: WakeIntentsRepo,
    private readonly registry: HostRegistryRepo,
    private readonly budget: WakeBudget,
    @Inject(WAKE_EVENTS) private readonly events: WakeEvents,
    @Inject(ACTIVATOR_IDENTITY) private readonly identity: ActivatorIdentityProvider,
    // The per-context provider seam factory the wake POWER slice (live re-gate + override tag + start) drives through.
    // It DELEGATES to the SAME unchanged AzureComputeService, and mints the credential INSIDE the adapter (the
    // module no longer decrypts a credential-bearing AccountRef for the wake path — §5.3 secretless seam input).
    @Inject(ACTIVATOR_SEAMS) private readonly seams: ProviderSeamFactory<OrgContext>,
    // LIFE-1 (plan Part 2 A2/A4): the SAME in-process box registry the delete uses (BoxOperationsModule, one provider).
    private readonly boxActivity: BoxActivityRegistry,
    @Optional() private readonly ttlMin: number = DEFAULT_WAKE_TTL_MIN,
    // The org-default schedule zone (TZ-4) — the middle layer of the zone chain the worker and the provisioner use.
    // APPENDED LAST (positional); without it the chain degrades to box tag → deployment default.
    @Optional() private readonly settingsRepo?: MongoSettingsRepo,
  ) {}

  /** The org-default schedule zone — same shape as mt-vms/mt-cost: the deployment default when settings are absent or
   *  unavailable (a settings blip must not fail a wake; the worker degrades the same way). */
  private async orgScheduleTz(ctx: OrgContext): Promise<string> {
    const env = deploymentScheduleTz();
    try {
      return (await this.settingsRepo?.load(ctx))?.scheduleTzDefault || env;
    } catch (err) {
      this.logger.warn(`wake: org schedule zone unavailable for org ${ctx.orgId}; using the deployment default (${err instanceof Error ? err.name : 'unknown error'})`);
      return env;
    }
  }

  /** The per-context POWER seam for THIS server-resolved ctx (ctx-bound resolver → IDOR defense, §1.1.1). */
  private power(ctx: OrgContext): PowerControlV1 {
    return this.seams.forContext(ctx).power;
  }

  /** The seam locator for a VM — the mirror's canonical ARM id (`vm.azureId`); the Azure adapter re-parses {rg,name}
   *  from it with the grammar gate, so the power slice stops passing rg/name separately (seam-rewire-DESIGN §3). */
  private locatorFor(vm: VmDoc): VmLocatorV1 {
    return { resourceId: vm.azureId, name: vm.name };
  }

  // ===========================================================================================================
  // §3.1 / §3.1.1 — the activator → control-plane wake ingress (the ONE authenticated hot path). The token's
  // orgId/accountId ARE the authority; the body NEVER sets the tenant. Every gate fails with NO side effect.
  // ===========================================================================================================
  async wakeIngress(req: WakeIngressRequest): Promise<WakeResultV1> {
    const nowMs = req.nowMs ?? Date.now();
    const nowSec = Math.floor(nowMs / 1000);
    const correlationId = req.correlationId;

    // (A) §5.1 host canonicalization — BEFORE any registry lookup or token-org entry (whitelist, fail closed).
    const canon = canonicalizeHost({ host: req.host, forwardedHost: req.forwardedHost, sni: req.sni });
    if (!canon.ok) {
      throw new WakeError('sni_host_mismatch', { operation: 'wake.ingress.canonicalize', correlationId }, `host rejected: ${canon.reason}`);
    }
    const host = canon.host;

    // (B) §3.1.1 token → org resolution. Validate ALL crypto/structural claims BEFORE any orgStore.for() entry.
    const key = await this.identity.keyForKid(this.peekKid(req.token));
    const verified = verifyActivatorToken(req.token, key, nowSec, (jti) => this.identity.seenJti(jti));
    if (!verified.ok) {
      const cat = verified.reason === 'replayed' ? 'token_replayed' : verified.reason === 'revoked' || verified.reason === 'kid_disabled' ? 'token_revoked' : 'activator_unauthorized';
      this.logger.warn(`wake.ingress unauthorized (${verified.reason}) host=${host} cid=${correlationId}`);
      throw new WakeError(cat, { operation: 'wake.ingress.verify-token', host, correlationId }, `token rejected: ${verified.reason}`);
    }
    const { orgId, accountId } = verified.claims;

    // (C) §3.1.1 — org active (platform-suspended org cannot wake) BEFORE entering its tenant collections.
    if (!(await this.identity.orgActive(orgId))) {
      throw new WakeError('org_suspended', { operation: 'wake.ingress.org-active', orgId, correlationId }, 'org suspended');
    }
    const ctx = this.systemCtx(orgId);

    // (D) §3.1.1 — account active + belongs to the org (token accountId ∈ this org's accounts) AND its runtime
    // credential is not expired (codex MAJOR: existence alone is not enough — a disabled/expired-credential account
    // must not keep waking). An expired runtime credential ⇒ the ARM start would fail anyway; surface it BEFORE any
    // cloud action as a clean account_disabled (403), not as a mid-start ARM error.
    const account = await this.accounts.get(ctx, accountId);
    if (!account || !this.accountCredentialActive(account, nowMs)) {
      throw new WakeError('account_disabled', { operation: 'wake.ingress.account', orgId, accountId, correlationId }, 'account not in org / disabled / credential expired');
    }

    // (E) §5.6 — host MUST be in THIS account's signed registry; resolve host→box server-side from the binding.
    const binding = await this.registry.getByHost(ctx, host);
    if (!binding || !binding.enabled || !binding.upstream || !binding.signatureKid) {
      throw new WakeError('host_unregistered', { operation: 'wake.ingress.resolve-host', orgId, accountId, host, correlationId }, 'host not registered for this account');
    }
    // confused-deputy: the binding's account MUST equal the token's account (§5.6 / §3.1 409).
    if (binding.accountId !== accountId) {
      throw new WakeError('binding_mismatch', { operation: 'wake.ingress.binding', orgId, accountId, host, boxAzureId: binding.boxAzureId, correlationId }, 'host resolves to a box outside this account binding');
    }
    // (F) §4 — registry staleness: the activator's snapshot must not be behind the latest signed version.
    const latest = await this.registry.latestRegistryVersion(ctx, accountId);
    if (req.registryVersion < latest) {
      throw new WakeError('registry_stale', { operation: 'wake.ingress.registry-version', orgId, accountId, host, correlationId }, 're-pull the signed registry');
    }

    const boxAzureId = binding.boxAzureId; // authoritative — NEVER boxAzureIdHint (advisory only, §5.2)

    // (G) §5.2 SSRF — validate the binding's upstream against the deny-list at USE time (not just build time). The
    // port/scheme allowlist is an INDEPENDENT account/box policy, NOT derived from the binding being validated (codex:
    // deriving it from binding.upstream made the check tautological). The load-bearing guard is the addr cross-tenant
    // check (the addr MUST be in THIS account's VNet ranges, fail-closed when none configured).
    const upstreamCheck = isUpstreamSafe(binding.upstream, {
      accountCidrs: this.accountVnetCidrs(account),
      allowedPorts: this.allowedUpstreamPorts(account),
      allowedSchemes: this.allowedUpstreamSchemes(account),
    });
    if (!upstreamCheck.ok) {
      throw new WakeError('upstream_blocked', { operation: 'wake.ingress.upstream', orgId, accountId, host, boxAzureId, correlationId }, `upstream rejected: ${upstreamCheck.reason}`);
    }

    // (H) §5 spend bound — per-account/per-host/per-box budget. Over-budget → 429, NO start.
    const b = this.budget.check({ accountId, host, boxAzureId }, nowMs);
    if (!b.ok) {
      this.logger.warn(`wake.ingress over-budget (${b.scope}) box=${boxAzureId} cid=${correlationId}`);
      throw new WakeError(b.scope === 'box' ? 'wake_budget_exceeded' : 'rate_limited', { operation: 'wake.ingress.budget', orgId, accountId, host, boxAzureId, correlationId }, `wake budget exceeded (${b.scope})`);
    }

    // Now resolve the box + run the deduped §4.1 state machine.
    return this.runWake({ ctx, account, host, boxAzureId, correlationId, probe: req.probe, source: req.source ?? 'activator', wakeRequestId: req.wakeRequestId, requestedBy: `activator:${accountId}`, nowMs });
  }

  // ===========================================================================================================
  // §3.2 — the UI / org-scoped wake control (the HUMAN path). SessionAuth + OrgContext + OrgRoles enforced at
  // the controller; here the ctx is already the resolved org. Reuses the SAME override seam + records source:'ui'.
  // ===========================================================================================================
  async wakeByUi(ctx: OrgContext, boxId: string): Promise<WakeResultV1> {
    const nowMs = Date.now();
    const { account, vm } = await this.resolveLiveVm(ctx, boxId); // cross-org id → NotFound inside (404)
    return this.runWake({
      ctx, account, host: vm.name, boxAzureId: vm.azureId, correlationId: `ui-${boxId}-${nowMs}`,
      probe: { backendUp: false, lastProbeMs: 0 }, source: 'ui', requestedBy: ctx.userId, nowMs,
    });
  }

  /** Poll an in-flight wake (the interstitial / UI status) — org-scoped → WakeResultV1, or a 'cleared' default. */
  async getWakeStatus(ctx: OrgContext, boxId: string): Promise<WakeResultV1> {
    const vm = await this.vms.get(ctx, boxId);
    if (!vm) throw new WakeError('binding_mismatch', { operation: 'wake.status', orgId: ctx.orgId, boxAzureId: boxId }, 'vm not found in this org');
    const open = await this.intents.findOpenByDedupeKey(ctx, dedupeKeyFor(ctx.orgId, vm.azureId));
    if (!open) {
      return this.result('cleared', vm.azureId, vm.powerState, `ui-status-${boxId}`, undefined);
    }
    return this.result(open.state === 'requested' || open.state === 'pending_override' || open.state === 'override_written' ? 'starting' : open.state, vm.azureId, vm.powerState, open.correlationId, open.blockClass ?? undefined, open.joinedRequestCount);
  }

  // ===========================================================================================================
  // §4.1 — the deduped wake state machine. ONE open wake per box (unique partial index); joiners reconcile.
  // ===========================================================================================================
  private async runWake(args: {
    ctx: OrgContext; account: AccountDoc; host: string; boxAzureId: string; correlationId: string;
    probe: { backendUp: boolean; lastProbeMs: number }; source: WakeSource; requestedBy: string;
    wakeRequestId?: string; nowMs: number;
  }): Promise<WakeResultV1> {
    const { ctx, account, host, boxAzureId, correlationId, source, requestedBy, nowMs } = args;
    const dedupeKey = dedupeKeyFor(ctx.orgId, boxAzureId);

    // Read the live VM (mirror + the spotOrg/azureId/spot re-gate) — the box must be ours, spot, and resolvable.
    const { vm, accountRef } = await this.resolveLiveVmByAzureId(ctx, account, boxAzureId);
    // a box a delete has fenced is never woken (plan A4, checked BEFORE the wake decision); no intent is opened for it
    if (vm.deleting) return this.result('failed', vm.azureId, vm.powerState, correlationId, undefined, undefined, BEING_DELETED);

    // §4.2 offline-replay idempotency: a replayed record keyed on wakeRequestId never double-starts.
    if (args.wakeRequestId) {
      const prior = await this.intents.findByWakeRequestId(ctx, args.wakeRequestId);
      if (prior) {
        return this.result(prior.state === 'requested' || prior.state === 'pending_override' || prior.state === 'override_written' ? 'starting' : prior.state, boxAzureId, vm.powerState, correlationId, prior.blockClass ?? undefined, prior.joinedRequestCount);
      }
    }

    // §4.1 dedupe: try to become the winner; on a unique-index collision JOIN the existing open wake.
    let intent: WakeIntentDoc;
    const existing = await this.intents.findOpenByDedupeKey(ctx, dedupeKey);
    if (existing) {
      // a joiner reconciles against live truth, never trusts the doc blindly (§4.1).
      await this.intents.incrementJoin(ctx, existing._id);
      await this.audit.append(ctx, { actorUserId: requestedBy, action: 'wake-deduped', detail: `joined ${existing.state}`, vmAzureId: boxAzureId });
      this.events.emit({ type: 'wake.deduped.v1', payload: { orgId: ctx.orgId, boxAzureId, dedupeKey, joinedRequestCount: existing.joinedRequestCount + 1, correlationId, at: new Date(nowMs).toISOString() } });
      return this.reconcileJoiner(ctx, existing, vm, accountRef, account, correlationId, nowMs);
    }
    try {
      intent = await this.intents.insertRequested(ctx, {
        boxAzureId, accountId: account._id, dedupeKey, actionId: newActionId(),
        wakeRequestId: args.wakeRequestId ?? newWakeRequestId(), requestedBy, source,
        expiresAt: new Date(nowMs + this.ttlMin * 60_000), correlationId, host,
      });
    } catch (err) {
      // lost the unique-index insert race → join the now-existing open wake (idempotent).
      if (this.isDuplicateKey(err)) {
        const open = await this.intents.findOpenByDedupeKey(ctx, dedupeKey);
        if (open) {
          await this.intents.incrementJoin(ctx, open._id);
          this.events.emit({ type: 'wake.deduped.v1', payload: { orgId: ctx.orgId, boxAzureId, dedupeKey, joinedRequestCount: open.joinedRequestCount + 1, correlationId, at: new Date(nowMs).toISOString() } });
          return this.reconcileJoiner(ctx, open, vm, accountRef, account, correlationId, nowMs);
        }
      }
      throw err;
    }

    await this.audit.append(ctx, { actorUserId: requestedBy, action: 'wake-requested', detail: `source=${source}`, vmAzureId: boxAzureId });
    this.events.emit({ type: 'wake.requested.v1', payload: { orgId: ctx.orgId, accountId: account._id, boxAzureId, host, dedupeKey, source, correlationId, at: new Date(nowMs).toISOString() } });

    // §4 health-gate + idempotent decision (PURE) from the live power/override/probe.
    return this.driveWake(ctx, intent, vm, accountRef, account, args.probe, correlationId, source, nowMs);
  }

  /** Drive a freshly-created intent through the health-gate decision → tag write → start → terminal/open state. */
  private async driveWake(
    ctx: OrgContext, intent: WakeIntentDoc, vm: VmDoc, accountRef: AccountRefV1, account: AccountDoc,
    probe: { backendUp: boolean; lastProbeMs: number }, correlationId: string, source: WakeSource, nowMs: number,
  ): Promise<WakeResultV1> {
    const decision = decideWake({
      powerState: vm.powerState, powerReadAtMs: vm.lastSeenAt?.getTime?.() ?? nowMs, manualOverride: this.liveOverride(vm, nowMs),
      probe: { backendUp: probe.backendUp, lastProbeMs: probe.lastProbeMs, consecutiveFailedProbes: probe.backendUp ? 0 : 3 },
      nowMs, freshnessMs: FRESHNESS_MS,
    });

    if (decision.action === 'ready') {
      await this.intents.transition(ctx, intent._id, { state: 'ready' });
      await this.audit.append(ctx, { actorUserId: intent.requestedBy, action: 'wake-ready', vmAzureId: vm.azureId });
      this.events.emit({ type: 'wake.ready.v1', payload: { orgId: ctx.orgId, boxAzureId: vm.azureId, correlationId, at: new Date(nowMs).toISOString() } });
      return this.result('ready', vm.azureId, vm.powerState, correlationId, undefined);
    }
    if (decision.action === 'alert-crashed' || decision.action === 'checking') {
      // crashed → notify, NEVER a start; checking → hold the interstitial. Leave the intent open (starting).
      await this.intents.transition(ctx, intent._id, { state: 'starting' });
      return this.result('starting', vm.azureId, vm.powerState, correlationId, undefined);
    }

    // decision.action === 'starting' with a real wake. LIFE-1: register the action for THIS box, then read its delete
    // fence fresh — a delete accepted after the decision above must still stop the tag write and the start (plan A2).
    if (!this.boxActivity.tryBeginAction(vm._id)) {
      await this.intents.transition(ctx, intent._id, { state: 'failed' });
      return this.result('failed', vm.azureId, vm.powerState, correlationId, undefined, undefined, BEING_DELETED);
    }
    try {
      const fresh = await this.vms.get(ctx, vm._id);
      if (!fresh || fresh.deleting) { // a row gone since the decision was removed by a delete: never wake it
        await this.intents.transition(ctx, intent._id, { state: 'failed' });
        return this.result('failed', vm.azureId, vm.powerState, correlationId, undefined, undefined, BEING_DELETED);
      }
      return await this.writeOverrideAndStart(ctx, intent, vm, accountRef, account, correlationId, source, nowMs, decision);
    } finally {
      this.boxActivity.endAction(vm._id);
    }
  }

  /** The mutating half of a wake: the override tag (CAS) then the ARM start. Runs only inside the box registration. */
  private async writeOverrideAndStart(
    ctx: OrgContext, intent: WakeIntentDoc, vm: VmDoc, accountRef: AccountRefV1, account: AccountDoc, correlationId: string,
    source: WakeSource, nowMs: number, decision: ReturnType<typeof decideWake>,
  ): Promise<WakeResultV1> {
    await this.intents.transition(ctx, intent._id, { state: 'pending_override' });
    const power = this.power(ctx); // PER-CONTEXT seam (ctx-bound resolver, IDOR defense, §1.1.1)
    const loc = this.locatorFor(vm);
    if (decision.writeOverride) {
      const meta = JSON.stringify({ actionId: intent.actionId, wakeRequestId: intent.wakeRequestId, source, expiresAt: intent.expiresAt?.toISOString() ?? null });
      // ⛔ the LIVE tag write is GATE-D — the SDK seam is MOCKED in tests; ZERO live cloud calls here. SEAM REWIRE
      // (Step 4): the override TAG write goes through `PowerControlV1.casOverrideTag` (the Azure adapter delegates to
      // the SAME unchanged `casOverrideTag`); the worker stays READ-ONLY on intent — this is the activator intent seam.
      // expectActionId=null keeps it the newest unconditional wake action, exactly as the direct path.
      // OVERRIDE=NONE (owner decision 2026-10-27): on a box with an ENABLED schedule the wake override is BOUNDED to the
      // next scheduled close (the same bound the provisioner writes at birth), so a wake never turns a scheduled box
      // into a sticky one. Without a schedule it stays sticky (''); a MANUAL start (mt-vmops) is sticky by design.
      // The zone is resolved the way the worker and the provisioner resolve it: the box's own tag → the ORG default
      // (settings, loaded once per wake) → the deployment default.
      const vmTags = (vm.tagsJson ?? {}) as Record<string, string>;
      const orgTz = await this.orgScheduleTz(ctx);
      const until = boundedOverrideUntil(vmTags, resolveScheduleTz(vmTags, orgTz, deploymentScheduleTz()), nowMs, parseHolidays());
      const { written } = await power.casOverrideTag(accountRef, loc, null, { [TAG.manualOverride]: 'run', [TAG.manualOverrideUntil]: until, [TAG.manualOverrideMeta]: meta });
      if (!written) {
        // codex 2026-07-23 HIGH: a fresher action overwrote ours mid-flight (post-write verify) — STARTING the
        // VM now would act against the NEWEST intent. Fail the wake honestly; the newer action drives the VM.
        await this.intents.transition(ctx, intent._id, { state: 'failed' });
        return this.result('failed', vm.azureId, vm.powerState, correlationId, undefined, undefined, 'a newer power action superseded this wake — nothing was started');
      }
    }
    await this.intents.transition(ctx, intent._id, { state: 'override_written' });
    await this.audit.append(ctx, { actorUserId: intent.requestedBy, action: 'wake-started', vmAzureId: vm.azureId });
    this.events.emit({ type: 'wake.started.v1', payload: { orgId: ctx.orgId, boxAzureId: vm.azureId, correlationId, at: new Date(nowMs).toISOString() } });

    // issue the ARM start (mocked); classify a spot block DISTINCTLY (§2.2), never collapsed. SEAM REWIRE (Step 4):
    // `start` goes through `PowerControlV1.start` (the Azure adapter delegates to the SAME unchanged `start`). On a
    // failure the adapter throws a typed `AzurePowerError(category, …)`; `classifyWakeBlock` reads that typed
    // `err.category` (via `classifyProviderError`), so the DISTINCT spot block class survives the seam (§3).
    if (decision.start) {
      this.budget.record({ accountId: account._id, host: intent.host, boxAzureId: vm.azureId }, nowMs);
      try {
        await power.start(accountRef, loc);
      } catch (err) {
        return this.handleStartError(ctx, intent, vm, err, correlationId, nowMs);
      }
    }
    await this.intents.transition(ctx, intent._id, { state: 'starting' });
    return this.result('starting', vm.azureId, 'starting', correlationId, undefined);
  }

  /** A joiner: reconcile against live truth (§4.1) — no new tag write; return the in-flight result honestly. The
   *  secretless `accountRef`/`account` are threaded for signature parity with the winner path but unused here (a
   *  joiner issues NO cloud power op — no tag write, no start), so a regression on the joiner path cannot touch a VM. */
  private async reconcileJoiner(
    ctx: OrgContext, open: WakeIntentDoc, vm: VmDoc, _accountRef: AccountRefV1, _account: AccountDoc, correlationId: string, _nowMs: number,
  ): Promise<WakeResultV1> {
    if (vm.powerState === 'running') {
      // box already up — release; mark the open wake ready (no new start).
      await this.intents.transition(ctx, open._id, { state: 'ready' });
      return this.result('ready', vm.azureId, vm.powerState, correlationId, undefined, open.joinedRequestCount + 1);
    }
    if (open.state === 'blocked') {
      return this.result('blocked', vm.azureId, vm.powerState, correlationId, open.blockClass ?? undefined, open.joinedRequestCount + 1);
    }
    return this.result('starting', vm.azureId, vm.powerState, correlationId, undefined, open.joinedRequestCount + 1);
  }

  /** Classify a start failure into a DISTINCT spot block class (§2.2) or `failed`; never collapsed. */
  private async handleStartError(ctx: OrgContext, intent: WakeIntentDoc, vm: VmDoc, err: unknown, correlationId: string, nowMs: number): Promise<WakeResultV1> {
    const cls = classifyWakeBlock(err);
    if (cls.kind === 'blocked') {
      await this.intents.transition(ctx, intent._id, { state: 'blocked', blockClass: cls.blockClass });
      await this.audit.append(ctx, { actorUserId: intent.requestedBy, action: wakeBlockedAuditAction(cls.blockClass), vmAzureId: vm.azureId });
      this.events.emit({ type: 'wake.blocked.v1', payload: { orgId: ctx.orgId, boxAzureId: vm.azureId, class: cls.blockClass, correlationId, at: new Date(nowMs).toISOString() } });
      return this.result('blocked', vm.azureId, vm.powerState, correlationId, cls.blockClass, intent.joinedRequestCount, safeAzureMessage(err));
    }
    await this.intents.transition(ctx, intent._id, { state: 'failed' });
    await this.audit.append(ctx, { actorUserId: intent.requestedBy, action: 'wake-failed', vmAzureId: vm.azureId });
    return this.result('failed', vm.azureId, vm.powerState, correlationId, undefined, intent.joinedRequestCount, safeAzureMessage(err));
  }

  // ---- helpers ----------------------------------------------------------------------------------------------
  private result(state: WakeResultV1['state'], azureId: string, powerState: string, correlationId: string, blockClass?: SpotBlockClass, joinedRequestCount?: number, reason?: string): WakeResultV1 {
    const out: WakeResultV1 = {
      state, box: { azureId, powerState }, correlationId,
      retryAfterSec: state === 'blocked' ? RETRY_AFTER_BLOCKED : state === 'starting' ? RETRY_AFTER_STARTING : 0,
      reason: reason ?? this.reasonFor(state, blockClass),
    };
    if (blockClass) { out.blockClass = blockClass; out.operatorAction = WAKE_OPERATOR_ACTION[blockClass]; }
    if (joinedRequestCount !== undefined) out.joinedRequestCount = joinedRequestCount;
    return out;
  }
  private reasonFor(state: WakeResultV1['state'], blockClass?: SpotBlockClass): string {
    if (state === 'ready') return 'backend healthy';
    if (state === 'starting') return 'starting (~60s)';
    if (state === 'blocked') return blockClass ? WAKE_OPERATOR_ACTION[blockClass] : 'blocked';
    if (state === 'failed') return 'wake failed';
    return state;
  }

  /** Read the EFFECTIVE manualOverride from the mirror tags (the tag is the intent source; this mirrors it). It goes
   *  through the ONE shared expiry rule: a 'run' whose bounded `manualOverrideUntil` has passed is NOT in force, so
   *  `decideWake` writes the override again instead of trusting a tag the worker already ignores. */
  private liveOverride(vm: VmDoc, nowMs: number): 'run' | 'stop' | 'none' {
    return effectiveOverride((vm.tagsJson ?? {}) as Record<string, string>, nowMs);
  }

  private systemCtx(orgId: string): OrgContext {
    return { userId: 'system', orgId, role: 'operator', subtreeIds: [orgId] };
  }

  /** Resolve a VM by org id (the UI path) + the live spotOrg/azureId/spot re-gate (parity with mt-vmops). */
  private async resolveLiveVm(ctx: OrgContext, vmId: string): Promise<{ account: AccountDoc; vm: VmDoc }> {
    const vm = await this.vms.get(ctx, vmId);
    if (!vm) throw new WakeError('binding_mismatch', { operation: 'wake.resolve', orgId: ctx.orgId, boxAzureId: vmId }, 'vm not found in this org');
    const account = await this.accounts.get(ctx, vm.accountId);
    if (!account) throw new WakeError('account_disabled', { operation: 'wake.resolve', orgId: ctx.orgId, accountId: vm.accountId }, 'account no longer exists in this org');
    await this.assertManagedSpot(ctx, account, vm);
    return { account, vm };
  }

  private async resolveLiveVmByAzureId(ctx: OrgContext, account: AccountDoc, boxAzureId: string): Promise<{ vm: VmDoc; accountRef: AccountRefV1 }> {
    const vm = await this.vms.getByAzureId(ctx, boxAzureId);
    if (!vm) throw new WakeError('binding_mismatch', { operation: 'wake.resolve-azureid', orgId: ctx.orgId, accountId: account._id, boxAzureId }, 'box not mirrored in this org');
    await this.assertManagedSpot(ctx, account, vm);
    // SECRETLESS seam ref (§5.3): non-secret identity only, minted via the one sanctioned producer. The credential is
    // minted+attached INSIDE the adapter — the module never decrypts a credential-bearing ref for the wake path.
    return { vm, accountRef: accountRefFromAccountDoc(ctx, account) };
  }

  /** The live spotOrg + azureId + spot re-gate (defense in depth — a stale/spoofed mirror never resolves).
   *  SEAM REWIRE (Step 4): the live read goes through `PowerControlV1.getManagedBox` (the Azure adapter delegates to
   *  the SAME unchanged `getManagedVm`). The name-reuse / IDOR bind compares the LIVE box's own id
   *  (`managed.resourceId`, the live `vm.azureId` per BLOCKER #1 — the adapter returns the live id, NOT the echoed
   *  request id) against the mirror's `vm.azureId` — same defense, expressed through the seam, firing BEFORE any
   *  override write / start. The secretless ref is minted via the ctx-bound producer; the credential is minted inside
   *  the adapter (a refused/foreign/name-reused VM never reaches a power op). */
  private async assertManagedSpot(ctx: OrgContext, account: AccountDoc, vm: VmDoc): Promise<void> {
    const ref = accountRefFromAccountDoc(ctx, account); // the SECRETLESS seam ref (non-secret identity only, §5.3)
    const managed = await this.power(ctx).getManagedBox(ref, this.locatorFor(vm));
    const gate = managed ? vmBelongsToOrgAccount({ name: vm.name, tags: managed.tags }, account.spOrgNonce) : { ok: false, reason: 'not-managed' as const };
    if (!gate.ok) throw new WakeError('binding_mismatch', { operation: 'wake.gate', accountId: account._id, boxAzureId: vm.azureId }, `not a managed server of this org (${gate.reason})`);
    if (managed!.resourceId !== vm.azureId) throw new WakeError('binding_mismatch', { operation: 'wake.gate', boxAzureId: vm.azureId }, 'live VM identity ≠ mirror (name reuse / stale row)');
    /**
     * The live box must be the KIND OF BOX OUR RECORD DESCRIBES — the same check as `mt-vmops.service.ts`, on the
     * same owner decision (D10 = `ISLET`, 2026-09-09), and it keeps the `binding_mismatch` category so the HTTP
     * status mapping is unchanged.
     *
     * The honest scope is stated there in full and is not repeated here: it catches a record that disagrees with
     * reality at the moment of the wake, NOT a box swapped at the same coordinate — the reconcile worker refreshes
     * the record from the live box on every pass, so agreement returns within one cycle.
     *
     * CORRECTION to what this comment used to say: it claimed no spec exercises a non-spot box here. That was
     * false — `mt-activator.service.spec.ts:435` does, and has since it was written. The claim is removed rather
     * than left standing, because a reader trusting it would have concluded the gate was unpinned.
     */
    const priorityMatch = decidePriorityMatch(managed!.priority, vm.priority);
    if (!priorityMatch.ok) {
      throw new WakeError('binding_mismatch', { operation: 'wake.gate', boxAzureId: vm.azureId }, PRIORITY_REFUSAL_MESSAGE);
    }
  }

  /** This account's VNet CIDR ranges for the SSRF cross-tenant check (§5.2). FAIL-CLOSED (codex MAJOR): when an
   *  account carries no authoritative VNet ranges we return NONE, so NO private addr is provably this account's and
   *  every upstream is rejected as `cross-tenant` — never the old fail-OPEN default of all-RFC1918, which would let a
   *  poisoned/cross-tenant private addr through. A real binding's account carries its own VNet ranges. */
  private accountVnetCidrs(account: AccountDoc): string[] {
    const raw = (account.wifConfig as { vnetCidrs?: string[] } | undefined)?.vnetCidrs;
    return Array.isArray(raw) ? raw.filter((c) => typeof c === 'string') : [];
  }

  /** The INDEPENDENT per-account upstream port allowlist (§5.2 — NOT derived from the binding being validated).
   *  Defaults to the common customer-app ports; an account may narrow it via wifConfig.upstreamPorts. */
  private allowedUpstreamPorts(account: AccountDoc): number[] {
    const raw = (account.wifConfig as { upstreamPorts?: number[] } | undefined)?.upstreamPorts;
    return Array.isArray(raw) && raw.length > 0 ? raw.filter((p) => Number.isInteger(p)) : [80, 443, 8080, 8443];
  }

  /** The INDEPENDENT upstream scheme allowlist (§5.2). Constant account policy — both HTTP schemes the reverse
   *  proxy may forward to; NOT echoed from the binding's own scheme (which made the check tautological). */
  private allowedUpstreamSchemes(_account: AccountDoc): Array<'http' | 'https'> {
    return ['http', 'https'];
  }

  /** §3.1.1 step 5 — the account's runtime credential is active (not expired). Existence alone is NOT enough. */
  private accountCredentialActive(account: AccountDoc, nowMs: number): boolean {
    const exp = account.secretExpiresAt ? new Date(account.secretExpiresAt).getTime() : null;
    return exp === null || exp > nowMs; // no expiry recorded (e.g. WIF / cert) ⇒ active; an expired secret ⇒ inactive
  }

  private peekKid(token: string): string {
    try {
      const header = JSON.parse(Buffer.from(token.split('.')[0] ?? '', 'base64').toString('utf8')) as { kid?: string };
      return typeof header.kid === 'string' ? header.kid : '';
    } catch {
      return '';
    }
  }

  private isDuplicateKey(err: unknown): boolean {
    return (err as { code?: number })?.code === 11000;
  }
}
