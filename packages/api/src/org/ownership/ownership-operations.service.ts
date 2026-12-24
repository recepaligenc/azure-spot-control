/**
 * THE PHASE RUNNER shared by the three ownership operations (design/MULTI-TENANT-DESIGN.md §13.6, build step 4).
 *
 * `MtGovernanceService` (adopt → adopt | repair, re-adopt) and `MtVmOpsService` (release) hold only their OWN branches;
 * everything the three have in common lives here:
 *   · acceptance and dispatch (§13.6.1): the registry document decides before Azure is read; the 409 answers carry the
 *     operation id; a retry that names a finished operation gets its receipt;
 *   · the legacy conversion (rule b): a `pending` / `adopting` document of today's code becomes the stored shape on first
 *     contact, its synthetic unknown write a stored `unknown` entry that D1's quiet window resolves;
 *   · the SETTLE resolution (D1): an `unknown` write is settled to what a fresh Azure read shows, only after the window;
 *   · the takeover prelude (rule a): an `accepted` poller is RESUMED FIRST (`resumeDiskTagPoller` + `ticketFromEntry`);
 *   · the lease renewal timer (every 60 s, never touching `op.step`);
 *   · fenced phase steps with an optional protected write (audit row, admission settlement, mirror removal) in the SAME
 *     transaction (§13.5), the terminal step, the `failed` compensation, ending an attempt, receipts;
 *   · the failure policy: what a thrown error means for the operation (lost · unconfirmed · refused send · failed ·
 *     left unfinished), decided from the LEDGER and never from a message.
 *
 * It does not know what an adopt or a release IS — the phases, the Azure calls and the audit wording stay with the
 * callers. It writes nothing to Azure itself.
 */
import { ConflictException, NotFoundException, Injectable, Logger } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import type { ClientSession } from 'mongodb';
import type { OwnershipOperationStateV1, OwnershipOperationViewV1 } from '@spot/contracts';
import { MongoService } from '../../mongo/mongo.service';
import { BillingAdmissionService } from '../../billing/billing-admission.service';
import { MongoAuditRepo, type AuditDoc } from '../repos/audit.repo';
import type { OrgContext } from '../org.service';
import { AzureComputeService } from '../../azure/azure-compute.service';
import { AzureDiskService, DiskTagPollPendingError } from '../../azure/azure-disk.service';
import { OwnershipWriteAnswerError } from '../../azure/ownership-write-token';
import { safeAzureMessage } from '../../azure/azure-error';
import { claimedByOrg, isBlankTagValue, isOwnershipTagName, tagValues } from '../../azure/spot-org-gate';
import { TAG, resourceGroupFromId } from '../../azure/vm-tags';
import type { AccountRef } from '../../azure/azure-credential';
import { NamedOperationChangedError, OwnershipScopeMismatchError, OwnershipRepo } from './ownership.repo';
import { OperationLostError, UnresolvedWriteError, type FenceKey } from './ownership-fence';
import {
  SYSTEM_CLOCKS, LedgerReadBackError, LedgerResolveRefusedError, LedgerSendRefusedError, QuietWindowNotElapsedError, ledgerToken, resolveUnknownAfterQuietWindow,
  sessionOf, ticketFromEntry,
  type FreshRead, type LedgerClocks, type LedgerSession, type LedgerToken,
} from './ownership-ledger';
import {
  OP_MAX_AGE_MS, attemptEnded, blocksTakeover, leaseIsLive, quietWindowEndsAt, receiptFor,
  type Acceptance, type AzureRef, type ClaimView, type LedgerWrite, type OpPhase, type OpRecord, type OpRequest, type Receipt,
} from './ownership-record';

// ── small pure helpers ──────────────────────────────────────────────────────────────────────────────────────────────

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** A ULID (§13.2): 48 bits of millisecond time, 80 bits of randomness, Crockford base32 — sortable, unguessable. */
export function newOperationId(nowMs: number = Date.now()): string {
  let t = Math.floor(nowMs);
  let time = '';
  for (let i = 0; i < 10; i++) { time = CROCKFORD[t % 32] + time; t = Math.floor(t / 32); }
  const rnd = randomBytes(16);
  let tail = '';
  for (let i = 0; i < 16; i++) tail += CROCKFORD[rnd[i] % 32];
  return time + tail;
}

