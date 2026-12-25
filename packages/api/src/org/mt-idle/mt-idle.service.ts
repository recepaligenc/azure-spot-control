import { isStartOperatorAction } from '../../../../contracts/src/start-operator-action';
import { BadRequestException, ForbiddenException, Inject, Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import type {
  IdleEventEnvelopeV1,
  IdleReportAck,
  IdleReportV1,
  KeepAwakeRequest,
  KeepAwakeResult,
  OrgIdleDefaults,
  PutOrgIdleDefaults,
  PutVmIdlePolicy,
  VmIdlePolicyView,
  VmIdleStatus,
  WorkloadType,
} from './contracts';
import { MongoVmsRepo, type VmDoc } from '../repos/vms.repo';
import { sanitizeSshObservation } from '../mt-ssh-keys/ssh-observation';
import { MongoAuditRepo } from '../repos/audit.repo';
import type { OrgContext } from '../org.service';
import { vmBelongsToOrgAccount } from '../../azure/spot-org-gate';
import { effectiveOverride } from '../../reconcile-shared/desired-state';
import { isStartPending } from '../../reconcile-shared/pending-start';
import {
  BOOT_GRACE_DEFAULT_MIN,
  SIGNAL_FRESHNESS_DEFAULT_SEC,
  SKEW_MAX_MS,
  decideVmIdle,
  type IdleSpotState,
  type M9Facts,
  type M9Policy,
} from './idle-decision';
import { IDLE_STORE, type IdlePolicyDoc, type IdleStateDoc, type IdleStore, type IdleUpdateResult } from './idle-store';
import { IDLE_EVENTS, IdleError, type IdleEvents } from './idle-events';
import { IngestRateLimiter } from '../../mt-events/ingest-rate-limiter';

/** A Mongo duplicate-key (E11000) — the canonical "a concurrent insert won the race" signal (repo-wide pattern). */
function isDuplicateKey(err: unknown): boolean {
  return (err as { code?: number } | null)?.code === 11000;
}

/** Prototype-pollution own keys forbidden at any trust boundary that bypasses the ValidationPipe (§5.1). */
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** True if `value` (or any nested object/array, bounded depth) carries a forbidden own key (`__proto__`/…). */
function hasDangerousKeys(value: unknown, depth = 0): boolean {
  if (depth > 6 || value === null || typeof value !== 'object') return false; // bounded — also a DoS guard on nesting
  for (const k of Object.keys(value as Record<string, unknown>)) {
    if (DANGEROUS_KEYS.has(k)) return true;
    if (hasDangerousKeys((value as Record<string, unknown>)[k], depth + 1)) return true;
  }
  return false;
}

/** The verified agent claims the gateway derives from the cert/token (NEVER taken from the body — finding #3). */
/**
 * RE-EXPORTED from `@idlezero/contracts` (2026-08-31). It was declared here AND there, byte-identically —
 * two declarations of one shape drift by construction, and this codebase has already paid for that twice
 * in one week. The name stays importable from here so no consumer moves; there is simply only one
 * definition now.
 */
import type { VerifiedAgentClaim } from '@idlezero/contracts';
export type { VerifiedAgentClaim };

/** "compute stops; disk + public IP still bill" — the DOMAIN §3 honesty string (never "$0", never "free"). */
const COST_DISCLOSURE = 'Auto-stop halts compute charges; the disk and any public IP still bill while stopped.';

const WORKLOADS: readonly WorkloadType[] = ['interactive', 'serving', 'k8s'];
const SPOT_START_BLOCKS = new Set(['capacity', 'quota', 'spot_price_too_low', 'sku_region_unavailable']);

/**
 * The `idle_signals` capped-ring size — the per-VM cap on how many raw signal rows survive (design §1.1 "capped
 * ring" + §4 "DoS — ingest": "no unbounded growth"). Rate-limiting bounds the write RATE; this bounds total STORAGE.
 * The newest `IDLE_SIGNAL_RING_CAP` rows per VM (by server-assigned `seq`) are kept — the worker's idle DECISION
 * reads `o_<org>_idle_state` (the read-model), NOT this ring, and only OLD rows far past the freshness window are
 * pruned, so the decision is never affected (the timeline just stops being unbounded). N is NOT pinned by the design
 * (it states the ring, not a figure); 200 is a sensible default — ample for the UI timeline / diagnostics at a 60s
 * heartbeat (~3.3h of history) while bounding growth deterministically. A time-window TTL is NOT used: `receivedAtMs`
 * is an epoch-MS NUMBER, not a BSON Date, so a Mongo TTL index is silently ignored (org-store.ts provision() note) —
 * a count-based ring keyed on the `{ vmId:1, seq:-1 }` index is the design-sanctioned bound.
 */
const IDLE_SIGNAL_RING_CAP = 200;

/**
 * Prune only PERIODICALLY (cheap + idempotent): a delete every tick would do work on every accepted report. Once the
 * ring is at/over the cap, pruning every `IDLE_SIGNAL_PRUNE_EVERY`-th accepted signal keeps the steady-state row
 * count bounded to `[CAP, CAP + EVERY)` — never unbounded — while the prune cost is amortized. Triggered on
 * `assignedSeq % EVERY === 0` (seq is monotonic per VM, so this fires deterministically, not on a wall clock).
 */
const IDLE_SIGNAL_PRUNE_EVERY = 50;

/**
 * The conservative default for an UNCLASSIFIED / new box (DESIGN §1.2 line 110): treat it serving-like so it is
 * NEVER auto-stopped because "no human is logged in" — only an explicit operator `workload` set opts it in. (A
 * serving box has idle-stop OFF by default, so this is the safe-by-default classification.)
 */
const DEFAULT_WORKLOAD: WorkloadType = 'serving';

/** Roles allowed to MUTATE idle policy/workload/keep-awake — re-checked at the SERVICE, never UI/guard-only (§5.2). */
const POLICY_ROLES = new Set(['org-admin']);
const KEEP_AWAKE_ROLES = new Set(['org-admin', 'operator']);

/** Validation bounds (whitelist at the trust boundary — §5.1). */
const BOUNDS = {
  idleThresholdMin: [5, 1440],
  graceMin: [0, 120],
  bootGraceMin: [0, 60],
  signalFreshnessSec: [60, 86_400],
  keepAwakeMin: [15, 1440],
} as const;

function intInRange(name: keyof typeof BOUNDS, v: unknown): number {
  if (typeof v !== 'number' || !Number.isFinite(v) || !Number.isInteger(v)) {
    throw new BadRequestException(`${name} must be an integer`);
  }
  const [lo, hi] = BOUNDS[name];
  if (v < lo || v > hi) throw new BadRequestException(`${name} must be between ${lo} and ${hi}`);
  return v;
}

function assertWorkload(v: unknown): WorkloadType {
  if (typeof v !== 'string' || !WORKLOADS.includes(v as WorkloadType)) {
    throw new BadRequestException('workload must be one of interactive | serving | k8s');
  }
  return v as WorkloadType;
}

/** Re-check the caller's ACTIVE-org role at the service (defense-in-depth behind the controller guard — §5.2). */
function assertRole(ctx: OrgContext, allowed: Set<string>): void {
  if (!allowed.has(ctx.role)) {
    throw new ForbiddenException(`requires org role: ${[...allowed].join(' or ')}`);
  }
}

/**
 * The Idle context's application service — policy/fact reads + writes, the "keep awake" user action, and the
 * agent/coarse ingest. EVERYTHING goes through `IdleStore.for(orgId)` (the isolation choke point) + resolves the
 * VM in the CALLER's org (a cross-org id is simply not in this org's collection → 404). Idle is a FACT-LAYER: this
 * service NEVER writes an intent tag and NEVER calls a cloud resource — the live deallocate a stop implies is the
 * existing reconcile worker's owner-gated (GATE-D) power action.
 */
@Injectable()
export class MtIdleService {
  private readonly log = new Logger(MtIdleService.name);

  /**
   * DoS guards (design §4 / §3.4 / finding #11): a token bucket BEFORE the write path, so a flood of either surface
   * is bounded and does little work past the cap (→ 429), in ADDITION to the no-op coalescing (which alone can't
   * stop un-keyed keep-awake spam — every call's `target` advances by wall-clock, so each would audit/emit).
   *  - keep-awake: per (actor, org, vmId) — a compromised/abusive operator can't spam audit/notify/events.
   *  - ingest: per (org, vmId) — a flooding agent is bounded (design §4 "DoS — ingest").
   * Shares the canonical sibling limiter (mt-events/ingest-rate-limiter) — same single-process token-bucket pattern.
   */
  private readonly keepAwakeLimiter: IngestRateLimiter;
  private readonly ingestLimiter: IngestRateLimiter;

  constructor(
    @Inject(IDLE_STORE) private readonly store: IdleStore,
    private readonly vms: MongoVmsRepo,
    private readonly audit: MongoAuditRepo,
    @Inject(IDLE_EVENTS) private readonly events: IdleEvents,
    @Optional() private readonly nowMs: () => number = () => Date.now(),
  ) {
    // keep-awake is a human action: a small burst + slow refill (≈12/min sustained) is ample for legitimate use and
    // caps audit/notify spam. ingest is machine traffic: a larger burst + faster refill absorbs a normal heartbeat.
    this.keepAwakeLimiter = new IngestRateLimiter({ capacity: 10, refillPerSecond: 0.2, now: () => this.nowMs() });
    this.ingestLimiter = new IngestRateLimiter({ capacity: 60, refillPerSecond: 1, now: () => this.nowMs() });
  }

  // ---------------------------------------------------------------- reads

  async getDefaults(ctx: OrgContext): Promise<OrgIdleDefaults> {
    const doc = await this.store.for(ctx.orgId).policy().findOne({ _id: 'org-default' });
    return { ...this.policyView(doc, 'org-default'), source: 'org-default' };
  }

  /** Per-VM idle status + the EFFECTIVE (per-VM-override-of-org-default) policy. Resolves the VM cross-org-safe. */
  async getVmStatus(ctx: OrgContext, vmId: string): Promise<VmIdleStatus> {
    const vm = await this.resolveVm(ctx, vmId);
    const policyView = await this.effectivePolicyView(ctx, vmId);
    const state = await this.store.for(ctx.orgId).state().findOne({ _id: vmId });
    return this.toStatus(vm, policyView, state);
  }

  /**
   * The EFFECTIVE workload for the reconcile worker's display-only VmDoc MIRROR (design/track-b/saas-backend-wiring
   * Wave 0). mt-idle OWNS this fact (the bounded-context boundary, §3.6): the operator-set type wins, else the single
   * canonical `DEFAULT_WORKLOAD` — the SAME one rule `toStatus`/`freshStateDefaults` use, so the mirror can never
   * disagree with the idle decision. Read-only; cross-org-safe via `resolveVm` (a foreign id is not in this org's
   * collection → 404). The mirror field is DISPLAY-ONLY: M9 stays authoritative for idle DECISIONS, so a stale mirror
   * value can never misfire a stop. (The worker consumes THIS port — it never duplicates the raw-store/default logic.)
   */
  async getEffectiveWorkloadForMirror(ctx: OrgContext, vmId: string): Promise<WorkloadType> {
    await this.resolveVm(ctx, vmId);
    const state = await this.store.for(ctx.orgId).state().findOne({ _id: vmId });
    return state?.workload ?? DEFAULT_WORKLOAD;
  }

  // ---------------------------------------------------------------- policy / workload writes (org-admin)

  async putDefaults(ctx: OrgContext, patch: PutOrgIdleDefaults): Promise<OrgIdleDefaults> {
    assertRole(ctx, POLICY_ROLES); // re-checked at the service (§5.2)
    const cur = await this.store.for(ctx.orgId).policy().findOne({ _id: 'org-default' });
    const next = this.mergePolicy(ctx, cur, 'org', undefined, patch);
    await this.store.for(ctx.orgId).policy().updateOne({ _id: 'org-default' }, { $set: next }, { upsert: true });
    await this.audit.append(ctx, { actorUserId: ctx.userId, action: 'idle-policy-changed', detail: 'org-default' });
    this.emit(ctx.orgId, 'org-default', 'idle.policy-changed', { source: 'org-default', by: ctx.userId }, this.correlationId());
    return { ...this.policyView(next, 'org-default'), source: 'org-default' };
  }

  async putVmPolicy(ctx: OrgContext, vmId: string, patch: PutVmIdlePolicy): Promise<VmIdlePolicyView> {
    assertRole(ctx, POLICY_ROLES);
    await this.resolveVm(ctx, vmId); // cross-org-safe — a foreign id is not in this org's collection → 404
    const cur = await this.store.for(ctx.orgId).policy().findOne({ _id: vmId });
    // A per-VM override INHERITS the org default for any field the override doc / patch doesn't set — so a partial
    // override like `{ graceMin: 10 }` does NOT silently reset `enabled`/threshold/workloads to the launch defaults
    // (the override is a delta over the org default, not over a blank doc). Base = the active override doc if it has
    // a real value, else the org default.
    const base = cur && !(cur as { reverted?: boolean }).reverted ? cur : await this.store.for(ctx.orgId).policy().findOne({ _id: 'org-default' });
    const next = this.mergePolicy(ctx, base, 'vm', vmId, patch);
    await this.store.for(ctx.orgId).policy().updateOne({ _id: vmId }, { $set: next }, { upsert: true });
    await this.audit.append(ctx, { actorUserId: ctx.userId, action: 'idle-policy-changed', detail: `vm ${vmId}` });
    this.emit(ctx.orgId, vmId, 'idle.policy-changed', { source: 'vm', by: ctx.userId }, this.correlationId());
    return this.policyView(next, 'vm');
  }

  /** Revert a per-VM override to the org default — a single tombstone write (`reverted:true` → effective falls back). */
  async deleteVmPolicy(ctx: OrgContext, vmId: string): Promise<void> {
    assertRole(ctx, POLICY_ROLES);
    await this.resolveVm(ctx, vmId);
    await this.store.for(ctx.orgId).policy().updateOne(
      { _id: vmId },
      { $set: { _id: vmId, orgId: ctx.orgId, scope: 'vm', vmId, reverted: true, enabled: false } },
      { upsert: true },
    );
    await this.audit.append(ctx, { actorUserId: ctx.userId, action: 'idle-policy-changed', detail: `vm ${vmId} revert` });
    this.emit(ctx.orgId, vmId, 'idle.policy-changed', { source: 'org-default', by: ctx.userId }, this.correlationId());
  }

  async putWorkload(ctx: OrgContext, vmId: string, workload: WorkloadType): Promise<void> {
    assertRole(ctx, POLICY_ROLES);
    const w = assertWorkload(workload);
    await this.resolveVm(ctx, vmId);
    // $setOnInsert must not name a path $set or $inc also writes: Mongo refuses the whole upsert ("Updating the path
    // 'orgId' would create a conflict") — which made the FIRST workload write of a box with no idle state fail every
    // time (found by test/mt-create-box.e2e-spec.ts, UI-P1-003 W6, 2026-12-05; unit specs fake the store).
    const { orgId: _o, vmId: _v, workload: _w, idleStateVersion: _ver, ...insertOnly } = this.freshStateDefaults(ctx.orgId, vmId);
    await this.store.for(ctx.orgId).state().updateOne(
      { _id: vmId },
      { $set: { vmId, orgId: ctx.orgId, workload: w }, $setOnInsert: insertOnly, $inc: { idleStateVersion: 1 } },
      { upsert: true },
    );
    await this.audit.append(ctx, { actorUserId: ctx.userId, action: 'idle-policy-changed', detail: `vm ${vmId} workload ${w}` });
    this.emit(ctx.orgId, vmId, 'idle.policy-changed', { source: 'vm', by: ctx.userId }, this.correlationId());
  }

  // ---------------------------------------------------------------- keep-awake (operator+; idempotent + no-op coalescing)

  /**
   * Suppress idle-stop for `minutes`. Idempotent EXTEND (max, never shorten). A NON-ADVANCING submit OR a repeated
   * `idempotencyKey` is a NO-OP that writes no audit row + emits no event, AND a per-(actor,org,vmId) RATE LIMIT
   * (§3.4/§4 finding #11) caps the rate before any write — so an operator (or a compromised operator token) cannot
   * spam the audit log / notification center even with distinct keys / wall-clock-advancing extends.
   */
  async keepAwake(ctx: OrgContext, vmId: string, req: KeepAwakeRequest): Promise<KeepAwakeResult> {
    assertRole(ctx, KEEP_AWAKE_ROLES); // re-checked at the service (§5.2), not UI/guard-only
    // DoS guard (design §3.4/§4 finding #11): rate-limit per (actor, org, vmId) BEFORE any write — coalescing alone
    // can't stop un-keyed spam (each call's `target` advances by wall-clock, so each would otherwise audit/emit).
    if (!this.keepAwakeLimiter.check(`${ctx.userId}:${ctx.orgId}:${vmId}`)) {
      throw new IdleError('rate-limit', 'keep-awake', { vmId, orgId: ctx.orgId }, 'keep-awake rate limit exceeded');
    }
    const minutes = intInRange('keepAwakeMin', req.minutes);
    if (req.idempotencyKey !== undefined && (typeof req.idempotencyKey !== 'string' || req.idempotencyKey.length > 128)) {
      throw new BadRequestException('idempotencyKey must be a string ≤128 chars');
    }
    await this.resolveVm(ctx, vmId);
    const now = this.nowMs();
    const target = now + minutes * 60_000;
    // Up to TWO attempts: if a concurrent FIRST keep-awake wins the insert race (E11000), the second attempt
    // re-reads the now-existing doc and re-evaluates the extend against the rival's value — so a longer extend that
    // lost the first-write race is still applied, and a non-advancing one correctly coalesces. Bounded (no livelock).
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await this.tryKeepAwake(ctx, vmId, minutes, target, req.idempotencyKey);
      if (result !== 'retry') return result;
    }
    // Both attempts lost the race (extremely unlikely): surface the current authoritative value as a no-op.
    const fresh = await this.store.for(ctx.orgId).state().findOne({ _id: vmId });
    return { suppressedUntil: new Date(fresh?.idleSuppressedUntilMs ?? target).toISOString(), idleStateVersion: fresh?.idleStateVersion ?? 0 };
  }

  /**
   * One atomic keep-awake attempt. Returns the result, OR `'retry'` when a concurrent FIRST-write won the insert
   * race (the doc now exists and must be re-evaluated). Race-safe in BOTH cases (mirrors the ingest CAS):
   *  - DOC EXISTS → guard on the stored suppression still being `priorUntil`, so two concurrent extends can't both
   *    audit/notify — the loser's matchedCount is 0 → a no-op (no second audit/notify — finding #11).
   *  - FIRST WRITE → a guarded INSERT (not a bare `{ _id }` upsert: that lets two concurrent first keep-awakes both
   *    take the insert path and the loser hits the unique `_id` → E11000, which would otherwise be a 500). The
   *    E11000 catch makes the lost first-write race a `'retry'` so the longer/coalescing semantics still hold.
   */
  private async tryKeepAwake(
    ctx: OrgContext, vmId: string, minutes: number, target: number, idempotencyKey: string | undefined,
  ): Promise<KeepAwakeResult | 'retry'> {
    const state = await this.store.for(ctx.orgId).state().findOne({ _id: vmId });

    // No-op coalescing (finding #11 DoS): a submit whose key was ALREADY applied (anywhere in the bounded ring, so
    // k1,k2,k1 coalesces) OR that would not advance `idleSuppressedUntilMs` writes NO audit row + emits NO event.
    const keyRing = state?.appliedKeyRing ?? [];
    const keyAlreadyApplied = idempotencyKey !== undefined && keyRing.includes(idempotencyKey);
    const priorUntil = state?.idleSuppressedUntilMs ?? 0;
    if (keyAlreadyApplied || target <= priorUntil) {
      const suppressedUntil = state?.idleSuppressedUntilMs ?? target;
      return { suppressedUntil: new Date(suppressedUntil).toISOString(), idleStateVersion: state?.idleStateVersion ?? 0 };
    }

    const nextRing = idempotencyKey !== undefined ? [...keyRing, idempotencyKey].slice(-20) : keyRing;
    const extend = { vmId, orgId: ctx.orgId, idleSuppressedUntilMs: target, lastAppliedIdempotencyKey: idempotencyKey ?? null, appliedKeyRing: nextRing };
    let res: IdleUpdateResult;
    if (state) {
      res = await this.store.for(ctx.orgId).state().updateOne(
        { _id: vmId, idleSuppressedUntilMs: priorUntil === 0 ? { $in: [null, 0] } : priorUntil },
        { $set: extend, $inc: { idleStateVersion: 1 } },
      );
      if (res.matchedCount === 0 && (res.upsertedCount ?? 0) === 0) {
        // a concurrent extend won — surface its value as a no-op (no second audit/notify)
        const concurrent = await this.store.for(ctx.orgId).state().findOne({ _id: vmId });
        return { suppressedUntil: new Date(concurrent?.idleSuppressedUntilMs ?? target).toISOString(), idleStateVersion: concurrent?.idleStateVersion ?? 0 };
      }
    } else {
      res = await this.firstWriteInsert(ctx.orgId, vmId, { ...this.freshStateDefaults(ctx.orgId, vmId), ...extend, idleStateVersion: 1 }, this.correlationId());
      if (res.matchedCount === 0 && (res.upsertedCount ?? 0) === 0) return 'retry'; // a rival inserted first — re-evaluate
    }
    const after = await this.store.for(ctx.orgId).state().findOne({ _id: vmId });
    const version = after?.idleStateVersion ?? 1;
    await this.audit.append(ctx, { actorUserId: ctx.userId, action: 'idle-kept-awake', detail: `vm ${vmId} +${minutes}m` });
    this.emit(ctx.orgId, vmId, 'idle.kept-awake', { suppressedUntil: new Date(target).toISOString(), by: ctx.userId }, this.correlationId(), version);
    return { suppressedUntil: new Date(target).toISOString(), idleStateVersion: version };
  }

  // ---------------------------------------------------------------- agent ingest (the data-plane boundary)

  /**
   * Apply an agent/coarse idle report — the §2.2 trust chain, in strict order, failing CLOSED at the first mismatch:
   *   1. the body's `spotOrgNonce`/`vmResourceId` MUST EQUAL the gateway-verified claim (finding #3) — the body is
   *      NEVER the routing key; a forged body nonce can never select another org's collection;
   *   2. resolve the VM in the VERIFIED org's subtree (a VM not there → not-found, 404-not-403);
   *   3. re-check the live `spotOrg` tag against the claim nonce (the org gate);
   *   4. validate the payload (whitelist), then apply with a compare-and-set on the SERVER sequence (replay /
   *      out-of-order are no-ops) + a TTL-bounded `(vmId, nonce)` de-dupe. The agent clock is NEVER the ordering
   *      key — a future/stale `emittedAtMs` outside ±SKEW_MAX is not trusted (activity treated null, fail-open).
   */
  async ingest(claim: VerifiedAgentClaim, report: IdleReportV1): Promise<IdleReportAck> {
    const correlationId = this.correlationId();
    // (0) the body must be a well-formed object BEFORE any field deref (a null/garbage body must not throw a 500).
    this.validateReport(report);
    // (1) body MUST equal the verified claim — generic 401, no fact write, no existence leak (finding #3).
    if (report.spotOrgNonce !== claim.spotOrgNonce || report.vmResourceId !== claim.vmResourceId) {
      throw new IdleError('claim-mismatch', 'ingest', { orgId: claim.orgId }, 'agent report does not match the authenticated claim');
    }

    // (1b) DoS guard (design §4 "DoS — ingest"): rate-limit per (VERIFIED org, resource) BEFORE the DB resolve, so a
    // flooding agent is bounded and does no DB work past the cap. Keyed on the VERIFIED claim (not the body) so it
    // can't be abused to exhaust a victim VM's bucket; the claim-match above already gated a forged body → 401.
    if (!this.ingestLimiter.check(`${claim.orgId}:${claim.vmResourceId}`)) {
      throw new IdleError('rate-limit', 'ingest', { orgId: claim.orgId }, 'idle ingest rate limit exceeded');
    }

    // (2) resolve the VM in the VERIFIED org (cross-org-safe; a missing VM → 404-not-403)
    const ctx = this.workerCtx(claim.orgId);
    const vm = await this.vms.get(ctx, await this.vmIdForResource(ctx, claim.vmResourceId));
    if (!vm) throw new IdleError('not-found', 'ingest', { orgId: claim.orgId }, 'vm not in the authenticated org');

    // (2b) defense-in-depth: the VM must belong to the claim's ACCOUNT too — a token bound to account A may not
    // report for a VM owned by account B in the same org (the credential claim carries the accountId at onboarding).
    if (vm.accountId !== claim.accountId) {
      throw new IdleError('claim-mismatch', 'ingest', { vmId: vm._id, orgId: claim.orgId }, 'vm account does not match the authenticated claim');
    }

    // (3) re-check the live spotOrg tag against the claim nonce (the org gate; fail-closed)
    const gate = vmBelongsToOrgAccount({ name: vm.name, tags: (vm.tagsJson as Record<string, string>) ?? {} }, claim.spotOrgNonce);
    if (!gate.ok) {
      throw new IdleError('org-gate', 'ingest', { vmId: vm._id, orgId: claim.orgId }, `vm is not a managed server of this org (${gate.reason})`);
    }

    // Self-heal this org's idle indexes BEFORE the first index-dependent write (the `idle_signals { vmId:1, seq:-1 }`
    // lookup) — the same pattern vms/budget/settings/observability repos use, so the idle write path never lands in
    // an unindexed collection when this org wasn't provisioned by an earlier POST /orgs. Idempotent + memoized.
    await this.store.for(ctx.orgId).ensureProvisioned?.();

    const state = await this.store.for(ctx.orgId).state().findOne({ _id: vm._id });

    // replay de-dupe: a repeated (vmId, nonce) inside the window is a no-op
    if (state?.seenNonces?.includes(report.nonce)) {
      this.log.debug(`idle ingest replay no-op vm=${vm._id} nonce=${report.nonce} corr=${correlationId}`);
      return { accepted: false, assignedSeq: state.lastSignalSeq, nextReportSec: 60 };
    }

    const now = this.nowMs();
    const priorSeq = state?.lastSignalSeq ?? 0;
    const assignedSeq = priorSeq + 1; // SERVER-assigned, monotonic per VM — the ordering key

    // clock-skew: accept the agent activity fact ONLY within ±SKEW_MAX; otherwise treat it as null (fail-open).
    const skewOk = Math.abs(report.emittedAtMs - now) <= SKEW_MAX_MS;
    const lastActiveAtMs = skewOk ? report.lastActiveAtMs : null;
    if (!skewOk) {
      this.emit(ctx.orgId, vm._id, 'idle.signal-stale', { lastSignalAgeSec: Math.round((now - report.emittedAtMs) / 1000), source: 'agent' }, correlationId);
    }
    const protectedJob = report.protectedJob && report.protectedJob.active
      ? { active: true, leaseUntilMs: now + report.protectedJob.ttlSec * 1000 }
      : null;

    const seen = [...(state?.seenNonces ?? []), report.nonce].slice(-50); // bounded ring
    const applied = {
      vmId: vm._id,
      orgId: ctx.orgId,
      lastActiveAtMs,
      lastSignalReceivedAtMs: now, // SERVER receive time — NOT the agent clock
      lastSignalSeq: assignedSeq,
      trafficPresent: !!report.trafficPresent,
      health: report.health,
      protectedJob,
      signalSource: 'agent' as const,
      seenNonces: seen,
    };
    // ATOMIC compare-and-set (design §2.2/§3.2). Two cases, both race-safe:
    //  - DOC EXISTS → conditional update guarded on `lastSignalSeq: priorSeq` AND this nonce not yet recorded; a
    //    concurrent report that already advanced the seq / recorded the nonce makes the guard miss → matchedCount 0.
    //  - FIRST WRITE → a guarded INSERT (NOT a bare `{ _id }` upsert: that would let two concurrent first reports
    //    both take the insert path, and on real Mongo the loser hits the unique `_id` → E11000, which is NOT a
    //    silent no-op). The insert is wrapped in the established E11000 catch (event-store.ts:173 / user-store.ts:61)
    //    so a lost first-write race is a benign no-op, never a 500 or a swallowed error.
    let res: IdleUpdateResult;
    if (state) {
      res = await this.store.for(ctx.orgId).state().updateOne(
        { _id: vm._id, lastSignalSeq: priorSeq, seenNonces: { $ne: report.nonce } },
        { $set: applied, $inc: { idleStateVersion: 1 } },
      );
    } else {
      res = await this.firstWriteInsert(ctx.orgId, vm._id, { ...this.freshStateDefaults(ctx.orgId, vm._id), ...applied, idleStateVersion: 1 }, correlationId);
    }

    // The CAS lost (a concurrent report already advanced the seq / recorded this nonce, or won the first-write
    // race): a benign no-op — do NOT append a signal row or re-emit. The winner already applied a fresher fact.
    if (res.matchedCount === 0 && (res.upsertedCount ?? 0) === 0) {
      this.log.debug(`idle ingest CAS-lost no-op vm=${vm._id} priorSeq=${priorSeq} corr=${correlationId}`);
      const fresh = await this.store.for(ctx.orgId).state().findOne({ _id: vm._id });
      return { accepted: false, assignedSeq: fresh?.lastSignalSeq ?? assignedSeq, nextReportSec: 60 };
    }

    await this.store.for(ctx.orgId).signals().insertOne({ _id: 's' + randomBytes(8).toString('hex'), orgId: ctx.orgId, vmId: vm._id, seq: assignedSeq, receivedAtMs: now, signalSource: 'agent', correlationId });

    // Capped ring (design §1.1 / §4 "DoS — ingest"): bound idle_signals growth per VM. Prune only PERIODICALLY (every
    // Nth accepted signal, by the monotonic seq) and only the OLDEST rows past the cap — cheap, idempotent, and it
    // never touches the freshest signals the timeline/UI shows, so the worker's idle DECISION (which reads the
    // read-model `idle_state`, not this ring) is unchanged. Within OrgStore.for(orgId) → per-org isolation intact.
    await this.pruneSignalRing(ctx.orgId, vm._id, assignedSeq, correlationId);

    // W3 (additive, ADVISORY): store the sanitized sshKeyObservation from the ACCEPTED report. observedAt =
    // SERVER receive time (agent time never establishes freshness); an invalid/absent field leaves the prior
    // stored observation completely untouched while the rest of the report processes (design rev 6, codex R2-NB3).
    const sshObs = sanitizeSshObservation((report as { sshKeyObservation?: unknown }).sshKeyObservation, new Date(now));
    if (sshObs) await this.vms.setSshObservation(ctx, vm._id, sshObs);

    // if the applied fact moved the box into grace, push the grace notification (out-of-order-safe via version)
    await this.maybeEmitGrace(ctx, vm, correlationId);
    this.log.debug(`idle ingest applied vm=${vm._id} seq=${assignedSeq} corr=${correlationId}`);
    return { accepted: true, assignedSeq, nextReportSec: 60 };
  }

  // ---------------------------------------------------------------- internals

  /** Resolve a VM strictly within the caller's org (a cross-org id is not in this org's collection → 404). */
  private async resolveVm(ctx: OrgContext, vmId: string): Promise<VmDoc> {
    if (typeof vmId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(vmId)) throw new BadRequestException('invalid vmId');
    const vm = (await this.vms.get(ctx, vmId)) as VmDoc | null;
    if (!vm) throw new NotFoundException('vm not found');
    return vm;
  }

  /** The verified org's worker context (system actor — never a user; the role excludes the platform operator). */
  private workerCtx(orgId: string): OrgContext {
    return { userId: 'system:idle-ingest', orgId, role: 'system:idle-ingest', subtreeIds: [orgId] };
  }

  /** Find the org-local vmId for an Azure resource id (the ingest resolves by resource id, not the internal _id). */
  private async vmIdForResource(ctx: OrgContext, vmResourceId: string): Promise<string> {
    const vm = await this.vms.getByAzureId(ctx, vmResourceId);
    return vm?._id ?? '__none__';
  }

  private freshStateDefaults(orgId: string, vmId: string): Partial<IdleStateDoc> {
    return {
      orgId,
      vmId,
      // an UNCLASSIFIED box defaults conservative serving-like (idle-stop OFF) — never auto-stopped on human-absence
      // alone until an operator explicitly sets the type (DESIGN §1.2).
      workload: DEFAULT_WORKLOAD,
      lastActiveAtMs: null,
      lastSignalReceivedAtMs: null,
      lastSignalSeq: 0,
      lastBecameRunningAtMs: null,
      idleStateVersion: 0,
      protectedJob: null,
      trafficPresent: false,
      health: 'unknown',
      idleSuppressedUntilMs: null,
      signalSource: 'none',
      lastAppliedIdempotencyKey: null,
      appliedKeyRing: [],
      seenNonces: [],
    };
  }

  /**
   * Insert the first idle-state doc for a VM race-safely: a concurrent insert that wins the unique `_id` makes this
   * one a benign no-op (matchedCount 0), NEVER a 500 (the established E11000 pattern). A non-dup error is re-thrown
   * WITH context (§1.1/§3.7 — never swallowed).
   */
  private async firstWriteInsert(orgId: string, vmId: string, doc: Partial<IdleStateDoc>, correlationId: string): Promise<IdleUpdateResult> {
    try {
      await this.store.for(orgId).state().insertOne({ _id: vmId, ...doc } as IdleStateDoc);
      return { matchedCount: 0, upsertedCount: 1 };
    } catch (err) {
      if (!isDuplicateKey(err)) throw err;
      this.log.debug(`idle first-write race (E11000) no-op vm=${vmId} corr=${correlationId}`);
      return { matchedCount: 0, upsertedCount: 0 };
    }
  }

  /**
   * Enforce the `idle_signals` capped ring (design §1.1 / §4 "DoS — ingest"): keep AT MOST `IDLE_SIGNAL_RING_CAP`
   * rows per VM, newest-by-`seq`, deleting only the OLDEST rows past the cap. Runs ONLY through `IdleStore.for(orgId)`
   * (per-org isolation — it can never reach another org's collection) and ONLY within this VM's rows (`vmId` filter).
   *
   * Cheap + idempotent:
   *  - prunes only every `IDLE_SIGNAL_PRUNE_EVERY`-th accepted signal (by the monotonic `assignedSeq`), so the
   *    steady-state row count is bounded to `[CAP, CAP + EVERY)` while the delete cost is amortized;
   *  - finds the cutoff via the `{ vmId:1, seq:-1 }` lookup index (newest first; the CAP-th newest seq is the floor),
   *    then `deleteMany({ vmId, seq: { $lt: cutoff } })` — a single bounded delete of strictly OLD rows.
   *
   * Behavior-preserving for the idle DECISION: the worker reads the `idle_state` read-model, never this ring; only
   * rows far older than the freshest CAP signals are removed, so nothing `decideVmIdle` (or the UI status) sees
   * changes. A failed prune is best-effort logged (§3.2 cascade rule) — it must never fail the accepted ingest.
   */
  private async pruneSignalRing(orgId: string, vmId: string, assignedSeq: number, correlationId: string): Promise<void> {
    // Only attempt past the cap (no point before the ring can be full) and only on the periodic trigger — keeps the
    // common accepted-report path delete-free. `assignedSeq` is the count of signals ever accepted for this VM.
    if (assignedSeq < IDLE_SIGNAL_RING_CAP || assignedSeq % IDLE_SIGNAL_PRUNE_EVERY !== 0) return;
    const signals = this.store.for(orgId).signals();
    if (!signals.deleteMany) return; // the in-memory unit fakes that don't exercise the ring may omit it
    try {
      // newest CAP rows by seq DESC; the last of them is the cutoff floor — everything strictly below it is old.
      const newest = await signals.find({ vmId }).sort({ seq: -1 }).limit(IDLE_SIGNAL_RING_CAP).toArray();
      if (newest.length < IDLE_SIGNAL_RING_CAP) return; // not yet full for this VM — nothing to prune
      const cutoffSeq = newest[newest.length - 1].seq; // the CAP-th newest seq — keep this and everything above it
      const res = await signals.deleteMany({ vmId, seq: { $lt: cutoffSeq } });
      if (res.deletedCount > 0) {
        this.log.debug(`idle_signals ring pruned vm=${vmId} removed=${res.deletedCount} keptCap=${IDLE_SIGNAL_RING_CAP} corr=${correlationId}`);
      }
    } catch (err) {
      // best-effort: a prune failure must NOT fail an already-accepted ingest (the fact write already succeeded).
      this.log.warn(`idle_signals ring prune failed vm=${vmId} corr=${correlationId}: ${(err as Error)?.message ?? 'unknown'}`);
    }
  }

  private async effectivePolicyView(ctx: OrgContext, vmId: string): Promise<VmIdlePolicyView> {
    const override = await this.store.for(ctx.orgId).policy().findOne({ _id: vmId });
    if (override && override.scope === 'vm' && !(override as { reverted?: boolean }).reverted) {
      return this.policyView(override, 'vm');
    }
    const orgDefault = await this.store.for(ctx.orgId).policy().findOne({ _id: 'org-default' });
    return this.policyView(orgDefault, 'org-default');
  }

  /** A stored (possibly null) policy doc → the read view, filling the normative launch defaults for missing fields. */
  private policyView(doc: IdlePolicyDoc | null, source: 'vm' | 'org-default'): VmIdlePolicyView {
    return {
      source,
      enabled: doc?.enabled ?? false,
      idleThresholdMin: doc?.idleThresholdMin ?? 30,
      graceMin: doc?.graceMin ?? 5,
      bootGraceMin: doc?.bootGraceMin ?? BOOT_GRACE_DEFAULT_MIN,
      signalFreshnessSec: doc?.signalFreshnessSec ?? SIGNAL_FRESHNESS_DEFAULT_SEC,
      idleOverridesSticky: doc?.idleOverridesSticky ?? false,
      enabledWorkloads: doc?.enabledWorkloads ?? ['interactive'],
      allowCoarse: doc?.allowCoarse ?? false,
    };
  }

  /** Validate + merge a policy patch onto the current doc (whitelist; out-of-range → 400, NO write). Stamps orgId. */
  private mergePolicy(ctx: OrgContext, cur: IdlePolicyDoc | null, scope: 'org' | 'vm', vmId: string | undefined, patch: PutOrgIdleDefaults & PutVmIdlePolicy): IdlePolicyDoc {
    const view = this.policyView(cur, scope === 'vm' ? 'vm' : 'org-default');
    const next: IdlePolicyDoc = {
      _id: scope === 'vm' ? vmId! : 'org-default',
      orgId: cur?.orgId || ctx.orgId, // defense-in-depth stamp (the collection name is the real boundary)
      scope,
      vmId,
      enabled: patch.enabled ?? view.enabled,
      idleThresholdMin: patch.idleThresholdMin !== undefined ? intInRange('idleThresholdMin', patch.idleThresholdMin) : view.idleThresholdMin,
      graceMin: patch.graceMin !== undefined ? intInRange('graceMin', patch.graceMin) : view.graceMin,
      bootGraceMin: patch.bootGraceMin !== undefined ? intInRange('bootGraceMin', patch.bootGraceMin) : view.bootGraceMin,
      signalFreshnessSec: view.signalFreshnessSec,
      idleOverridesSticky: patch.idleOverridesSticky ?? view.idleOverridesSticky,
      enabledWorkloads: patch.enabledWorkloads ? patch.enabledWorkloads.map(assertWorkload) : view.enabledWorkloads,
      allowCoarse: patch.allowCoarse ?? view.allowCoarse,
    };
    if (typeof next.enabled !== 'boolean' || typeof next.idleOverridesSticky !== 'boolean' || typeof next.allowCoarse !== 'boolean') {
      throw new BadRequestException('enabled / idleOverridesSticky / allowCoarse must be booleans');
    }
    return next;
  }

  /** Whitelist-validate an ingest report at the trust boundary — reject __proto__/oversize/garbage (→ validation). */
  private validateReport(report: IdleReportV1): void {
    const bad = (m: string) => new IdleError('validation', 'ingest', {}, m);
    if (!report || typeof report !== 'object') throw bad('report must be an object');
    // Prototype-pollution guard (§5.1): the ingest boundary BYPASSES the controller ValidationPipe, so reject any
    // dangerous OWN key on the body (or its nested objects) explicitly — `__proto__`/`constructor`/`prototype` — so
    // a crafted report can never pollute Object.prototype before any field is read or written.
    if (hasDangerousKeys(report)) throw bad('report contains a forbidden key');
    if (report.v !== 1) throw bad('unsupported report version');
    const asRec = report as unknown as Record<string, unknown>;
    for (const k of ['vmResourceId', 'spotOrgNonce', 'nonce', 'agentVersion']) {
      const v = asRec[k];
      if (typeof v !== 'string' || v.length < 1 || v.length > 400) throw bad(`${k} must be a non-empty string ≤400 chars`);
    }
    if (report.agentVersion.length > 64) throw bad('agentVersion too long');
    if (typeof report.emittedAtMs !== 'number' || !Number.isFinite(report.emittedAtMs)) throw bad('emittedAtMs must be a number');
    if (report.lastActiveAtMs !== null && (typeof report.lastActiveAtMs !== 'number' || !Number.isFinite(report.lastActiveAtMs))) throw bad('lastActiveAtMs must be a number or null');
    if (typeof report.trafficPresent !== 'boolean') throw bad('trafficPresent must be a boolean');
    if (!['up', 'down', 'unknown'].includes(report.health)) throw bad('health must be up | down | unknown');
    if (report.workloadObserved !== null && !WORKLOADS.includes(report.workloadObserved)) throw bad('workloadObserved invalid');
    if (report.protectedJob !== null) {
      const pj = report.protectedJob;
      if (typeof pj !== 'object' || typeof pj.active !== 'boolean' || typeof pj.ttlSec !== 'number' || pj.ttlSec < 0 || pj.ttlSec > 86_400) {
        throw bad('protectedJob invalid');
      }
    }
  }

  /** Build the M9 decision inputs from a VM doc + its read-model state, then surface the live status (read-only). */
  private toStatus(vm: VmDoc, policyView: VmIdlePolicyView, state: IdleStateDoc | null): VmIdleStatus {
    const now = this.nowMs();
    const spot = this.spotStateOf(vm);
    const facts: M9Facts = {
      lastActiveAtMs: state?.lastActiveAtMs ?? null,
      trafficPresent: state?.trafficPresent ?? false,
      // A no-state VM defaults to the SAME canonical default the first state-write uses (DEFAULT_WORKLOAD), not a
      // hardcoded 'interactive' — otherwise the idle DECISION (and the displayed type) FLIPS the moment the first
      // state doc lands (codex: 617 said 'interactive', freshStateDefaults says 'serving' → a real behavior mismatch).
      workload: state?.workload ?? DEFAULT_WORKLOAD,
      signalSource: state?.signalSource ?? 'none',
      idleSuppressedUntilMs: state?.idleSuppressedUntilMs ?? null,
      health: state?.health ?? 'unknown',
      protectedJob: state?.protectedJob && state.protectedJob.leaseUntilMs !== null ? { active: state.protectedJob.active, leaseUntilMs: state.protectedJob.leaseUntilMs } : null,
      lastSignalReceivedAtMs: state?.lastSignalReceivedAtMs ?? null,
      lastBecameRunningAtMs: state?.lastBecameRunningAtMs ?? null,
    };
    const decision = decideVmIdle(spot, this.intentOf(vm, now), facts, this.toKernelPolicy(policyView, facts.workload), { weekdayIso: 1, minutes: 0, epochMs: now, dateIso: '', holidays: new Set() });

    const phase = this.phaseOf(spot, decision);
    const idleForMin = facts.lastActiveAtMs !== null ? Math.round((now - facts.lastActiveAtMs) / 60_000) : null;
    return {
      vmId: vm._id,
      workload: facts.workload,
      policy: policyView,
      phase,
      lastActiveAt: facts.lastActiveAtMs !== null ? new Date(facts.lastActiveAtMs).toISOString() : null,
      idleForMin,
      signalSource: facts.signalSource,
      stopAt: decision.idle && decision.phase === 'grace' ? new Date(decision.stopAtMs).toISOString() : null,
      suppressedUntil: facts.idleSuppressedUntilMs && facts.idleSuppressedUntilMs > now ? new Date(facts.idleSuppressedUntilMs).toISOString() : null,
      skipReason: decision.idle ? null : decision.reason,
      idleStateVersion: state?.idleStateVersion ?? 0,
      costDisclosure: COST_DISCLOSURE,
    };
  }

  private phaseOf(spot: IdleSpotState, decision: ReturnType<typeof decideVmIdle>): VmIdleStatus['phase'] {
    if (spot !== 'running' && spot !== 'off') return 'skipped-spot-state';
    if (!decision.idle) {
      if (decision.reason === 'boot-grace') return 'boot-grace';
      if (decision.reason === 'suppressed') return 'suppressed';
      if (decision.reason === 'within-threshold') return 'idle-candidate';
      return 'active';
    }
    return decision.phase === 'grace' ? 'grace' : 'idle-candidate';
  }

  /** Derive the live spot/power-state guard input from the VM mirror (the worker reads this fresh each tick). */
  private spotStateOf(vm: VmDoc): IdleSpotState {
    if (vm.evictedAt) return 'evicted-or-recovering';
    // a start Azure accepted that has not come up yet: the recorded class is a PRIOR failure, not a live block
    if (vm.lastStartError && !isStartPending(vm) && (SPOT_START_BLOCKS.has(vm.lastStartError) || isStartOperatorAction(vm.lastStartError))) {
      return vm.lastStartError === 'capacity' ? 'capacity-blocked' : 'start-failing';
    }
    const ps = (vm.powerState ?? '').toLowerCase();
    if (ps === 'running') return 'running';
    if (ps === 'deallocated' || ps === 'deallocating' || ps === 'stopped' || ps === 'stopping') return 'off';
    return 'off';
  }

  private intentOf(vm: VmDoc, nowMs: number): { desired: 'running' | 'stopped'; overrideActive: boolean; source: 'override' | 'schedule' | 'default' } {
    // the ONE override rule (effectiveOverride): the real TAG key, and a bounded `manualOverrideUntil` that has passed
    // counts as NOT active — the old literal 'spot:manualOverride' key never matched TAG.manualOverride (P-16).
    const override = effectiveOverride((vm.tagsJson ?? {}) as Record<string, string>, nowMs);
    if (override === 'run') return { desired: 'running', overrideActive: true, source: 'override' };
    if (override === 'stop') return { desired: 'stopped', overrideActive: true, source: 'override' };
    const desired = vm.desiredState === 'running' ? 'running' : 'stopped';
    return { desired, overrideActive: false, source: desired === 'running' ? 'schedule' : 'default' };
  }

  private toKernelPolicy(view: VmIdlePolicyView, _workload: WorkloadType): M9Policy {
    return {
      enabled: view.enabled,
      idleThresholdMin: view.idleThresholdMin,
      graceMin: view.graceMin,
      bootGraceMin: view.bootGraceMin,
      signalFreshnessSec: view.signalFreshnessSec,
      idleOverridesSticky: view.idleOverridesSticky,
      enabledWorkloads: new Set(view.enabledWorkloads),
      allowCoarse: view.allowCoarse,
    };
  }

  /** After applying an ingest fact, push idle.grace-started iff the box is now in grace (out-of-order safe). */
  private async maybeEmitGrace(ctx: OrgContext, vm: VmDoc, correlationId: string): Promise<void> {
    const view = await this.effectivePolicyView(ctx, vm._id);
    const state = await this.store.for(ctx.orgId).state().findOne({ _id: vm._id });
    if (!state) return;
    const status = this.toStatus(vm, view, state);
    if (status.phase === 'grace' && status.stopAt) {
      this.emit(ctx.orgId, vm._id, 'idle.grace-started', { stopAt: status.stopAt, idleForMin: status.idleForMin ?? 0, signalSource: status.signalSource }, correlationId, status.idleStateVersion);
    }
  }

  private emit(orgId: string, vmId: string, type: IdleEventEnvelopeV1['type'], payload: unknown, correlationId: string, idleStateVersion = 0): void {
    this.events.emit({ v: 1, type, orgId, vmId, idleStateVersion, correlationId, occurredAt: new Date(this.nowMs()).toISOString(), payload });
  }

  private correlationId(): string {
    return 'corr-' + randomBytes(8).toString('hex');
  }
}
