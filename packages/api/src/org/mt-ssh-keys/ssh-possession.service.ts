import { BadRequestException, ForbiddenException, HttpException, Injectable, NotFoundException } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import type { ClientSession, Collection, Document } from 'mongodb';
import { MongoService } from '../../mongo/mongo.service';
import { OrgStore } from '../org-store';
import type { OrgContext } from '../org.service';
import { IngestRateLimiter } from '../../mt-events/ingest-rate-limiter';
import { verifySshSig, verificationUnavailableReason } from './ssh-sig';
import {
  SSH_CHALLENGE_TTL_MS, SSH_POSSESSION_NAMESPACE, SSH_POSSESSION_PAYLOAD_PREFIX, SSH_SIGNATURE_MAX_LEN,
  type SavedSshKeyV1, type SshKeyScopeV1, type SshVerifyChallengeV1,
} from '../../../../contracts/src/m13-ssh-keys';

/**
 * W2 possession challenges (design 2026-07-19 rev 5). Advisory verification — never a gate.
 * Storage topology (codex R4-B2): GLOBAL registry collections `ssh_verify_challenges` + `ssh_verify_slots`
 * with the tenant carried IN rows/subjects; key rows stay where M13 put them (personal global registry /
 * per-org tenant collection). Issuance, verify-success, clear and key-delete cascade are each ONE Mongo
 * transaction (codex R2-B2/R3-B1/R4-B1) — see each method.
 * AuthZ (codex R2-B5): personal keys → the owner; org keys → org-admin for issue/complete/clear.
 */
export interface ChallengeDoc extends Document {
  _id: string; // challengeId — unique by construction
  scope: SshKeyScopeV1;
  orgId: string; // '-' for personal scope
  keyId: string;
  userId: string;
  fingerprint: string;
  nonce: string;
  payloadToken: string;
  createdAt: Date;
  expiresAt: Date;
  usedAt: Date | null;
}
interface SlotDoc extends Document {
  _id: string; // fully-qualified subject (codex R4-B2)
  active: Array<{ challengeId: string; expiresAt: Date }>;
}
interface KeyDoc extends Document {
  _id: string;
  scope: SshKeyScopeV1;
  ownerId?: string;
  label: string;
  publicKey: string;
  fingerprint: string;
  createdAt: Date;
  verification?: { verifiedAt: Date; verifiedBy: { userId: string; displayNameSnapshot: string } };
}

export const CHALLENGES_COLLECTION = 'ssh_verify_challenges';
export const SLOTS_COLLECTION = 'ssh_verify_slots';
const KEY_CAP = 3; // outstanding challenges per key
const USER_CAP = 10; // outstanding challenges per user, GLOBAL across orgs (codex R4-B2)
const PERSONAL_REGISTRY = 'user_ssh_keys';

class CapReached extends Error {}
class KeyVanished extends Error {}

const b64urlJson = (o: unknown): string => Buffer.from(JSON.stringify(o)).toString('base64url');

/** Fully-qualified slot subjects — org key ids are unique only per tenant, so the orgId is part of the subject. */
export const keySlotSubject = (scope: SshKeyScopeV1, ctx: OrgContext, keyId: string): string =>
  scope === 'org' ? `slot:key:org:${ctx.orgId}:${keyId}` : `slot:key:user:${ctx.userId}:${keyId}`;
export const userSlotSubject = (userId: string): string => `slot:user:${userId}`;

@Injectable()
export class SshPossessionService {
  // Per-route token buckets (design rev 5 limits): challenge 10/min/user · verify 20/min/user · clear 10/min/user,
  // each with a separate ORG bucket at 5× the user rate (catches many-users-in-one-org floods).
  // Same limiter pattern as the M9.1 ingest boundary.
  private readonly challengeLimiter = this.pair(10);
  private readonly verifyLimiter = this.pair(20);
  private readonly clearLimiter = this.pair(10);

  private pair(perMinute: number): { user: IngestRateLimiter; org: IngestRateLimiter } {
    return {
      user: new IngestRateLimiter({ capacity: perMinute, refillPerSecond: perMinute / 60 }),
      org: new IngestRateLimiter({ capacity: perMinute * 5, refillPerSecond: (perMinute * 5) / 60 }),
    };
  }

  constructor(
    private readonly mongo: MongoService,
    private readonly orgStore: OrgStore,
  ) {}

  private challenges(): Collection<ChallengeDoc> {
    return this.mongo.registryCollection<ChallengeDoc>(CHALLENGES_COLLECTION);
  }
  private slots(): Collection<SlotDoc> {
    return this.mongo.registryCollection<SlotDoc>(SLOTS_COLLECTION);
  }
  private keyColl(ctx: OrgContext, scope: SshKeyScopeV1): Collection<KeyDoc> {
    return scope === 'user'
      ? this.mongo.registryCollection<KeyDoc>(PERSONAL_REGISTRY)
      : this.orgStore.for(ctx.orgId).collection<KeyDoc>('ssh_keys');
  }
  private keyFilter(ctx: OrgContext, scope: SshKeyScopeV1, id: string): Record<string, unknown> {
    return scope === 'user' ? { _id: id, scope: 'user', ownerId: ctx.userId } : { _id: id, scope: 'org' };
  }