const REQUEST_WORDS: Record<OpRequest, string> = { adopt: 'adoption', release: 'release', readopt: 're-adopt' };
export const requestWords = (r: OpRequest): string => REQUEST_WORDS[r];

/** Throttled answers (408 / 429) are retried with a NEW intent; this many tries in all (planner rule c). */
export const THROTTLE_TRIES = 3;
/** The renewal interval of §13.4. */
export const RENEW_EVERY_MS = 60_000;

/** True when every ledger entry is an answered refusal or an unsent one: nothing the operation did can have landed. */
export const noWriteMayHaveLanded = (op: Pick<OpRecord, 'writes'>): boolean => op.writes.every((w) => w.state === 'rejected' || w.state === 'unsent');

/** An error that means a write has no answer yet (the attempt must stop) — the ledger already recorded `unknown` / `accepted`. */
export function isUnconfirmedWriteError(err: unknown): boolean {
  return (err instanceof OwnershipWriteAnswerError && err.answer.state === 'unknown') || err instanceof DiskTagPollPendingError;
}

/** A throttled refusal (408 / 429): the answer did not refuse the intent, so the operation tries the write again. */
export function isThrottledRefusal(err: unknown): boolean {
  return err instanceof OwnershipWriteAnswerError && err.answer.state === 'rejected' && err.answer.throttled === true;
}

/**
 * What a fresh read of one VM shows, as the ledger's SETTLE evidence needs it (§13.4). Reads only. `ours` follows the
 * shared ownership read rule; `unmanaged` = no spelling of `managedBy` or `spotOrg` holds a value; anything else is
 * `other-owner`. Tag NAMES only — never values.
 */
export async function observeVm(
  compute: Pick<AzureComputeService, 'getVmIdentityTags'>, account: AccountRef, rg: string, name: string, nonce: string,
): Promise<FreshRead> {
  const vm = await compute.getVmIdentityTags(account, rg, name);
  const readAt = new Date();
  if (!vm) return { observed: 'resource-absent', tagNames: [], readAt };
  const tagNames = Object.keys(vm.tags).filter(isOwnershipTagName);
  if (claimedByOrg(vm.tags, nonce)) return { observed: 'ours', tagNames, readAt };
  const blank = tagValues(vm.tags, TAG.managedBy).every(isBlankTagValue) && tagValues(vm.tags, TAG.spotOrg).every(isBlankTagValue);
  return { observed: blank ? 'unmanaged' : 'other-owner', tagNames, readAt };
}

/** The box page's operation view of a registry document (`null` when no operation is unfinished). Pure. */
export function operationView(doc: ClaimView | null, orgId: string, now: Date = new Date()): OwnershipOperationViewV1 | null {
  if (!doc || doc.orgId !== orgId || doc.state !== 'op' || !doc.op) return null;
  const op = doc.op;
  const blocking = op.writes.filter((w) => blocksTakeover(w) || w.state === 'accepted');
  const state: OwnershipOperationStateV1 = leaseIsLive(op, now) ? 'running' : blocking.length ? 'change-unconfirmed' : 'unfinished';
  const ends = blocking.filter(blocksTakeover).map((w) => quietWindowEndsAt(w).getTime());
  return {
    v: 1, operationId: op.id, request: op.request, state, phase: op.phase,
    resolvableAt: state === 'change-unconfirmed' && ends.length ? new Date(Math.max(...ends)).toISOString() : null,
  };
}

// ── the handle of one running attempt ───────────────────────────────────────────────────────────────────────────────

export interface BeginInput {
  /** The caller's organization context — the audit rows of the operation are written into this organization's log. */
  ctx: OrgContext;
  accountId: string;
  azure: AzureRef;
  /** The VM's id spelled the way the organization's own records spell it (the mirror row's `azureId`) — what the audit rows carry as `vmAzureId`, so the box timeline finds them. `azure.resourceId` is the lowercase registry key. */
  vmAzureId: string;
  request: OpRequest;
  actor: string;
  target?: OpRecord['target'];
  /** A retry that names an operation: if it already finished, its receipt is returned instead of a new operation. */
  operationId?: string;
  /** A READ-ONLY fresh read of the VM (legacy conversion and D1's SETTLE resolution). Throws when the VM cannot be read. */
  observe: () => Promise<FreshRead>;
  /** The account the poller resumption reads with; `null` = unavailable (an `accepted` write then stays unconfirmed). */
  account: AccountRef | null;
}

