import { Injectable, Optional } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { MongoService } from '../../mongo/mongo.service';
import { stateDigest } from './express-oauth-state.repo';
import type { Document } from 'mongodb';
import type { OrgContext } from '../org.service';
import { OrgScopedRepo } from '../repos/org-scoped-repo';
import { OrgStore, type TenantCollection } from '../org-store';
import { checkHandoff, consumeHandoff, issueHandoff, type HandoffCheck, type HandoffRecord } from './express-handoff';
import { CONNECT_LIMITS } from './connect-time-limits';

interface HandoffDoc extends Document, HandoffRecord {
  _id: string;
}

/**
 * Persistence for the express-connect handoff link.
 *
 * The pure logic (`express-handoff.ts`) decides whether a token may be used; this stores the record. Two properties
 * are the whole reason this is a repo rather than a map:
 *
 *  · PER-ORG PHYSICAL ISOLATION. `OrgScopedRepo` binds every query to `o_<orgId>_express_handoffs`, so a handoff
 *    can only ever be found inside the org that issued it. A shared collection with an `orgId` field would make
 *    cross-tenant retrieval one forgotten filter away.
 *  · SINGLE-USE THAT SURVIVES A RACE. Consumption is a CONDITIONAL update, not read-then-write. Two admins opening
 *    the same emailed link concurrently would both pass a read-based check and both proceed; the compare-and-set
 *    below lets exactly one win. The link is a bearer credential in the wild, so "unlikely" is not a design.
 */
@Injectable()
export class ExpressHandoffRepo extends OrgScopedRepo<HandoffDoc> {
  /**
   * EXPLICIT constructor so NestJS DI sees the parameter.
   *
   * A subclass that declares no constructor emits no `design:paramtypes`, so Nest builds it with NO arguments and
   * the base's `orgStore` silently becomes `undefined` — every call then dies on `this.orgStore.…`. Nothing catches
   * this until the class is actually resolved from a module, which is why it lay dormant here: the repo existed but
   * was wired into no module, so it had never once been constructed. `MongoAuditRepo` carries the same note for the
   * same reason.
   */
  constructor(orgStore: OrgStore, @Optional() private readonly mongo?: MongoService) { super(orgStore); }

  protected readonly collectionName: TenantCollection = 'express_handoffs';

  async createGuestSession(orgId: string, attemptId: string): Promise<string> {
    if (!this.mongo) throw new Error('handoff guest session storage is unavailable');
    const sessions = this.mongo.registryCollection<ExpressGuestSession>('express_guest_sessions');
    await sessions.createIndex({expiresAt:1},{expireAfterSeconds:0});
    const raw = randomBytes(32).toString('base64url');
    await sessions.insertOne({_id:stateDigest(raw),orgId,attemptId,expiresAt:new Date(Date.now()+CONNECT_LIMITS.guestSessionMs),revokedAt:null});
    return raw;
  }

  async guestSession(raw: string): Promise<ExpressGuestSession|null> {
    if (!this.mongo || !/^[A-Za-z0-9_-]{43}$/.test(raw)) return null;
    return this.mongo.registryCollection<ExpressGuestSession>('express_guest_sessions')
      .findOne({_id:stateDigest(raw),expiresAt:{$gt:new Date()},revokedAt:null});
  }

  async revokeGuestSessions(orgId: string, attemptId: string): Promise<void> {
    await this.mongo?.registryCollection<ExpressGuestSession>('express_guest_sessions')
      .updateMany({orgId,attemptId,revokedAt:null},{$set:{revokedAt:new Date()}});
  }

  /** Mint and store a handoff. Returns the raw token ONCE — it is never persisted and cannot be recovered. */
  async issue(
    ctx: OrgContext,
    input: { handoffId: string; accountId: string; attemptId: string },
    nowMs = Date.now(),
  ): Promise<{ rawToken: string; expiresAt: string }> {
    await this.ensureProvisioned(ctx);
    const { record, rawToken } = issueHandoff({ ...input, orgId: ctx.orgId }, nowMs);
    await this.coll(ctx).insertOne({ ...record, _id: record.handoffId } as never);
    return { rawToken, expiresAt: record.expiresAt };
  }

  /** Read-only validation — for showing the resume page without spending the link. */
  async check(ctx: OrgContext, handoffId: string, rawToken: string, accountId: string, nowMs = Date.now()): Promise<HandoffCheck> {
    const doc = (await this.coll(ctx).findOne({ _id: handoffId } as never)) as HandoffDoc | null;
    return checkHandoff(doc, rawToken, { orgId: ctx.orgId, accountId }, nowMs);
  }

  /**
   * Validate AND consume, atomically.
   *
   * The `consumedAt: null` in the filter is the fence: it is what makes a concurrent second attempt lose rather
   * than also succeed. Validating first and updating after would leave exactly the window two admins clicking the
   * same link would hit — and since a handoff authorises nothing by itself, the cost of getting this wrong is not
   * privilege escalation but a confusing double-run of the grant flow, which is still a defect worth closing here
   * rather than explaining later.
   */
  async consume(
    ctx: OrgContext,
    handoffId: string,
    rawToken: string,
    accountId: string,
    nowMs = Date.now(),
  ): Promise<HandoffCheck> {
    const doc = (await this.coll(ctx).findOne({ _id: handoffId } as never)) as HandoffDoc | null;
    const verdict = checkHandoff(doc, rawToken, { orgId: ctx.orgId, accountId }, nowMs);
    if (!verdict.ok || !doc) return verdict;

    const consumed = consumeHandoff(doc, nowMs);
    const res = await this.coll(ctx).updateOne(
      { _id: handoffId, consumedAt: null } as never,
      { $set: { consumedAt: consumed.consumedAt } } as never,
    );
    // Lost the race: another caller consumed it between our read and this write. Reported as already-consumed,
    // which is the truth, rather than as success.
    if (res.matchedCount !== 1) return { ok: false, reason: 'already-consumed' };
    return { ok: true };
  }
}

export interface ExpressGuestSession extends Document {
  _id: string; orgId: string; attemptId: string; expiresAt: Date; revokedAt: Date|null;
}
