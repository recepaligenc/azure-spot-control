import { BadRequestException, ForbiddenException, HttpException, HttpStatus, Injectable } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import type { ClientSession } from 'mongodb';
import { MongoService } from '../mongo/mongo.service';
import { OrgService, type MembershipDoc } from '../org/org.service';
import { OrgStore } from '../org/org-store';
import { BillingService } from './billing.service';
import { smallestTierFor } from './plans';
import { BillingAdmissionService } from './billing-admission.service';
import { BillingAdmissionRepo, type ManagedAdmission } from './billing-admission.repo';

/** A 402 Payment Required carrying the limit + the tier to upgrade to (drives the UI upgrade prompt). */
export function planLimitError(kind: 'servers' | 'users', limit: number, current: number, upgradeTo: string | null): HttpException {
  return new HttpException(
    { code: 'PLAN_LIMIT', resource: kind, message: `${kind} limit reached (${limit}); upgrade to add more`, limit, current, upgradeTo },
    HttpStatus.PAYMENT_REQUIRED,
  );
}

/**
 * Enforces plan entitlements (DOMAIN-BILLING.md §3). The billing subject is the ROOT org, so counts aggregate
 * over the whole subtree and the entitlement is the root's. Fails closed: read errors propagate (never silently
 * grant); a past_due/read-only subscription blocks growth (403) even under the cap.
 */
@Injectable()
export class EntitlementService {
  constructor(
    private readonly billing: BillingService,
    private readonly orgs: OrgService,
    private readonly mongo: MongoService,
    private readonly orgStore: OrgStore,
    private readonly admissions: BillingAdmissionService = new BillingAdmissionService(new BillingAdmissionRepo(mongo), billing, orgs, orgStore),
  ) {}

  /** Distinct active member count across the billing root's subtree (DOMAIN-BILLING.md §2a). */
  async countMembers(orgId: string): Promise<number> {
    const rootId = await this.billing.billingRootId(orgId);
    const subtree = await this.orgs.subtreeIds(rootId);
    const memberships = await this.mongo.registryCollection<{ userId: string }>('memberships').find({ orgId: { $in: subtree } }).toArray();
    return new Set(memberships.map((m) => m.userId)).size; // a user in N sub-orgs counts once
  }

  /**
   * Has this billing root's subtree EVER used the product? (owner decision D17, 2026-09-24 — the refund rule.)
   *
   * "Used" is having had a managed box. Read from BOTH the live box records AND the audit log, because the two
   * answer different halves: a box that exists is current use, and a box that was created and then DELETED leaves
   * no `vms` row at all. Without the audit half, "delete every box, then ask for a refund" would be a working
   * strategy — and a refund rule keyed on usage must not reward the one action that erases the evidence.
   *
   * Explicit managed-operation evidence is persisted as a monotonic billing-root fact. Observe-only events
   * do not count. Pending writes or unknown historical evidence hold the refund instead of guessing unused.
   * The final cancellation claim and every managed admission share the same durable transaction boundary.
   * Read failures propagate; unavailable storage must never authorize a refund.
   */
  async hasEverUsedService(orgId: string): Promise<boolean> {
    const usage = await this.admissions.managedUsage(orgId);
    if (usage === 'pending' || usage === 'unknown') throw new HttpException({ code: 'BILLING_ADMISSION_HOLD', reason: `usage-${usage}`,
      message: 'Managed use is pending or historical evidence is incomplete — resolve it before an unused refund.' }, HttpStatus.CONFLICT);
    return usage === 'used';
  }

  claimUnusedCancellation(orgId: string, subscriptionId: string, operationId: string) {
    return this.admissions.claimUnusedCancellation(orgId, subscriptionId, operationId);
  }
  cancellationOutcome(orgId: string, subscriptionId: string, outcome: 'canceled' | 'indeterminate' | 'definitely-active', operationId?: string) {
    return this.admissions.cancellationOutcome(orgId, subscriptionId, outcome, operationId);
  }
  finishServerAdmission(orgId: string, id: string, outcome: 'managed' | 'definitely-not-created', kind: ManagedAdmission['kind'] = 'create') {
    return this.admissions.finishResource(orgId, kind, id, outcome);
  }

  /** Managed spot-server count across the billing root's subtree — the spotOrg-gated mirror per org (§2a). */
  async countServers(orgId: string): Promise<number> {
    const rootId = await this.billing.billingRootId(orgId);
    const subtree = await this.orgs.subtreeIds(rootId);
    let total = 0;
    for (const oid of subtree) {
      total += await this.orgStore.for(oid).collection('vms').countDocuments({});
    }
    return total;
  }

  /** Throw 402 if adding `add` of `kind` (currently `current`) would exceed the root's plan; 403 if read-only. */
  async assertWithinLimit(orgId: string, kind: 'servers' | 'users', current: number, add = 1): Promise<void> {
    const access = await this.billing.resolveAccess(orgId);
    if (!access.canGrow) {
      throw new ForbiddenException('subscription is past due — resolve billing before adding resources');
    }
    const limit = kind === 'servers' ? access.entitlement.maxServers : access.entitlement.maxUsers;
    if (current + add > limit) {
      // suggest the smallest tier that would fit the attempted usage on the over-limit dimension
      const target = kind === 'servers' ? smallestTierFor(current + add, 0) : smallestTierFor(0, current + add);
      throw planLimitError(kind, limit, current, target);
    }
  }