export type BeginOutcome = { kind: 'run'; handle: OperationHandle } | { kind: 'receipt'; receipt: Receipt };

/** One running attempt: the fence values it holds, the token it writes with, and its lease timer. */
export class OperationHandle {
  /** Ephemeral fresh observation after resuming the original ledger; never redefines durable request/kind. */
  resumeObservation?: FreshRead;
  /** Set when a lease renewal matched nothing (taken over, ended, or past `maxAgeAt`): the attempt stops at its next check. */
  lost = false;
  /** The attempt was ended on purpose (`op.attempt = 'none'`). */
  ended = false;
  done = false;
  private timer: ReturnType<typeof setInterval> | null = null;

  private readonly completionMonoDeadline: number;

  constructor(
    readonly ctx: OrgContext,
    readonly azure: AzureRef,
    /** The id as the organization's records spell it — the audit rows' `vmAzureId`. */
    readonly vmAzureId: string,
    readonly resumed: boolean,
    readonly session: LedgerSession,
    readonly token: LedgerToken,
    /** The operation as last read — refreshed by `OwnershipOperationsService.refresh`. */
    public op: OpRecord,
    private readonly clocks: LedgerClocks = SYSTEM_CLOCKS,
    started: { wall: number; mono: number } = { wall: clocks.wallNow(), mono: clocks.monoNow() },
  ) {
    // Capture before acquisition: slow database work must consume the attempt budget.
    this.completionMonoDeadline = started.mono + Math.min(OP_MAX_AGE_MS, Math.max(0, op.maxAgeAt.getTime() - started.wall));
    this.session.canStartWrite = () => !this.lost && !this.ended && !this.done && this.canComplete();
  }

  canComplete(): boolean {
    return this.clocks.wallNow() < this.op.maxAgeAt.getTime() && this.clocks.monoNow() < this.completionMonoDeadline;
  }

  get id(): string { return this.session.id; }
  get opId(): string { return this.op.id; }
  get phase(): OpPhase { return this.op.phase; }
  get request(): OpRequest { return this.op.request; }
  get kind(): OpRecord['kind'] { return this.op.kind; }
  get orgId(): string { return this.session.orgId; }
  get key(): FenceKey { return { id: this.session.id, orgId: this.session.orgId, opId: this.session.opId, attempt: this.session.attempt, step: this.session.step }; }

  startRenewal(tick: () => Promise<boolean>, everyMs: number): void {
    this.timer = setInterval(() => {
      tick().then((ok) => { if (!ok) this.lost = true; }, () => { /* a failed renewal is retried by the next tick; two missed ones leave the lease stale */ });
    }, everyMs);
    this.timer.unref?.();
  }
  stop(): void {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
  }
}

export interface FailurePolicy {
  /** The phases from which a proven-unwritten failure may take the `failed` edge (§13.6.1: "before claim-issued" / "before tag-issued"). */
  failablePhases: readonly OpPhase[];
  /** The failure audit fact (§13.6.5) — written in the same step as the compensation. */
  failureFact: (reason: string) => Omit<AuditDoc, '_id' | 'orgId' | 'createdAt'>;
  /** Settle the operation's billing admission `definitely-not-created` in the compensation step (adopt only). */
  settleAdmission?: { resourceId: string };
}

@Injectable()
export class OwnershipOperationsService {
  private readonly log = new Logger(OwnershipOperationsService.name);
  /** Overridable by tests: the two clocks of the issue-deadline rule (§13.4 step 2). */
  clocks: LedgerClocks = SYSTEM_CLOCKS;
  /** Overridable by tests. */
  renewEveryMs = RENEW_EVERY_MS;

  constructor(
    readonly repo: OwnershipRepo,
    private readonly mongo: MongoService,
    private readonly admissions: BillingAdmissionService,
    private readonly audit: MongoAuditRepo,
    private readonly disk: AzureDiskService,
  ) {}

  // ── errors the callers return to people ────────────────────────────────────────────────────────────────────────────

