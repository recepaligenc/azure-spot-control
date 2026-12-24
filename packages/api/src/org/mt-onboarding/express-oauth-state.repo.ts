import { Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import type { Document } from 'mongodb';
import { MongoService } from '../../mongo/mongo.service';
import { CONNECT_LIMITS } from './connect-time-limits';

/**
 * The lookup that lets a SESSION-LESS OAuth callback find the attempt it belongs to.
 *
 * WHY IT HAS TO EXIST. Entra returns the customer's browser to us cross-site: no cookie, no session, no active org.
 * Every attempt lives in a PER-ORG collection, so without this there is nothing to look in — the callback would
 * know a `state` and have no way to turn it into an attempt. The bind flow solved the same problem the same way
 * (`findByStateNonce`), which is the shape being followed here rather than invented.
 *
 * WHY IT IS A GLOBAL COLLECTION, and why that is not a tenancy hole. It holds no customer data — a state digest,
 * an org id, an attempt id — and it is never read by anything tenant-facing. It is a routing table, and it MUST be
 * global precisely because the caller has not been placed in an org yet. That is why it is absent from the
 * company-scoped shared-collection gate: an `orgId` filter here would be meaningless, since resolving the org is
 * the whole job.
 *
 * ONLY THE DIGEST IS STORED. The `state` is a bearer value: whoever holds it can present a callback. Storing it
 * whole would mean a database read, a backup, or a log line hands someone the ability to complete another
 * customer's onboarding — the same reasoning that keeps the handoff link hashed.
 */
/**
 * The round trips express makes to Microsoft. Named as one type rather than repeated as a union in four
 * signatures: adding the authorization-code leg meant touching every one of them, and a union spelled out in
 * several places is a list that eventually disagrees with itself.
 *
 *  · `signin`  — learn which directory the customer administers (an identity token, nothing more).
 *  · `consent` — the administrator approves the product for that directory.
 *  · `code`    — the authorization-code exchange that yields the tokens we take into custody.
 */
export type ExpressLeg = 'signin' | 'consent' | 'code';

export interface ExpressOAuthStateDoc extends Document {
  _id: string; // sha256(state) — never the state itself
  orgId: string;
  attemptId: string;
  /** Which leg issued it. A sign-in state must not be spendable on the consent callback, or the reverse. */
  kind: ExpressLeg;
  expiresAt: Date;
  consumedAt: Date | null;
  bindingHash?: string;
  generation?: number;
}

export const STATE_COLLECTION = 'express_oauth_states';

/** Matches the per-leg TTLs; the row is a routing entry, not a record worth keeping after the flow. */
export const OAUTH_STATE_TTL_MS = CONNECT_LIMITS.oauthStateRowMs;

export const stateDigest = (state: string): string => createHash('sha256').update(state).digest('hex');

@Injectable()
export class ExpressOAuthStateRepo {
  private indexed = false;

  constructor(private readonly mongo: MongoService) {}

  private coll() {
    return this.mongo.registryCollection<ExpressOAuthStateDoc>(STATE_COLLECTION);
  }

  async issue(input: { state: string; orgId: string; attemptId: string; kind: ExpressLeg; bindingHash?: string; generation?: number }): Promise<void> {
    await this.ensureIndexes();
    await this.coll().insertOne({
      _id: stateDigest(input.state),
      orgId: input.orgId,
      attemptId: input.attemptId,
      kind: input.kind,
      bindingHash: input.bindingHash,
      generation: input.generation,
      expiresAt: new Date(Date.now() + OAUTH_STATE_TTL_MS),
      consumedAt: null,
    } as never);
  }

  /**
   * Resolve a callback's state to its attempt, and SPEND it in the same operation.
   *
   * The conditional update is the fence: two callbacks arriving together — a customer double-clicking, or a replay
   * racing the real one — would both pass a read-then-write check and both proceed. Exactly one wins here. The
   * per-attempt state check still runs afterwards; this only decides which caller gets to try.
   */
  async consume(state: string, kind: ExpressLeg, bindingHash?: string): Promise<{ orgId: string; attemptId: string; generation?: number } | null> {
    const res = await this.coll().findOneAndUpdate(
      { _id: stateDigest(state), kind, bindingHash: bindingHash ?? { $exists: false }, consumedAt: null, expiresAt: { $gt: new Date() } } as never,
      { $set: { consumedAt: new Date() } } as never,
      { returnDocument: 'after' },
    );
    const doc = res as unknown as ExpressOAuthStateDoc | null;
    return doc ? { orgId: doc.orgId, attemptId: doc.attemptId, generation: doc.generation } : null;
  }

  private async ensureIndexes(): Promise<void> {
    if (this.indexed) return;
    // Expire the rows rather than relying on a prune job: this table grows with attempts, including attempts an
    // outsider can start, so an unbounded one is a disk-exhaustion vector.
    await this.coll().createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
    this.indexed = true;
  }
}
