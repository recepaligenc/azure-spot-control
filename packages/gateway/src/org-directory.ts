/**
 * Org directory — the gateway-owned bounded context (design §2.2): identity links + orgs/org_closure/memberships
 * READ-side resolution, keyed by the PLATFORM userId that memberships use today (the (iss,sub) → userId link is
 * the migration seam, §4). Semantics MIRROR the api's OrgService.resolveContext exactly (membership → org →
 * suspended → subtree, all re-resolved EVERY request, fail closed) — the api keeps a read-only cross-check.
 *
 * Registry collections ONLY. `registryCollection` refuses tenant (o_*) namespaces — same invariant as the api's
 * mongo seam: the gateway NEVER reads tenant data.
 */
import { createHash, randomBytes } from 'node:crypto';
import type { Collection, Db, Document } from 'mongodb';
import type { IdpIdentityV1 } from '@idlezero/contracts';
import { GatewayError } from './errors';

/** A syntactically-VALID argon2id PHC of 32 random bytes discarded at generation time — no password matches it.
 *  JIT-provisioned users are SSO-only: the api's legacy password login must fail CLEANLY (verify=false), never
 *  crash on a malformed hash. */
const UNUSABLE_PASSWORD_HASH =
  '$argon2id$v=19$m=65536,t=3,p=4$c3BvdC1zc28tb25seS1zYWx0$L9oOTgt1CIblhgHnZDBnHzHVCyFAsjLW+0O7EUnQuXY';

export interface OrgDoc extends Document {
  _id: string;
  name: string;
  suspendedAt: Date | null;
  ipAllowlist?: string[];
}
export interface MembershipDoc extends Document {
  _id: string;
  userId: string;
  orgId: string;
  role: string;
}
interface ClosureRow extends Document {
  ancestorId: string;
  descendantId: string;
}
/** The (iss,sub) → platform-user link (GLOBAL registry `idp_identities`; unique on the pair — §3.2, never email). */
export interface IdpIdentityLinkDoc extends Document {
  _id: string;
  iss: string;
  sub: string;
  userId: string;
  email?: string;
  linkedAt: Date;
}

export interface ResolvedOrgContext {
  userId: string;
  orgId: string;
  role: string;
  subtreeIds: string[];
  ipAllowlist: string[];
}

const TENANT_PREFIX = /^o_/;

export class OrgDirectory {
  constructor(private readonly db: Db) {}

  private col<T extends Document>(name: string): Collection<T> {
    if (TENANT_PREFIX.test(name)) throw new Error(`org-directory: tenant namespace refused: ${name}`);
    return this.db.collection<T>(name);
  }

  /** Provision the unique index the link key depends on (idempotent, self-healing before first write). */
  async ensureIndexes(): Promise<void> {
    await this.col<IdpIdentityLinkDoc>('idp_identities').createIndex({ iss: 1, sub: 1 }, { unique: true });
    await this.col<Document>('users').createIndex({ username: 1 }, { unique: true });
    await this.col<MembershipDoc>('memberships').createIndex({ userId: 1, orgId: 1 }, { unique: true });
    await this.col<ClosureRow>('org_closure').createIndex({ ancestorId: 1, descendantId: 1 }, { unique: true });
  }

  /** Resolve the platform user behind an external identity. Null = not linked (the caller maps to 403). */
  async identityFor(idp: IdpIdentityV1): Promise<IdpIdentityLinkDoc | null> {
    return this.col<IdpIdentityLinkDoc>('idp_identities').findOne({ iss: idp.iss, sub: idp.sub });
  }

  /** Create the (iss,sub) → userId link (the migration tool / an explicit admin ceremony calls this — never an
   *  email auto-link, §3.2). Fails on a duplicate pair via the unique index. */
  async linkIdentity(idp: IdpIdentityV1, userId: string, email?: string): Promise<void> {
    try {
      await this.col<IdpIdentityLinkDoc>('idp_identities').insertOne({
        // FULL-key hash (codex blocker): a truncated PREFIX of `iss|sub` is identical for every user of one
        // issuer — the _id must depend on the WHOLE (iss,sub) pair or the second link ever inserted collides.
        _id: `idp${createHash('sha256').update(`${idp.iss}\u0000${idp.sub}`).digest('hex').slice(0, 24)}`,
        iss: idp.iss,
        sub: idp.sub,
        userId,
        email,
        linkedAt: new Date(),
      } as IdpIdentityLinkDoc);
    } catch (e) {
      // duplicate (concurrent double-login / re-run): the row exists — verify it is OURS, else surface it
      if ((e as { code?: number }).code !== 11000) throw e;
      const existing = await this.identityFor(idp);
      if (!existing || existing.userId !== userId) throw e;
    }
  }

  async membershipFor(userId: string, orgId: string): Promise<MembershipDoc | null> {
    return this.col<MembershipDoc>('memberships').findOne({ userId, orgId });
  }

  /** Mirror of the api's defaultOrgIdFor: prefer a live org, fall back to the first membership. */
  async defaultOrgIdFor(userId: string): Promise<string | null> {
    const memberships = await this.col<MembershipDoc>('memberships').find({ userId }).toArray();
    if (memberships.length === 0) return null;
    const ids = memberships.map((m) => m.orgId);
    const live = await this.col<OrgDoc>('orgs').find({ _id: { $in: ids }, suspendedAt: null }).toArray();
    return live[0]?._id ?? memberships[0].orgId;
  }