  conflict(code: 'ownership-op-in-progress' | 'ownership-op-other-kind' | 'ownership-write-unconfirmed' | 'ownership-account-unavailable', message: string, op: { id: string; request: OpRequest }, resolvableAt?: Date | null): ConflictException {
    return new ConflictException({
      statusCode: 409, message, code, operationId: op.id, request: op.request,
      ...(resolvableAt === undefined ? {} : { resolvableAt: resolvableAt ? resolvableAt.toISOString() : null }),
    });
  }
  unconfirmed(op: { id: string; request: OpRequest }, resolvableAt?: Date | null): ConflictException {
    return this.conflict('ownership-write-unconfirmed',
      resolvableAt
        ? `a change to this VM's tags is not yet confirmed — the app settles it from a fresh read after ${resolvableAt.toISOString()} (operation ${op.id})`
        : `a change to this VM's tags is not yet confirmed — retry shortly (operation ${op.id})`, op, resolvableAt ?? null);
  }

  // ── acceptance ─────────────────────────────────────────────────────────────────────────────────────────────────────

  /**
   * Accept a request and return the handle of the attempt that will run it (§13.6.1), or a finished operation's receipt.
   * Dispatch decides on the registry document alone, before anything about Azure is read; the legacy conversion and the
   * SETTLE resolution read the VM only when the document makes them necessary. Every refusal is an HTTP 409 carrying the
   * operation id, except another organization's document, which keeps today's answer and names nothing.
   */
  async begin(input: BeginInput): Promise<BeginOutcome> {
    const id = input.azure.resourceId.toLowerCase();
    const { ctx } = input;
    if (input.operationId !== undefined) {
      const receipt = await this.namedReceipt(input);
      if (receipt) return { kind: 'receipt', receipt };
    }
    this.assertInputScope(await this.repo.get(id), input);
    // collections, indexes and the billing root exist BEFORE any transaction opens (§13.5)
    await this.audit.prepare(ctx);
    await this.admissions.prepare(ctx.orgId);
    for (let n = 0; n < 4; n++) {
      this.assertInputScope(await this.repo.get(id), input);
      if (input.operationId !== undefined) {
        const rec = await this.namedReceipt(input);
        if (rec) return { kind: 'receipt', receipt: rec };
      }
      const started = { wall: this.clocks.wallNow(), mono: this.clocks.monoNow() };
      let r;
      try { r = await this.repo.begin({
        orgId: ctx.orgId, accountId: input.accountId, azure: { ...input.azure, resourceId: id }, request: input.request,
        opId: newOperationId(), attempt: `att-${newOperationId()}`, actor: input.actor, target: input.target, resumeOperationId: input.operationId,
      }); } catch (err) {
        if (err instanceof NamedOperationChangedError) continue;
        if (err instanceof OwnershipScopeMismatchError) throw new ConflictException('resume this operation through its original cloud account');
        throw err;
      }
      switch (r.action) {
        case 'started':
        case 'taken-over': {
          const handle = this.handleFor(ctx, input.vmAzureId, r.doc, r.action === 'taken-over', started);
          if (r.action === 'taken-over') {
            try { await this.resumeAcceptedPollers(handle, input.account); } catch (e) {
              await this.endAttempt(handle).catch(() => undefined); handle.stop(); throw e;
            }
            try { handle.resumeObservation = await input.observe(); } catch (e) {
              await this.endAttempt(handle).catch(() => undefined); handle.stop();
              this.log.warn(`ownership takeover read remains unavailable: ${safeAzureMessage(e)}`);
              throw this.conflict('ownership-account-unavailable', `the VM could not be read with the original cloud account to resume operation ${handle.opId}; retry when it can be read`, handle.op);
            }
          }
          return { kind: 'run', handle };
        }
        case 'refused-other-org':
          throw new ConflictException('this VM was already adopted by another organization');
        case 'in-progress':
          throw this.conflict('ownership-op-in-progress', `${requestWords(r.request)} is in progress for this VM (operation ${r.operationId})`, { id: r.operationId, request: r.request });
        case 'other-kind':
          throw this.conflict('ownership-op-other-kind', `an unfinished ${requestWords(r.heldRequest)} must be finished first (operation ${r.operationId}) — retry it, or ask an org-admin to abandon it`, { id: r.operationId, request: r.heldRequest });
        case 'unresolved-write': {
          const cur = await this.repo.get(id);
          if (!cur?.op || cur.orgId !== ctx.orgId) continue;
          this.assertInputScope(cur, input);
          const held = { id: cur.op.id, request: cur.op.request };
          if (cur.legacy) { await this.convertLegacy(cur, input); continue; }
          if (r.resolvableAt && r.resolvableAt.getTime() <= Date.now()) {
            if (await this.settleUnknown(cur, input)) continue;
          }
          throw this.unconfirmed(held, r.resolvableAt);
        }
      }
    }
    throw new ConflictException('the ownership record of this VM kept changing — retry shortly');
  }

