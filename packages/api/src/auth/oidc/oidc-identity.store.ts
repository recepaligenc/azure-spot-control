import { Injectable } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import type { Document } from 'mongodb';
import { MongoService } from '../../mongo/mongo.service';

/**
 * The persisted Entra-identity ↔ app-user LINK (`oidc_identities`, AUTH-ARCHITECTURE §4.3). A GLOBAL registry
 * collection (NOT tenant data — the same registry plane as `users`/`memberships`), keyed UNIQUELY on `(tid, oid)`.
 * That unique key is the ENTIRE anti-takeover story (T5): the mapping is `(tid,oid) → userId` ONLY, so an attacker
 * who controls a victim's EMAIL cannot silently link — email is display metadata here, never a join key. The unique
 * index is reconciled at Mongo connect (mongo.service.ts) so a duplicate link is impossible even under a race.
 *
 * Owner: the auth edge. Boundary: the user store; this link never crosses into org/tenant collections (§4.3).
 */
export interface OidcIdentityDoc extends Document {
  _id: string;
  tid: string; // Entra tenant id — half of the unique key
  oid: string; // Entra object id (stable per-tenant user id) — half of the unique key (NOT the email/UPN, T5)
  userId: string; // the app user this Entra identity resolves to (users._id)
  email?: string; // display/contact metadata ONLY — never a link key (T5)
  linkedAt: Date;
  personalProvisioning?: boolean;
  personalIdentity?: boolean;
}

@Injectable()
export class OidcIdentityStore {
  constructor(private readonly mongo: MongoService) {}

  private col() {
    return this.mongo.registryCollection<OidcIdentityDoc>('oidc_identities');
  }

  /** The link for an Entra identity, keyed on `(tid, oid)` ONLY (T5). Null when the identity is not yet linked. */
  async findByTidOid(tid: string, oid: string): Promise<OidcIdentityDoc | null> {
    return this.col().findOne({ tid, oid });
  }

  /** The link(s) for an app user (e.g. to show "signed-in via Microsoft" or for offboarding). */
  async findByUserId(userId: string): Promise<OidcIdentityDoc[]> {
    return this.col().find({ userId }).toArray();
  }

  /**
   * Create the link. Returns null when `(tid, oid)` is ALREADY linked (the unique index makes this race-safe — a
   * concurrent link throws E11000 → null), so a caller never double-links or silently overwrites an existing owner
   * (T5: an existing link is authoritative; a second Entra identity can't hijack it).
   */
  async link(input: { tid: string; oid: string; userId: string; email?: string; personalProvisioning?: boolean }): Promise<OidcIdentityDoc | null> {
    const doc: OidcIdentityDoc = {
      _id: 'oi' + randomBytes(12).toString('hex'),
      tid: input.tid,
      oid: input.oid,
      userId: input.userId,
      email: input.email,
      linkedAt: new Date(),
      ...(input.personalProvisioning ? { personalProvisioning: true, personalIdentity: true } : {}),
    };
    try {
      await this.col().insertOne(doc as never);
      return doc;
    } catch (err) {
      if ((err as { code?: number }).code === 11000) return null; // already linked
      throw err;
    }
  }

  async finishPersonalProvisioning(tid: string, oid: string, userId: string): Promise<void> {
    await this.col().updateOne({ tid, oid, userId, personalProvisioning: true }, { $unset: { personalProvisioning: '' } });
  }

  /** Remove the link for `(tid, oid)` — used ONLY to compensate a half-failed JIT provision (roll back), never a
   *  routine unlink (that is an admin ceremony). Returns whether a row was removed. */
  async unlink(tid: string, oid: string): Promise<boolean> {
    return (await this.col().deleteOne({ tid, oid })).deletedCount === 1;
  }
}
