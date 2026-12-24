import { Injectable } from '@nestjs/common';
import type { ClientSession } from 'mongodb';
import { OrgStore } from '../org-store';
import type { OrgContext } from '../org.service';

/**
 * GRANT-1 W2 — one lease per express TARGET, so overlapping setups for the same target are rare and a SUPERSEDED
 * owner cannot complete.
 *
 * WHAT IT DOES NOT DO, stated because it is the tempting misreading: it cannot stop a request that already passed
 * its last check and is on its way to Azure (a paused owner can still dispatch after its lease expired). Overlap is
 * made HARMLESS elsewhere — deterministic identities and identical bodies for every write
 * (`express-arm.adapter.ts`), `created` recorded only from a 201 (`express-grant-writer.ts`) — and this lease makes
 * it RARE and decides who may complete.
 *
 * The EPOCH is the fence: every claim or takeover increments it, and completion conditionally updates the lease on
 * (owner, epoch) inside its transaction. A takeover changes the epoch, so the taken-over owner's completion fails;
 * because both write this document, Mongo lets exactly one commit first. The lease does NOT refuse an owner whose
 * lease merely expired with no takeover — nobody else has written, and a later claimant meets the account-generation
 * fence or the one-account-per-target check. (Whether that attempt can still complete is the ATTEMPT's business: the
 * recovery sweep moves an expired running attempt to `recovery-required`, completion then returns null, and
 * "Finish setup" reconciles it through a NEW linked attempt — a new Microsoft sign-in, existing roles read back and
 * only missing ones written — unchanged pre-GRANT-1 behaviour.)
 */
export interface ExpressTargetLeaseDoc {
  _id: string;
  orgId: string;
  attemptId: string;
  owner: string;
  epoch: number;
  version: number;
  leaseUntil: Date;
  released: boolean;
  updatedAt: Date;
}

export interface HeldTargetLease { key: string; owner: string; epoch: number }

/** Before a write: this setup's target lease ran out (no takeover). No further change was started. */
export class ExpressTargetLeaseExpired extends Error {
  constructor() {
    super('this setup ran out of time before its next Azure change; no further change was started');
    this.name = 'ExpressTargetLeaseExpired';
  }
}

/**
 * Another setup took over this target's lease after this one's expired (failure `taken-over`). Proves only the
 * TAKEOVER — the other setup may still fail or be cancelled — so the attempt stays resumable.
 */
export class ExpressTargetTakenOver extends Error {
  constructor() {
    super('another setup for this Azure target took over after this one ran out of time');
    this.name = 'ExpressTargetTakenOver';
  }
}

/**
 * Completion refused because a connection for this target is already SAVED, read inside the completion transaction
 * (failure `superseded`). Nothing is left to finish.
 */
export class ExpressTargetSuperseded extends Error {
  constructor() {
    super('a connection for this Azure target is already saved');
    this.name = 'ExpressTargetSuperseded';
  }
}

/**
 * The canonical target key: tenant, subscription and machine scope, lower-cased exactly as the account binding
 * compares them (`express-account-binding.ts`). Mixed-case spellings of one target therefore share ONE lease.
 */
export function expressTargetKey(tenantId: string, subscriptionId: string, scope: string): string {
  const scopeCanon = scope.trim().replace(/\/+$/, '').toLowerCase();
  return [tenantId.trim().toLowerCase(), subscriptionId.trim().toLowerCase(), scopeCanon].join('|');
}

@Injectable()
export class ExpressTargetLeaseRepo {
  constructor(private readonly store: OrgStore) {}
  private leases(orgId: string) { return this.store.for(orgId).collection<ExpressTargetLeaseDoc>('express_target_leases'); }

  /**
   * Take the lease for `key` if it is free, released or expired. Returns the held lease, or null when another live
   * owner holds it. A takeover of an expired lease increments the epoch, superseding the previous owner.
   */
  async claim(ctx: OrgContext, key: string, attemptId: string, owner: string, leaseUntil: Date): Promise<HeldTargetLease | null> {
    // Two passes at most: the insert's duplicate key can mean "held by a live owner" OR "released between our
    // conditional update and our insert" — the second pass tells them apart instead of reporting false contention.
    for (let pass = 0; pass < 2; pass++) {
      const now = new Date();
      const taken = await this.leases(ctx.orgId).findOneAndUpdate(
        { _id: key, orgId: ctx.orgId, $or: [{ released: true }, { leaseUntil: { $lte: now } }] } as never,
        [{ $set: { attemptId, owner, leaseUntil, released: false, updatedAt: now,
          epoch: { $add: [{ $ifNull: ['$epoch', 0] }, 1] }, version: { $add: [{ $ifNull: ['$version', 0] }, 1] } } }] as never,
        { returnDocument: 'after' },
      );
      if (taken) return { key, owner, epoch: taken.epoch };
      try {
        await this.leases(ctx.orgId).insertOne({ _id: key, orgId: ctx.orgId, attemptId, owner, epoch: 1, version: 1,
          leaseUntil, released: false, updatedAt: now });
        return { key, owner, epoch: 1 };
      } catch (err) {
        if ((err as { code?: unknown })?.code !== 11000) throw err;
        // The document exists; on the first pass it may have just been released — try the conditional update again.
      }
    }
    return null; // held by a live owner
  }

  /** Before every Azure write: still ours, same epoch, not released, not expired. */
  async assertHeld(ctx: OrgContext, lease: HeldTargetLease): Promise<void> {
    const doc = await this.leases(ctx.orgId).findOne({ _id: lease.key, orgId: ctx.orgId } as never);
    // A takeover (another owner or epoch) and a plain expiry are different failures with different saved reasons:
    // `taken-over` says another setup holds the target now; an expiry is this setup running out of time.
    if (!doc || doc.owner !== lease.owner || doc.epoch !== lease.epoch) throw new ExpressTargetTakenOver();
    if (doc.released || !(doc.leaseUntil.getTime() > Date.now())) throw new ExpressTargetLeaseExpired();
  }

  /**
   * Completion's authorisation point, INSIDE the completion transaction. A genuine change (released + version bump)
   * so a concurrent takeover conflicts with it. Matches on (owner, epoch) and NOT on expiry: an expired but
   * owner nobody took over may complete. Returns false when a takeover replaced this owner.
   */
  async releaseForCompletion(ctx: OrgContext, lease: HeldTargetLease, session: ClientSession): Promise<boolean> {
    const result = await this.leases(ctx.orgId).updateOne(
      { _id: lease.key, orgId: ctx.orgId, owner: lease.owner, epoch: lease.epoch, released: false } as never,
      { $set: { released: true, updatedAt: new Date() }, $inc: { version: 1 } } as never,
      { session },
    );
    return result.matchedCount === 1;
  }

  /** After a failed or released attempt, so a retry or another setup can claim without waiting for expiry. */
  async releaseQuietly(ctx: OrgContext, lease: HeldTargetLease): Promise<void> {
    await this.leases(ctx.orgId).updateOne(
      { _id: lease.key, orgId: ctx.orgId, owner: lease.owner, epoch: lease.epoch, released: false } as never,
      { $set: { released: true, updatedAt: new Date() }, $inc: { version: 1 } } as never,
    );
  }
}