  private assertInputScope(doc: ClaimView | null, input: BeginInput): void {
    if (doc?.orgId !== input.ctx.orgId || !doc.op) return;
    if (doc.accountId !== input.accountId) {
      throw new ConflictException('resume this operation through its original cloud account');
    }
  }

  /** Exact named replay, before any provider/credential work. Unknown names never create intent. */
  async namedReceipt(input: Pick<BeginInput, 'ctx' | 'accountId' | 'azure' | 'request' | 'operationId' | 'target'>): Promise<Receipt | null> {
    const { operationId } = input;
    if (!operationId || !/^[A-Za-z0-9_-]{1,80}$/.test(operationId)) throw new NotFoundException('ownership operation not found');
    const doc = await this.repo.get(input.azure.resourceId);
    const own = doc?.orgId === input.ctx.orgId && doc.accountId === input.accountId ? doc : null;
    const current = receiptFor(own, operationId);
    const archived = current ?? await this.repo.archivedReceipt(input.ctx.orgId, input.azure.resourceId, operationId);
    if (archived && (!('accountId' in archived) || archived.accountId === input.accountId) && archived.request === input.request
      && archived.mirrorId === input.target?.mirrorId) return archived;
    if (own?.op?.id === operationId && own.op.request === input.request && own.op.target.mirrorId === input.target?.mirrorId) return null;
    throw new NotFoundException('ownership operation not found');
  }

  async namedMirrorReceipt(ctx: OrgContext, mirrorId: string, operationId: string, request: OpRequest = 'readopt'): Promise<Receipt | null> {
    if (typeof operationId !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(operationId)) throw new NotFoundException('ownership operation not found');
    const doc = await this.repo.findByOperationId(ctx.orgId, operationId);
    const receipt = receiptFor(doc, operationId) ?? await this.repo.archivedMirrorReceipt(ctx.orgId, mirrorId, operationId, request);
    if (receipt?.request === request && receipt.mirrorId === mirrorId) return receipt;
    if (doc?.op?.id === operationId && doc.op.request === request && doc.op.target.mirrorId === mirrorId) return null;
    throw new NotFoundException('ownership operation not found');
  }

  private handleFor(ctx: OrgContext, vmAzureId: string, doc: ClaimView, resumed: boolean, started: { wall: number; mono: number }): OperationHandle {
    if (!doc.op) throw new Error('handleFor: the document carries no operation');
    const session = sessionOf(doc);
    const handle = new OperationHandle(ctx, doc.azure, vmAzureId, resumed, session, ledgerToken(this.repo, session, this.clocks), doc.op, this.clocks, started);
    handle.startRenewal(() => this.repo.renew({ id: session.id, orgId: session.orgId, opId: session.opId, attempt: session.attempt }), this.renewEveryMs);
    return handle;
  }

  /** Rule (b): a legacy document becomes the stored shape — `verified` when the tags are already ours, else `admitted`. */
  private async convertLegacy(doc: ClaimView, input: BeginInput): Promise<void> {
    let fresh: FreshRead;
    try { fresh = await input.observe(); } catch (e) {
      // the VM cannot be read, so the phase cannot be inferred: the legacy document stays as it is and the request is refused
      this.log.warn(`legacy ${doc._id}: the fresh read failed, the document stays unconverted: ${safeAzureMessage(e)}`);
      throw this.unconfirmed({ id: doc.op?.id ?? 'legacy', request: 'adopt' }, null);
    }
    const phase = fresh.observed === 'ours' ? 'verified' : 'admitted';
    const converted = await this.repo.convertLegacy(doc, { opId: newOperationId(), phase });
    if (converted) this.log.log(`legacy ${doc._id} converted to operation ${converted.op?.id} at phase ${phase} (fresh read: ${fresh.observed})`);
  }