  /**
   * ATOMICALLY add a user to an org under the plan's user cap (closes the count→insert TOCTOU, codex). All of
   * already-member check, distinct-seat check, cap enforcement, and the membership insert run in ONE transaction,
   * serialized per billing root by a shared lock-doc ($inc → write conflict → retry), so two concurrent invites
   * can't both pass the cap. Honors the distinct-user model: a user already seated ANYWHERE in the subtree does
   * NOT consume a new seat (so adding them to another sub-org is allowed even at the cap). Throws 400 already-member,
   * 402 PLAN_LIMIT, 403 read-only.
   */
  async addUserWithLimit(orgId: string, userId: string, role: string): Promise<void> {
    const access = await this.billing.resolveAccess(orgId);
    if (!access.canGrow) throw new ForbiddenException('subscription is past due — resolve billing before adding members');
    const limit = access.entitlement.maxUsers;
    const rootId = await this.billing.billingRootId(orgId);

    await this.mongo.withTransaction(async (session: ClientSession) => {
      const memberships = this.mongo.registryCollection<MembershipDoc>('memberships');
      // serialize concurrent seat reservations for this billing root (shared-doc write conflict → auto-retry)
      await this.mongo.registryCollection<{ _id: string; seq: number }>('org_seat_locks').updateOne({ _id: rootId }, { $inc: { seq: 1 } }, { upsert: true, session });
      // compute the subtree INSIDE the txn after the lock, so a concurrently-created sub-org can't be missed (codex)
      const subtree = await this.orgs.subtreeIds(rootId, session);

      if (await memberships.findOne({ userId, orgId }, { session })) throw new BadRequestException('user is already a member of this org');

      const seatedInSubtree = await memberships.findOne({ userId, orgId: { $in: subtree } }, { session });
      if (!seatedInSubtree) {
        // a NEW distinct user consumes a seat — enforce the cap against the live distinct count
        const members = await memberships.find({ orgId: { $in: subtree } }, { session }).toArray();
        const distinct = new Set(members.map((m) => m.userId)).size;
        if (distinct + 1 > limit) throw planLimitError('users', limit, distinct, smallestTierFor(0, distinct + 1));
      }
      await memberships.insertOne({ _id: 'm' + randomBytes(12).toString('hex'), userId, orgId, role, createdAt: new Date() } as MembershipDoc, { session });
    });
  }

  /**
   * Gate a server create/adopt/clone against the plan's server cap (counts the subtree's current managed servers).
   * Non-atomic pre-check (for the UI / a fast 402); the WRITE path uses reserveServerSlot for atomicity.
   */
  async assertCanAddServer(orgId: string): Promise<void> {
    await this.assertWithinLimit(orgId, 'servers', await this.countServers(orgId));
  }

  /**
   * ATOMICALLY reserve a server slot under the plan cap, inserting `pendingDoc` into the org's vms collection as
   * the reservation (closes the create TOCTOU, mirrors addUserWithLimit). The reservation COUNTS toward the cap,
   * so two concurrent creates can't both pass; the lock-doc ($inc) serializes per billing root. The caller then
   * provisions Azure and confirms/cancels the reservation. Throws 402 PLAN_LIMIT / 403 read-only.
   */
  async reserveServerSlot(orgId: string, pendingDoc: Record<string, unknown> & { _id: string }, kind: 'create' | 'clone' = 'create'): Promise<void> {
    const rootId = await this.billing.billingRootId(orgId);
    await this.admissions.prepare(orgId);

    await this.mongo.withTransaction(async (session: ClientSession) => {
      await this.admissions.admit(orgId, kind, pendingDoc._id, session, rootId);
      // Read the entitlement AFTER acquiring the shared boundary. A request queued behind a completed
      // cancellation must see the now-Free mirror, never a paid cap cached before that cancellation.
      const access = await this.billing.resolveAccess(orgId);
      if (!access.canGrow) throw new ForbiddenException('subscription is past due — resolve billing before adding servers');
      const limit = access.entitlement.maxServers;
      await this.mongo.registryCollection<{ _id: string; seq: number }>('org_seat_locks').updateOne({ _id: `${rootId}:servers` }, { $inc: { seq: 1 } }, { upsert: true, session });
      const subtree = await this.orgs.subtreeIds(rootId, session); // inside the txn after the lock (codex)
      let count = 0;
      for (const oid of subtree) count += await this.orgStore.for(oid).collection('vms').countDocuments({}, { session });
      if (count + 1 > limit) throw planLimitError('servers', limit, count, smallestTierFor(count + 1, 0));
      const repo = this.orgStore.for(orgId);
      /**
       * THE RESERVATION WRITES ITS ACCOUNT, so it cannot race that account's removal (2026-09-19).
       *
       * Removing an account now deletes the box records that exist through it, and refuses while a create is in
       * flight. That refusal is only safe if a create cannot START in the same instant: the caller checked the
       * account exists before calling here, but that check was outside this transaction. Writing the account
       * document here — and the removal deletes that same document — makes the two conflict, so one retries: either
       * this reservation commits first and the removal sees it and refuses, or the account is already gone and this
       * matches nothing and refuses the create instead. Both callers (create and clone) pass an `accountId`.
       */
      const accountId = typeof pendingDoc.accountId === 'string' ? pendingDoc.accountId : null;
      if (accountId !== null) {
        const touched = await repo.collection('accounts')
          .updateOne({ _id: accountId } as never, { $inc: { createLockSeq: 1 } } as never, { session });
        if (touched.matchedCount !== 1) throw new BadRequestException('no such account in this organization');
      }
      await repo.collection('vms').insertOne(repo.stamp(pendingDoc) as never, { session });
    });
  }
}