  /** AuthZ per the rev-5 model. Org keys are admin-curated state — issue/complete/clear all need org-admin. */
  private gate(ctx: OrgContext, scope: SshKeyScopeV1): void {
    if (scope !== 'user' && scope !== 'org') throw new BadRequestException('scope must be user or org');
    if (scope === 'org' && ctx.role !== 'org-admin') {
      throw new ForbiddenException('verifying a shared org key needs an org-admin');
    }
  }

  private limit(limiter: { user: IngestRateLimiter; org: IngestRateLimiter }, ctx: OrgContext): void {
    if (!limiter.user.check(`user:${ctx.userId}`) || !limiter.org.check(`org:${ctx.orgId}`)) {
      throw new HttpException('too many verification requests — try again shortly', 429);
    }
  }

  /** Tenant-scoped key load; out-of-scope/foreign/missing ids are the SAME 404 (non-enumeration). */
  private async loadKey(ctx: OrgContext, scope: SshKeyScopeV1, id: string, session?: ClientSession): Promise<KeyDoc> {
    const k = await this.keyColl(ctx, scope).findOne(this.keyFilter(ctx, scope, id) as never, { session });
    if (!k) throw new NotFoundException('key not found');
    return k;
  }

  /** POST /mt/ssh-keys/:id/verify-challenge — one transaction: slot reservations + in-session key re-check + insert. */
  async issueChallenge(ctx: OrgContext, scope: SshKeyScopeV1, id: string): Promise<SshVerifyChallengeV1> {
    this.gate(ctx, scope);
    this.limit(this.challengeLimiter, ctx);
    const key = await this.loadKey(ctx, scope, id);
    const unavailable = verificationUnavailableReason(key.publicKey);
    if (unavailable) throw new BadRequestException(`verification unavailable — ${unavailable}`);

    const now = new Date();
    const expiresAt = new Date(now.getTime() + SSH_CHALLENGE_TTL_MS);
    const challengeId = 'ch' + randomBytes(12).toString('hex');
    const nonce = randomBytes(32).toString('base64url');
    const orgTag = scope === 'org' ? ctx.orgId : '-';
    // ONE shell-safe token (codex R2-B4): alphabet [A-Za-z0-9_.-] by construction — safe inside single quotes.
    const payloadToken = SSH_POSSESSION_PAYLOAD_PREFIX + b64urlJson({
      v: 1, challengeId, fp: key.fingerprint, org: orgTag, user: ctx.userId, exp: expiresAt.toISOString(), nonce,
    });

    const doc: ChallengeDoc = {
      _id: challengeId, scope, orgId: orgTag, keyId: id, userId: ctx.userId,
      fingerprint: key.fingerprint, nonce, payloadToken, createdAt: now, expiresAt, usedAt: null,
    };
    const subjects: Array<{ id: string; cap: number }> = [
      { id: keySlotSubject(scope, ctx, id), cap: KEY_CAP },
      { id: userSlotSubject(ctx.userId), cap: USER_CAP },
    ];
    try {
      await this.mongo.withTransaction(async (session) => {
        // REPLACE-IN-PLACE (owner defect 2026-07-19: opening the verify flow repeatedly hit the key cap →
        // 429): ONE active challenge per (key, user). Re-issuing deletes this user's outstanding challenges
        // for this key and releases their slot entries IN THE SAME transaction, so abandoned flows never
        // accumulate; an old payloadToken signed later reads "expired-or-used" (its row is gone). The caps
        // below remain pure flood guards (many keys per user / many users per org key).
        const stale = await this.challenges()
          .find({ scope, orgId: orgTag, keyId: id, userId: ctx.userId } as never, { session }).toArray();
        if (stale.length > 0) {
          await this.challenges().deleteMany({ scope, orgId: orgTag, keyId: id, userId: ctx.userId } as never, { session });
          for (const c of stale) {
            for (const s of subjects) {
              await this.slots().updateOne({ _id: s.id } as never, { $pull: { active: { challengeId: c._id } } } as never, { session });
            }
          }
        }
        for (const s of subjects) {
          await this.slots().updateOne({ _id: s.id } as never, { $setOnInsert: { active: [] } }, { upsert: true, session });
          await this.slots().updateOne({ _id: s.id } as never, { $pull: { active: { expiresAt: { $lte: now } } } } as never, { session });
          const r = await this.slots().findOneAndUpdate(
            { _id: s.id, $expr: { $lt: [{ $size: '$active' }, s.cap] } } as never,
            { $push: { active: { challengeId, expiresAt } } } as never,
            { session },
          );
          if (!r) throw new CapReached(); // capacity 429 ONLY on the guarded-update null (codex R4-NB1)
        }
        // In-session re-check (codex R4-B1): the pre-transaction lookup cannot prevent the issuance-vs-delete
        // interleaving — a key deleted since (its cascade touches the same slot doc) must abort issuance here.
        const still = await this.keyColl(ctx, scope).findOne(
          { ...this.keyFilter(ctx, scope, id), fingerprint: key.fingerprint } as never, { session });
        if (!still) throw new KeyVanished();
        await this.challenges().insertOne(doc as never, { session });
      });
    } catch (e) {
      if (e instanceof CapReached) throw new HttpException('too many outstanding challenges for this key or user', 429);
      if (e instanceof KeyVanished) throw new NotFoundException('key not found');
      throw e;
    }

    // The default -f path matches the key the UI's how-to guide creates; the web client composes its own
    // per-OS command from payloadToken + the USER's key path (the server cannot know where the key lives).
    const command = `printf %s '${payloadToken}' | ssh-keygen -Y sign -f ~/.ssh/id_ed25519_spotctl -n ${SSH_POSSESSION_NAMESPACE} -`;
    return { v: 1, challengeId, payloadToken, command, expiresAt: expiresAt.toISOString() };
  }