  /**
   * D1 = SETTLE (§13.4): resolve every `unknown` / `issuing` write whose quiet window has passed to what a fresh read shows,
   * and leave a notification row (an audit fact — the activity feed is the notification feed). Returns true when something
   * was resolved. The window is enforced on the SERVER clock inside the fenced step, so an early or skewed call changes
   * nothing but the step counter. A VM that cannot be read after the window stays blocked — a failed read resolves nothing.
   */
  private async settleUnknown(doc: ClaimView, input: BeginInput, propagateReadFailure = false): Promise<boolean> {
    if (!doc.op) return false;
    let settled = 0;
    for (const w of doc.op.writes.filter(blocksTakeover)) {
      if (quietWindowEndsAt(w).getTime() > Date.now()) continue;
      let fresh: FreshRead;
      try { fresh = await input.observe(); } catch (e) {
        if (propagateReadFailure) throw e; // background status distinguishes failed reads from safe deferrals
        this.log.warn(`settle ${doc._id} #${w.seq}: the VM could not be read — the write stays unresolved: ${safeAzureMessage(e)}`);
        return settled > 0;
      }
      // Keep the identity that authorized the observation. A delayed read must never borrow
      // a successor operation's (or another organization's) current fence.
      const session = sessionOf(doc);
      try {
        await resolveUnknownAfterQuietWindow(this.repo, session, {
          seq: w.seq, freshRead: fresh,
          recordSettlement: async dbSession => {
            await this.audit.append(input.ctx, {
              actorUserId: input.actor, action: 'ownership-write-settled', vmAzureId: input.vmAzureId,
              detail: `a tag change that got no answer (${w.kind}, operation ${doc.op!.id}) was settled from a fresh read after its quiet window: Azure showed ${fresh.observed}`,
              providerEventId: `op:${doc.op!.id}:settled:${w.seq}`,
            }, dbSession);
          },
        });
      } catch (e) {
        if (e instanceof QuietWindowNotElapsedError || e instanceof OperationLostError || e instanceof LedgerResolveRefusedError) return settled > 0;
        throw e;
      }
      settled++;
    }
    return settled > 0;
  }

  /** Background D1 resolution only: no operation acquisition, phase advance, poller or Azure write. */
  async settleOnly(ctx: OrgContext, doc: ClaimView, observe: () => Promise<FreshRead>, vmAzureId = doc.azure.resourceId): Promise<boolean> {
    if (doc.orgId !== ctx.orgId || !doc.op || doc.legacy) return false;
    await this.audit.prepare(ctx);
    return this.settleUnknown(doc, {
      ctx, accountId: doc.accountId ?? '', azure: doc.azure, vmAzureId,
      request: doc.op.request, actor: 'system:ownership-settlement', observe, account: null,
    }, true);
  }

  /** Takeover step 2 (§13.6.6, rule a): resume every stored poller to its real outcome, recording the answer. */
  private async resumeAcceptedPollers(h: OperationHandle, account: AccountRef | null): Promise<void> {
    for (const w of h.op.writes.filter((x) => x.state === 'accepted')) {
      if (w.kind !== 'disk-tags' || !w.poller || !account) { await this.endAttempt(h); throw this.unconfirmed(h.op); }
      const rg = resourceGroupFromId(w.resourceId);
      const name = w.resourceId.split('/').pop() ?? '';
      let answer;
      try { answer = await this.disk.resumeDiskTagPoller(account, rg, name, w.poller); } catch (e) {
        if (e instanceof DiskTagPollPendingError) { await this.endAttempt(h); throw this.unconfirmed(h.op); }
        throw e;
      }
      await ticketFromEntry(this.repo, h.session, w, this.clocks).recordAnswer(answer);
    }
    if (h.op.writes.some((x) => x.state === 'accepted')) await this.refresh(h);
  }

  // ── fenced steps ───────────────────────────────────────────────────────────────────────────────────────────────────

  private assertAlive(h: OperationHandle): void {
    if (h.lost || h.ended || !h.canComplete()) throw new OperationLostError(h.key);
  }

  /** Re-read the document and refresh the handle's `op`; the fence values must still be ours. */
  async refresh(h: OperationHandle): Promise<OpRecord> {
    const d = await this.repo.get(h.id);
    if (!d?.op || d.orgId !== h.orgId || d.op.id !== h.session.opId || d.op.attempt !== h.session.attempt) throw new OperationLostError(h.key);
    h.op = d.op;
    h.session.step = d.op.step;
    return d.op;
  }

