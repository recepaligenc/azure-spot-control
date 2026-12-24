import { Inject, Injectable } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import type { Document } from 'mongodb';
import type { OrgContext } from '../org/org.service';
import { WAKE_STORE, type WakeStore, type DefaultWakeStore } from './wake-store';
import {
  ACTIVE_WAKE_STATES,
  type SpotBlockClass,
  type WakeSource,
  type WakeState,
} from '../../../contracts/src/m6-activator';

/**
 * Per-org wake bookkeeping (o_<orgId>_wake_intents) — design §2. STRICTLY control-plane bookkeeping/correlation
 * of an in-flight wake (dedupe, interstitial state, expiry, UI status); it is NOT a source of power-intent (the
 * box's `manualOverride` tag is). The reconciler NEVER reads this collection. Dedupe = a unique PARTIAL index on
 * `dedupeKey` over the ACTIVE states (one open wake per box, §4.1) provisioned by the WakeStore.
 *
 * All access routes through the WakeStore choke point (the isolation boundary; the collection name carries the
 * org id, fail-closed without one) — mirroring OrgStore exactly, per the mt-idle seam convention.
 */
export interface WakeIntentDoc extends Document {
  _id: string;
  orgId: string; // defense-in-depth stamp (§4.5); the collection name is the real boundary
  boxAzureId: string; // the box's azureId — the cache identity (codex B2)
  accountId: string;
  dedupeKey: string; // `<orgId>:<boxAzureId>` — the §4.1 one-open-wake key
  actionId: string; // the override-write stamp this wake set (the §2.1 CAS token)
  wakeRequestId: string; // the wake's own id, for offline-replay dedupe (§4)
  state: WakeState;
  blockClass: SpotBlockClass | null; // canonical spot class (§2.2) — null unless state==='blocked'
  requestedAt: Date;
  requestedBy: string; // userId · `activator:<accountId>` · `system`
  source: WakeSource; // the ingress provenance (§2.1)
  expiresAt: Date | null; // idle/expiry returns the override to zero
  lastTransitionAt: Date;
  correlationId: string;
  host: string;
  joinedRequestCount: number; // dedupe join tally
}

/** A new wake-request id (offline-replay dedupe key, §4). */
export function newWakeRequestId(): string {
  return 'w' + randomBytes(12).toString('hex');
}
/** A fresh override-write stamp (the §2.1 actionId CAS token) — a new value on EVERY override-tag write. */
export function newActionId(): string {
  return 'k' + randomBytes(12).toString('hex');
}

@Injectable()
export class WakeIntentsRepo {
  constructor(@Inject(WAKE_STORE) private readonly store: WakeStore) {}

  private coll(ctx: OrgContext) {
    return this.store.for(ctx.orgId).collection<WakeIntentDoc>('wake_intents');
  }
  private async ensureProvisioned(ctx: OrgContext): Promise<void> {
    await (this.store as DefaultWakeStore).ensureProvisioned?.(ctx.orgId);
  }

  /** The current OPEN wake for a box (the §4.1 active set), or null. The reconciler never calls this. */
  async findOpenByDedupeKey(ctx: OrgContext, dedupeKey: string): Promise<WakeIntentDoc | null> {
    return this.coll(ctx).findOne({ dedupeKey, state: { $in: ACTIVE_WAKE_STATES } } as never) as Promise<WakeIntentDoc | null>;
  }

  /**
   * Insert a NEW `requested` wake — the dedupe winner. RELIES on the unique partial index to make the second
   * concurrent inserter fail (E11000) → the caller catches it and JOINS the existing open wake. Returns the doc.
   */
  async insertRequested(
    ctx: OrgContext,
    data: Omit<WakeIntentDoc, '_id' | 'orgId' | 'state' | 'blockClass' | 'requestedAt' | 'lastTransitionAt' | 'joinedRequestCount'>,
  ): Promise<WakeIntentDoc> {
    await this.ensureProvisioned(ctx); // unique partial index must exist BEFORE the dedupe insert race
    const now = new Date();
    const doc = this.store.for(ctx.orgId).stamp({
      _id: 'i' + randomBytes(12).toString('hex'),
      state: 'requested' as WakeState,
      blockClass: null,
      requestedAt: now,
      lastTransitionAt: now,
      joinedRequestCount: 0,
      ...data,
    }) as WakeIntentDoc;
    await this.coll(ctx).insertOne(doc as never);
    return doc;
  }

  /** Advance a wake's state (+ optional blockClass/actionId/expiresAt) — a targeted $set, never a full doc. */
  async transition(
    ctx: OrgContext,
    id: string,
    patch: { state: WakeState; blockClass?: SpotBlockClass | null; actionId?: string; expiresAt?: Date | null },
  ): Promise<void> {
    const set: Record<string, unknown> = { state: patch.state, lastTransitionAt: new Date() };
    if (patch.blockClass !== undefined) set.blockClass = patch.blockClass;
    if (patch.actionId !== undefined) set.actionId = patch.actionId;
    if (patch.expiresAt !== undefined) set.expiresAt = patch.expiresAt;
    await this.coll(ctx).updateOne({ _id: id } as never, { $set: set } as never);
  }

  /** Atomically bump the dedupe join tally on the open wake (a joiner attached). */
  async incrementJoin(ctx: OrgContext, id: string): Promise<void> {
    await this.coll(ctx).updateOne({ _id: id } as never, { $inc: { joinedRequestCount: 1 }, $set: { lastTransitionAt: new Date() } } as never);
  }

  /** Open wakes whose TTL has elapsed (the WakeExpiryService timer input) — scoped to the org's own collection. */
  async listExpired(ctx: OrgContext, nowMs: number): Promise<WakeIntentDoc[]> {
    return this.coll(ctx)
      .find({ state: { $in: ACTIVE_WAKE_STATES }, expiresAt: { $lte: new Date(nowMs) } } as never)
      .toArray() as Promise<WakeIntentDoc[]>;
  }

  /** Find a wake by its offline-replay key (idempotent fold of a replayed offline record, §4.2). */
  async findByWakeRequestId(ctx: OrgContext, wakeRequestId: string): Promise<WakeIntentDoc | null> {
    return this.coll(ctx).findOne({ wakeRequestId } as never) as Promise<WakeIntentDoc | null>;
  }

  /**
   * The narrow M11 READ seam (design §1/§2): the org's wake timing facts requested in/after `sinceMs` — the
   * wake-latency/success source (NOT audit; only this collection carries the correlationId + request→ready
   * timestamps). Read-only, org-scoped (the WakeStore collection name is the tenant boundary). Returns the raw
   * docs; the pure `summarizeMetrics` derives p50/p95 + the per-class success counts (excludes non-ready from
   * latency). M11 never reaches a collection handle — only this published method.
   */
  async listForWindow(ctx: OrgContext, sinceMs: number): Promise<WakeIntentDoc[]> {
    return this.coll(ctx)
      .find({ requestedAt: { $gte: new Date(sinceMs) } } as never)
      .sort({ requestedAt: 1 } as never)
      .toArray() as Promise<WakeIntentDoc[]>;
  }
}