  /** POST /mt/ssh-keys/:id/verify — SSHSIG check OUTSIDE the txn (a bad signature never consumes), then one
   *  transaction: atomic consume + key stamp (matchedCount==1) + audit + challenge delete + slot pulls. */
  async verify(
    ctx: OrgContext, scope: SshKeyScopeV1, id: string,
    input: { challengeId?: unknown; signature?: unknown },
  ): Promise<SavedSshKeyV1> {
    this.gate(ctx, scope);
    this.limit(this.verifyLimiter, ctx);
    const challengeId = typeof input.challengeId === 'string' ? input.challengeId : '';
    const signature = typeof input.signature === 'string' ? input.signature : '';
    if (!/^ch[a-f0-9]{24}$/.test(challengeId)) throw new BadRequestException('expired-or-used-challenge');
    if (signature.length === 0 || signature.length > SSH_SIGNATURE_MAX_LEN) {
      throw new BadRequestException('malformed-signature');
    }
    const key = await this.loadKey(ctx, scope, id);
    const unavailable = verificationUnavailableReason(key.publicKey);
    if (unavailable) throw new BadRequestException(`verification unavailable — ${unavailable}`);

    const orgTag = scope === 'org' ? ctx.orgId : '-';
    // Loaded BY the full binding (codex R2-B4/B5) — never a global challengeId lookup.
    const ch = await this.challenges().findOne({
      _id: challengeId, scope, orgId: orgTag, keyId: id, userId: ctx.userId, fingerprint: key.fingerprint,
    } as never);
    const now = new Date();
    if (!ch || ch.usedAt !== null || ch.expiresAt <= now) throw new BadRequestException('expired-or-used-challenge');

    const sig = verifySshSig(signature, key.publicKey, SSH_POSSESSION_NAMESPACE, Buffer.from(ch.payloadToken));
    // NOT consumed on failure — retry until TTL (codex NB5). The detail (when present) carries the two public-key
    // fingerprints of an embedded-key mismatch — non-secret, and exactly what a "but my keys match!" user needs.
    if (!sig.ok) throw new BadRequestException(sig.detail ? `${sig.code}: ${sig.detail}` : sig.code);

    // displayNameSnapshot = the username at verification time; it never mutates afterwards — former-member
    // status is derived at read time (codex R2-NB1). Falls back to the internal id if the user row is gone.
    const userRow = await this.mongo.registryCollection<{ _id: string; username?: string }>('users')
      .findOne({ _id: ctx.userId } as never);
    const verification = {
      verifiedAt: now,
      verifiedBy: { userId: ctx.userId, displayNameSnapshot: userRow?.username ?? ctx.userId },
    };
    try {
      await this.mongo.withTransaction(async (session) => {
        const consumed = await this.challenges().findOneAndUpdate(
          { _id: challengeId, usedAt: null, expiresAt: { $gt: now } } as never,
          { $set: { usedAt: now } } as never, { session });
        if (!consumed) throw new CapReached(); // reuse the class as an abort marker; mapped below
        const stamped = await this.keyColl(ctx, scope).updateOne(
          { ...this.keyFilter(ctx, scope, id), fingerprint: key.fingerprint } as never,
          { $set: { verification } } as never, { session });
        if (stamped.matchedCount !== 1) throw new KeyVanished(); // key deleted mid-flight → abort → 404
        // Audit row in the SAME transaction (codex R2-B2) — secret-free by construction.
        const audit = this.orgStore.for(ctx.orgId).stamp({
          _id: 'e' + randomBytes(12).toString('hex'), actorUserId: ctx.userId, action: 'ssh-key-verify',
          detail: `possession verified: ${key.label} (${key.fingerprint})`, createdAt: now,
        });
        await this.orgStore.for(ctx.orgId).collection('audit').insertOne(audit as never, { session });
        await this.challenges().deleteOne({ _id: challengeId } as never, { session });
        for (const s of [keySlotSubject(scope, ctx, id), userSlotSubject(ctx.userId)]) {
          await this.slots().updateOne({ _id: s } as never, { $pull: { active: { challengeId } } } as never, { session });
        }
      });
    } catch (e) {
      if (e instanceof CapReached) throw new BadRequestException('expired-or-used-challenge'); // lost the consume race
      if (e instanceof KeyVanished) throw new NotFoundException('key not found');
      throw e;
    }
    const updated = await this.loadKey(ctx, scope, id);
    return this.toSaved(updated);
  }