  /** The audit append as a protected write for a fenced step. */
  auditWrite(h: OperationHandle, entry: Omit<AuditDoc, '_id' | 'orgId' | 'createdAt'>): (s: ClientSession) => Promise<void> {
    return async (s) => { await this.audit.append(h.ctx, entry, s); };
  }

  /** Move to `phase` (and set any other fields) in one fenced step with an optional protected write in the same transaction. */
  async advance<T = void>(h: OperationHandle, phase: OpPhase, o: { set?: Record<string, unknown>; patch?: Partial<OpRecord>; write?: (s: ClientSession) => Promise<T> } = {}): Promise<T> {
    this.assertAlive(h);
    const out = await this.repo.fencedStep(h.key, { kind: 'step', requireUnexpiredAttempt: true, update: { $set: { 'op.phase': phase, ...(o.set ?? {}) } } }, o.write);
    h.session.step = out.step;
    h.op = { ...h.op, phase, ...(o.patch ?? {}) }; // `patch` mirrors what `set` stored, so the handle needs no re-read
    return out.result as T;
  }

  /** The terminal step: `confirmed` | `released`, with the receipt, the protected write, and the unresolved-write guard. */
  async terminal<T = void>(h: OperationHandle, to: 'confirmed' | 'released', outcome: string, write?: (s: ClientSession) => Promise<T>): Promise<T> {
    this.assertAlive(h);
    const out = await this.repo.terminal(h.key, to, outcome, write);
    h.done = true;
    h.stop();
    return out.result as T;
  }

  /** The `failed` edge (§13.6.1): restore `op.prior`, push the failure receipt, run the protected writes — one step. */
  async fail<T = void>(h: OperationHandle, reason: string, write?: (s: ClientSession) => Promise<T>): Promise<T> {
    this.assertAlive(h);
    const out = await this.repo.fail(h.key, reason, write);
    h.done = true;
    h.stop();
    return out.result as T;
  }

  /** End this attempt on purpose (`op.attempt = 'none'`): a takeover then needs no staleness wait (§13.4). */
  async endAttempt(h: OperationHandle): Promise<void> {
    if (h.ended || h.done) return;
    try {
      const out = await this.repo.fencedStep(h.key, { kind: 'step', update: { $set: { 'op.attempt': 'none' } } });
      h.session.step = out.step;
    } catch (e) {
      if (!(e instanceof OperationLostError)) throw e; // already taken over: nothing to end
    }
    h.ended = true;
    h.session.ended = true;
    h.stop();
  }

  /** Always call when the caller is done with the handle (success, failure, or a conflict): stops the renewal timer. */
  release(h: OperationHandle): void { h.stop(); }

  /** Admission reuse inside a fenced step's transaction (§13.8): the operation owns it by its deterministic id. */
  admitInStep(h: OperationHandle, resourceId: string): (s: ClientSession) => Promise<void> {
    return async (s) => { await this.admissions.admitOrReuse(h.orgId, 'adopt', resourceId, s); };
  }
  settleAdmissionInStep(h: OperationHandle, resourceId: string, outcome: 'managed' | 'definitely-not-created'): (s: ClientSession) => Promise<void> {
    return async (s) => { await this.admissions.finishResource(h.orgId, 'adopt', resourceId, outcome, s); };
  }
  discoveredInStep(h: OperationHandle, resourceId: string): (s: ClientSession) => Promise<void> {
    return async (s) => { await this.admissions.discovered(h.orgId, resourceId, undefined, s); };
  }

  // ── retries of a throttled write ───────────────────────────────────────────────────────────────────────────────────

  /**
   * Run an Azure ownership write; a THROTTLED refusal (408 / 429 — the request was not applied) is retried with a NEW
   * intent, `THROTTLE_TRIES` tries in all (planner rule c). The last refusal is rethrown, and it is a `rejected` entry:
   * no write landed, so the caller's failure policy takes the `failed` edge where its phase allows it.
   */
  async withThrottleRetry<T>(write: () => Promise<T>, tries: number = THROTTLE_TRIES): Promise<T> {
    for (let n = 1; ; n++) {
      try { return await write(); } catch (e) {
        if (!isThrottledRefusal(e) || n >= tries) throw e;
        this.log.warn(`ownership write throttled (try ${n}/${tries}) — retrying with a new intent`);
      }
    }
  }

  // ── what a thrown error means ──────────────────────────────────────────────────────────────────────────────────────