  /** Mirror of the api's subtreeIds (suspended descendants excluded). */
  async subtreeIds(orgId: string): Promise<string[]> {
    const rows = await this.col<ClosureRow>('org_closure').find({ ancestorId: orgId }).toArray();
    const ids = rows.map((r) => r.descendantId);
    if (ids.length === 0) return [];
    const suspended = new Set(
      (await this.col<OrgDoc>('orgs').find({ _id: { $in: ids }, suspendedAt: { $ne: null } }).toArray()).map((o) => o._id),
    );
    return ids.filter((id) => !suspended.has(id));
  }

  /** The org switcher list (mirrors the api's listOrgsFor). */
  async listOrgsFor(userId: string): Promise<Array<{ orgId: string; name: string; role: string; suspended: boolean }>> {
    const memberships = await this.col<MembershipDoc>('memberships').find({ userId }).toArray();
    const ids = memberships.map((m) => m.orgId);
    if (ids.length === 0) return [];
    const orgs = await this.col<OrgDoc>('orgs').find({ _id: { $in: ids } }).toArray();
    const byId = new Map(orgs.map((o) => [o._id, o]));
    return memberships.map((m) => ({
      orgId: m.orgId,
      name: byId.get(m.orgId)?.name ?? '(unknown)',
      role: m.role,
      suspended: !!byId.get(m.orgId)?.suspendedAt,
    }));
  }

  /**
   * Resolve the per-request OrgContext — EXACT mirror of the api's OrgService.resolveContext semantics
   * (403 non-member · 404 missing org · 403 suspended · live subtree), typed with gateway error codes.
   */
  async resolveContext(userId: string, activeOrgId: string | null | undefined): Promise<ResolvedOrgContext> {
    if (!userId || !activeOrgId) throw new GatewayError('no_active_org', 'no active org selected');
    const m = await this.membershipFor(userId, activeOrgId);
    if (!m) throw new GatewayError('not_a_member', 'not a member of the active org');
    const org = await this.col<OrgDoc>('orgs').findOne({ _id: activeOrgId });
    if (!org) throw new GatewayError('org_missing', 'active org not found');
    if (org.suspendedAt) throw new GatewayError('org_suspended', 'organization is suspended');
    return {
      userId,
      orgId: activeOrgId,
      role: m.role,
      subtreeIds: await this.subtreeIds(activeOrgId),
      ipAllowlist: org.ipAllowlist ?? [],
    };
  }

  /** Only the verified issuer/subject identifies an account. All first-login rows commit together;
   * a username collision is NEVER evidence that an existing account belongs to this person. */
  async provisionFirstLogin(idp: IdpIdentityV1, profile: { username?: string; email?: string }): Promise<IdpIdentityLinkDoc> {
    const username = profile.username ?? profile.email;
    if (!username) throw new GatewayError('identity_not_linked', 'identity has no username/email to provision from');
    const session = this.db.client.startSession();
    try {
      return await session.withTransaction(async () => {
        const links = this.col<IdpIdentityLinkDoc>('idp_identities');
        const linked = await links.findOne({ iss: idp.iss, sub: idp.sub }, { session });
        if (linked) return linked;
        const users = this.col<Document & { _id: string; username: string }>('users');
        if (await users.findOne({ username }, { session })) {
          throw new GatewayError('identity_not_linked', 'this username already exists — ask an administrator to verify account ownership');
        }
        const now = new Date();
        const userId = 'u' + randomBytes(12).toString('hex');
        const orgId = 'o' + randomBytes(12).toString('hex');
        await users.insertOne({ _id: userId, username, passwordHash: UNUSABLE_PASSWORD_HASH, role: 'operator', createdAt: now }, { session });
        await this.col<OrgDoc>('orgs').insertOne({ _id: orgId, name: `${username} workspace`, parentId: null, path: `/${orgId}/`, suspendedAt: null, createdAt: now } as OrgDoc, { session });
        await this.col<Document>('org_closure').insertOne({ ancestorId: orgId, descendantId: orgId, depth: 0 }, { session });
        await this.col<MembershipDoc>('memberships').insertOne({ _id: 'm' + randomBytes(12).toString('hex'), userId, orgId, role: 'org-admin', createdAt: now } as MembershipDoc, { session });
        const link: IdpIdentityLinkDoc = {
          _id: `idp${createHash('sha256').update(`${idp.iss}\u0000${idp.sub}`).digest('hex').slice(0, 24)}`,
          ...idp, userId, email: profile.email, linkedAt: now,
        };
        await links.insertOne(link, { session });
        return link;
      });
    } catch (err) {
      // A concurrent first login may win the username/identity unique index. Only an EXACT identity
      // link committed by that transaction can make this retry successful; never retry by username.
      if ((err as { code?: number }).code === 11000) {
        const linked = await this.identityFor(idp);
        if (linked) return linked;
        throw new GatewayError('identity_not_linked', 'this username already exists — ask an administrator to verify account ownership');
      }
      throw err;
    } finally {
      await session.endSession();
    }
  }

  /** Mirror of the api's assertCanActivate — the org-SWITCH validation (does not touch the current context). */
  async assertCanActivate(userId: string, orgId: string): Promise<void> {
    const m = await this.membershipFor(userId, orgId);
    if (!m) throw new GatewayError('not_a_member', 'not a member of that org');
    const org = await this.col<OrgDoc>('orgs').findOne({ _id: orgId });
    if (!org) throw new GatewayError('org_missing', 'org not found');
    if (org.suspendedAt) throw new GatewayError('org_suspended', 'organization is suspended');
  }
}