  /** DELETE /mt/ssh-keys/:id/verification — one transaction: unset (matchedCount==1 or 404) + audit. */
  async clearVerification(ctx: OrgContext, scope: SshKeyScopeV1, id: string): Promise<SavedSshKeyV1> {
    this.gate(ctx, scope);
    this.limit(this.clearLimiter, ctx);
    const key = await this.loadKey(ctx, scope, id);
    const now = new Date();
    try {
      await this.mongo.withTransaction(async (session) => {
        const r = await this.keyColl(ctx, scope).updateOne(
          { ...this.keyFilter(ctx, scope, id), fingerprint: key.fingerprint } as never,
          { $unset: { verification: '' } } as never, { session });
        if (r.matchedCount !== 1) throw new KeyVanished(); // never a "cleared" audit row for a vanished key (R3-B3)
        const audit = this.orgStore.for(ctx.orgId).stamp({
          _id: 'e' + randomBytes(12).toString('hex'), actorUserId: ctx.userId, action: 'ssh-key-verification-clear',
          detail: `verification cleared: ${key.label} (${key.fingerprint})`, createdAt: now,
        });
        await this.orgStore.for(ctx.orgId).collection('audit').insertOne(audit as never, { session });
      });
    } catch (e) {
      if (e instanceof KeyVanished) throw new NotFoundException('key not found');
      throw e;
    }
    const updated = await this.loadKey(ctx, scope, id);
    return this.toSaved(updated);
  }

  /** Transactional key-delete cascade (codex R3-B3 + R4-B1): key + its challenges + its slot doc + user-slot pulls.
   *  Called by MtSshKeysService.remove — deleting the key-slot doc HERE is what serializes against issuance. */
  async deleteKeyCascade(ctx: OrgContext, scope: SshKeyScopeV1, id: string): Promise<boolean> {
    const orgTag = scope === 'org' ? ctx.orgId : '-';
    return this.mongo.withTransaction(async (session) => {
      const del = await this.keyColl(ctx, scope).deleteOne(this.keyFilter(ctx, scope, id) as never, { session });
      if (del.deletedCount !== 1) return false; // caller maps to 404
      const outstanding = await this.challenges()
        .find({ scope, orgId: orgTag, keyId: id } as never, { session }).toArray();
      await this.challenges().deleteMany({ scope, orgId: orgTag, keyId: id } as never, { session });
      // UNCONDITIONAL same-_id write BEFORE the delete (codex R5-B1): a bare deleteOne on an ABSENT slot doc
      // writes nothing, so a concurrent FIRST issuance (older snapshot) would see no conflict and could commit
      // a challenge for this deleted key. Upserting first guarantees both transactions write the same _id →
      // write conflict → the loser retries → its in-session key re-check sees the deletion → 404.
      const slotId = keySlotSubject(scope, ctx, id);
      await this.slots().updateOne({ _id: slotId } as never, { $set: { deletedAt: new Date() } } as never, { upsert: true, session });
      await this.slots().deleteOne({ _id: slotId } as never, { session });
      for (const c of outstanding) {
        await this.slots().updateOne(
          { _id: userSlotSubject(c.userId) } as never,
          { $pull: { active: { challengeId: c._id } } } as never, { session });
      }
      return true;
    });
  }

  private toSaved(d: KeyDoc): SavedSshKeyV1 {
    return {
      v: 1, id: d._id, scope: d.scope, label: d.label, publicKey: d.publicKey,
      fingerprint: d.fingerprint, createdAt: d.createdAt.toISOString(),
      ...(d.verification
        ? { verification: { verifiedAt: d.verification.verifiedAt.toISOString(), verifiedBy: d.verification.verifiedBy } }
        : {}),
    };
  }
}