  /**
   * Decide the fate of an operation whose attempt hit `err`, from the LEDGER (never from a message), and rethrow what the
   * caller must see:
   *  · the operation was lost to another attempt → 409, nothing written;
   *  · a write has no answer / an accepted poller is still running → the attempt ends, 409 "not yet confirmed";
   *  · the deadline refused a send → the attempt ends, 409 "retry shortly";
   *  · no write can have landed and the phase is still failable → the `failed` edge (prior shape restored, failure fact
   *    written, admission settled) and the ORIGINAL error;
   *  · anything else → the operation stays `op` at its phase, the attempt ends (a retry resumes it at once), the original
   *    error is rethrown.
   */
  async settleFailure(h: OperationHandle, err: unknown, policy: FailurePolicy): Promise<never> {
    if (err instanceof OperationLostError || err instanceof LedgerReadBackError) {
      throw this.conflict('ownership-op-in-progress', `this ${requestWords(h.request)} was taken over by another attempt (operation ${h.opId}) — retry shortly`, { id: h.opId, request: h.request });
    }
    if (err instanceof UnresolvedWriteError) throw this.unconfirmed({ id: h.opId, request: h.request });
    if (isUnconfirmedWriteError(err)) {
      if (!h.session.ended) await this.endAttempt(h); // the ledger ended it for `unknown`; a pending poller ends here
      h.ended = true;
      await this.noteUnconfirmed(h).catch((e: unknown) => this.log.warn(`could not record the unconfirmed-write notification: ${safeAzureMessage(e)}`));
      throw this.unconfirmed({ id: h.opId, request: h.request });
    }
    if (err instanceof LedgerSendRefusedError) {
      await this.endAttempt(h);
      throw this.conflict('ownership-op-in-progress', `the write to Azure was not sent in time and nothing was applied — retry the ${requestWords(h.request)} (operation ${h.opId})`, { id: h.opId, request: h.request });
    }
    let op: OpRecord;
    try { op = await this.refresh(h); } catch (e) { if (e instanceof OperationLostError) throw err; throw e; }
    if (policy.failablePhases.includes(op.phase) && noWriteMayHaveLanded(op)) {
      const reason = `${err instanceof Error ? err.name : 'error'}: ${safeAzureMessage(err)}`.slice(0, 300);
      const writes: Array<(s: ClientSession) => Promise<void>> = [this.auditWrite(h, policy.failureFact(reason))];
      if (policy.settleAdmission) writes.push(this.settleAdmissionInStep(h, policy.settleAdmission.resourceId, 'definitely-not-created'));
      await this.fail(h, reason, async (s) => { for (const w of writes) await w(s); });
      throw err;
    }
    await this.endAttempt(h).catch((e: unknown) => this.log.warn(`could not end the attempt of ${h.opId}: ${safeAzureMessage(e)}`));
    throw err;
  }

  /** "An unknown write raises a notification" (§13.4): an audit fact in the organization's log. */
  private async noteUnconfirmed(h: OperationHandle): Promise<void> {
    await this.audit.append(h.ctx, {
      actorUserId: h.ctx.userId, action: 'ownership-write-unconfirmed', vmAzureId: h.vmAzureId,
      detail: `a tag change on this VM got no answer from Azure (${requestWords(h.request)}, operation ${h.opId}); its result is not yet confirmed`,
      providerEventId: `op:${h.opId}:unconfirmed:${h.op.attempt}`,
    });
  }

  // ── ledger inspection helpers ──────────────────────────────────────────────────────────────────────────────────────

  /** The entries of one kind on one resource, oldest first. */
  entriesFor(op: Pick<OpRecord, 'writes'>, kind: LedgerWrite['kind'], resourceId: string): LedgerWrite[] {
    const rid = resourceId.toLowerCase();
    return op.writes.filter((w) => w.kind === kind && w.resourceId.toLowerCase() === rid);
  }

  /** The acceptance outcomes that mean "nothing started" — exported for the admin service. */
  static isStart(a: Acceptance): boolean { return a.action === 'start' || a.action === 'takeover'; }

  /** True while an attempt of this document is alive (used by abandon). */
  static liveAttempt(doc: ClaimView, now: Date = new Date()): boolean { return !!doc.op && !attemptEnded(doc.op) && leaseIsLive(doc.op, now); }
}
