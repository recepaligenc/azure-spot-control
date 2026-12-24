import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { createHash, randomBytes } from 'node:crypto';
import type { ClientSession, Collection, Document } from 'mongodb';
import { MongoService } from '../mongo/mongo.service';
import { closureRowsForNewOrg, type ClosureRow } from './org-closure';
import { envNumber } from '../common/env-number';

// Open self-serve abuse cap (codex): one user may belong to at most this many orgs — bounds unlimited root-org
// creation before the rest of signup hardening (email-verify + rate-limit) lands. Read per-call (owner-overridable).
function maxOrgsPerUser(): number {
  return envNumber('MAX_ORGS_PER_USER', 10, { integer: true });
}

// Collection-name-safe org id: starts with a letter, lowercase hex → matches OrgStore's SAFE_ORG_ID (no dashes,
// no path chars), so it can never inject a Mongo namespace.
export function newOrgId(): string {
  return 'o' + randomBytes(12).toString('hex');
}

export interface OrgDoc extends Document {
  _id: string;
  name: string;
  parentId: string | null;
  path: string; // immutable-id materialized path, e.g. "/oROOT/oENG/"
  suspendedAt: Date | null;
  ipAllowlist?: string[]; // per-org admin-set CIDR allowlist (empty/undefined = unrestricted, §5)
  createdAt: Date;
}
export interface MembershipDoc extends Document {
  _id: string;
  userId: string;
  orgId: string;
  role: string; // org-admin | operator | auditor | finops
  createdAt: Date;
}

/**
 * The resolved per-request org context — the caller's ACTIVE org, their role IN THAT org (the active membership
 * only, never a union, codex §4a), and the org-id subtree they may read across. Every tenant-data path is bound
 * to this. Re-resolved on EVERY request (§7) so a removed member / changed role / suspended org takes effect at
 * once.
 */
export interface OrgContext {
  userId: string;
  orgId: string;
  role: string;
  subtreeIds: string[];
  ipAllowlist?: string[]; // the active org's CIDR allowlist (empty/absent = unrestricted); enforced by OrgContextGuard
}

/**
 * The org tenant-directory (GLOBAL registry collections `orgs`, `org_closure`, `memberships`). Creates orgs +
 * their transitive-closure rows (via the pure org-closure logic) + the creator's org-admin membership. Resolves
 * a user's subtree + role for the request's active org (§7). NOT tenant data — this is the directory that
 * decides which tenant collections a request may reach (OrgStore).
 */
@Injectable()
export class OrgService {
  constructor(private readonly mongo: MongoService) {}

  // Registry collections ONLY — registryCollection refuses tenant (o_*) namespaces (codex BLOCKER-1).
  private col<T extends Document>(name: string): Collection<T> {
    return this.mongo.registryCollection<T>(name);
  }

  /**
   * Create an org (root if no parentId) + its closure rows + the creator as org-admin — ATOMICALLY in one
   * transaction (codex BLOCKER-3: no partial org/closure/membership). A SUB-org requires the creator to be an
   * org-admin of an ancestor-or-self of the parent (codex BLOCKER-2: no grafting into another org's tree).
   * Reparenting is forbidden, so closure/path are fixed at creation (design §4a).
   */
  async createOrg(input: { name: string; parentId?: string | null }, creatorUserId: string, initialPersonalWorkspace = false): Promise<OrgDoc> {
    if (initialPersonalWorkspace && input.parentId) throw new BadRequestException('Initial personal workspace must be a root');
    const id = initialPersonalWorkspace ? this.personalWorkspaceId(creatorUserId) : newOrgId();
    return this.mongo.withTransaction(async (session: ClientSession) => {
      const orgs = this.col<OrgDoc>('orgs');
      const closure = this.col<ClosureRow & Document>('org_closure');
      const memberships = this.col<MembershipDoc>('memberships');

      // Abuse cap (codex): bound how many orgs one user can belong to under open self-serve.
      const cap = maxOrgsPerUser();
      const myCount = (await memberships.find({ userId: creatorUserId }, { session }).toArray()).length;
      if (myCount >= cap) {
        throw new ForbiddenException(`org limit reached (${cap} per user)`);
      }

      let path: string;
      let parentClosure: ClosureRow[] = [];
      if (input.parentId) {
        const parent = await orgs.findOne({ _id: input.parentId }, { session });
        if (!parent) throw new NotFoundException('parent org not found');
        if (parent.suspendedAt) throw new BadRequestException('cannot create a sub-org under a suspended org');
        parentClosure = (await closure.find({ descendantId: input.parentId }, { session }).toArray()) as ClosureRow[];
        // MAJOR-2: the parent's self-row MUST be present, else the registry is corrupt → an incomplete child closure.
        if (!parentClosure.some((r) => r.ancestorId === input.parentId && r.depth === 0)) {
          throw new BadRequestException('parent org closure is incomplete');
        }
        // BLOCKER-2: the creator must org-admin an ancestor-or-self of the parent (the parent's ancestor chain).
        const adminOrgIds = (await memberships.find({ userId: creatorUserId, role: 'org-admin' }, { session }).toArray()).map((m) => m.orgId);
        const ancestorsOfParent = new Set(parentClosure.map((r) => r.ancestorId));
        if (!adminOrgIds.some((a) => ancestorsOfParent.has(a))) {
          throw new ForbiddenException('must be an admin of the parent org to create a sub-org');
        }
        path = `${parent.path}${id}/`;
      } else {
        path = `/${id}/`; // root org — open self-serve (signup hardening gates WHO can sign up, §11 P0)
      }

      const rows = closureRowsForNewOrg(id, input.parentId ?? null, parentClosure);
      const doc: OrgDoc = { _id: id, name: input.name, parentId: input.parentId ?? null, path, suspendedAt: null, createdAt: new Date() };
      await orgs.insertOne(doc as never, { session });
      await closure.insertMany(rows as never[], { session });
      await memberships.insertOne({ _id: newOrgId(), userId: creatorUserId, orgId: id, role: 'org-admin', createdAt: new Date() } as never, { session });
      return doc;
    });
  }

  /**
   * The org ids in `activeOrgId`'s subtree (ancestor-or-self) that are NOT suspended — what OrgStore.forSubtree
   * reads across. Suspended descendants are EXCLUDED (codex MAJOR: a parent must not read a suspended sub-org's
   * tenant data; only the platform-operator subsystem touches a suspended org).
   */
  async subtreeIds(activeOrgId: string, session?: ClientSession): Promise<string[]> {
    // session-aware so an entitlement transaction can read the subtree consistently after acquiring its lock (codex)
    const rows = (await this.col<ClosureRow & Document>('org_closure').find({ ancestorId: activeOrgId }, { session }).toArray()) as ClosureRow[];
    const ids = rows.map((r) => r.descendantId);
    if (ids.length === 0) return [];
    const suspended = new Set(
      (await this.col<OrgDoc>('orgs').find({ _id: { $in: ids }, suspendedAt: { $ne: null } }, { session }).toArray()).map((o) => o._id),
    );
    return ids.filter((id) => !suspended.has(id));
  }

  /**
   * The org ids in a subtree INCLUDING suspended ones — for asking a question ABOUT an org rather than reading its
   * tenant data on someone's behalf.
   *
   * Why this exists as a SECOND method rather than a flag on the first (cross-model review, 2026-09-25, finding 6).
   * `subtreeIds` excludes suspended orgs on purpose, and that exclusion is correct for what it is: a parent must not
   * read a suspended sub-org's data. But the refund rule (D17) asks a different question — "has this billing root's
   * subtree EVER used the product?" — and there the exclusion inverted the answer: a sub-org that used the service
   * and was then suspended, which is exactly what happens to an abusive one, became invisible, `hasEverUsedService`
   * returned false, and the refund the rule forbids was granted.
   *
   * So the two callers have genuinely different contracts and each gets its own rule, rather than one rule with a
   * boolean that the next caller has to guess the right value for. This one is NOT an isolation bypass: it returns
   * ids for an existence check, and every read made through it must be a question about the org, never its content
   * served to a user.
   */
  async subtreeIdsIncludingSuspended(activeOrgId: string, session?: ClientSession): Promise<string[]> {
    const rows = (await this.col<ClosureRow & Document>('org_closure').find({ ancestorId: activeOrgId }, { session }).toArray()) as ClosureRow[];
    return rows.map((r) => r.descendantId);
  }

  /**
   * Every NON-suspended org id (the multi-tenant reconcile worker's enumeration root). The worker iterates these,
   * reads each org's accounts, and converges that org's VMs — strictly per-org via OrgStore. Suspended orgs are
   * SKIPPED: the worker leaves their VMs untouched (it neither powers up nor down) — a suspend→auto-stop policy is
   * a billing-driven decision in the entitlement layer, not the isolation worker's call. Consistent with
   * subtreeIds/resolveContext, which also exclude suspended orgs.
   */
  async listActiveOrgIds(): Promise<string[]> {
    return (await this.col<OrgDoc>('orgs').find({ suspendedAt: null }).toArray()).map((o) => o._id);
  }

  /**
   * EVERY org id — suspended ones included — in `_id` order, a page at a time after `afterId`. For housekeeping that
   * must reach all tenants: residue a suspended org left in a GLOBAL registry still blocks every other org, so a sweep
   * over active orgs only would never free it. Paged so a pass is bounded however many orgs exist.
   */
  async listOrgIdsPage(afterId: string | undefined, limit: number, maxTimeMS?: number): Promise<string[]> {
    const filter = afterId === undefined ? {} : { _id: { $gt: afterId } };
    return (await this.col<OrgDoc>('orgs').find(filter as never, maxTimeMS === undefined ? {} : { maxTimeMS }).sort({ _id: 1 }).limit(limit).toArray()).map((o) => o._id);
  }

  /** A user's membership in a specific org (the active-org role resolution, §7). Null if not a member. */
  async membershipFor(userId: string, orgId: string): Promise<MembershipDoc | null> {
    return this.col<MembershipDoc>('memberships').findOne({ userId, orgId });
  }

  /** The user's default active org — preferring a LIVE (non-suspended) one (codex: don't auto-pick a suspended
   *  default), falling back to the first membership (resolveContext would 403 a suspended one anyway). Null if none. */
  async defaultOrgIdFor(userId: string): Promise<string | null> {
    const memberships = await this.col<MembershipDoc>('memberships').find({ userId }).toArray();
    if (memberships.length === 0) return null;
    const ids = memberships.map((m) => m.orgId);
    const live = await this.col<OrgDoc>('orgs').find({ _id: { $in: ids }, suspendedAt: null }).toArray();
    return live[0]?._id ?? memberships[0].orgId;
  }

  /** The orgs a user belongs to (for the org switcher) — { orgId, name, role, suspended }. */
  async listOrgsFor(userId: string): Promise<Array<{ orgId: string; name: string; role: string; suspended: boolean }>> {
    const memberships = await this.col<MembershipDoc>('memberships').find({ userId }).toArray();
    const ids = memberships.map((m) => m.orgId);
    if (ids.length === 0) return [];
    const orgs = await this.col<OrgDoc>('orgs').find({ _id: { $in: ids } }).toArray();
    const byId = new Map(orgs.map((o) => [o._id, o]));
    return memberships.map((m) => ({ orgId: m.orgId, name: byId.get(m.orgId)?.name ?? '(unknown)', role: m.role, suspended: !!byId.get(m.orgId)?.suspendedAt }));
  }

  /**
   * Verify a user may SWITCH their active org to `orgId` (a member of a non-suspended org). The switch endpoint
   * runs this — but NOT OrgContextGuard — so a user removed/suspended in their CURRENT active org can still
   * switch to another valid org (codex BLOCKER-1: don't trap them). Throws 403/404 otherwise.
   */
  async assertCanActivate(userId: string, orgId: string): Promise<void> {
    const m = await this.membershipFor(userId, orgId);
    if (!m) throw new ForbiddenException('not a member of that org');
    const org = await this.col<OrgDoc>('orgs').findOne({ _id: orgId });
    if (!org) throw new NotFoundException('org not found');
    if (org.suspendedAt) throw new ForbiddenException('organization is suspended');
  }

  /**
   * Resolve the per-request OrgContext from the session's active org. Re-resolved EVERY request (§7): a
   * non-member → 403; a missing org → 404; a SUSPENDED org → 403 (members lose access; only the platform-operator
   * subsystem touches a suspended org). The role is the ACTIVE membership's only. Fails closed.
   */
  async resolveContext(userId: string, activeOrgId: string | null | undefined): Promise<OrgContext> {
    if (!userId || !activeOrgId) throw new ForbiddenException('no active org selected');
    const m = await this.membershipFor(userId, activeOrgId);
    if (!m) throw new ForbiddenException('not a member of the active org'); // 403, not 404 — membership, not existence
    const org = await this.col<OrgDoc>('orgs').findOne({ _id: activeOrgId });
    if (!org) throw new NotFoundException('active org not found');
    if (org.suspendedAt) throw new ForbiddenException('organization is suspended');
    return { userId, orgId: activeOrgId, role: m.role, subtreeIds: await this.subtreeIds(activeOrgId), ipAllowlist: org.ipAllowlist ?? [] };
  }

  /**
   * Idempotently ensure a user has at least one org (their first Free workspace). Safe to call repeatedly — a
   * user who already belongs to any org is left as-is. Makes self-serve onboarding resumable (codex): a
   * registration whose org step failed is completed on the next attempt.
   */
  async ensureFirstOrg(userId: string, workspaceName: string): Promise<void> {
    const memberships = await this.col<MembershipDoc>('memberships').find({ userId }).toArray();
    if (memberships.length > 0) return;
    await this.createOrg({ name: workspaceName }, userId);
  }

  private personalWorkspaceId(userId: string): string {
    return 'o' + createHash('sha256').update(`personal-workspace:${userId}`).digest('hex').slice(0, 24);
  }

  /** Called only while the identity link still carries its initial provisioning witness. */
  async ensurePersonalWorkspace(userId: string): Promise<void> {
    const id = this.personalWorkspaceId(userId);
    if (await this.membershipFor(userId, id)) return;
    // Stable org _id plus the existing createOrg transaction serializes concurrent initial sign-ins across processes.
    try { await this.createOrg({ name: 'My workspace' }, userId, true); }
    catch (error) {
      if ((error as { code?: number }).code !== 11000 || !(await this.membershipFor(userId, id))) throw error;
    }
  }

  /**
   * Add an existing user to an org with a role (the entitlement gate runs in the controller BEFORE this). Idempotent-
   * safe: a duplicate (userId,orgId) is rejected by the unique index. Returns false if already a member.
   */
  async addMember(orgId: string, userId: string, role: string): Promise<boolean> {
    if (await this.membershipFor(userId, orgId)) return false;
    await this.col<MembershipDoc>('memberships').insertOne({ _id: 'm' + randomBytes(12).toString('hex'), userId, orgId, role, createdAt: new Date() } as MembershipDoc);
    return true;
  }
  async listMembers(orgId: string): Promise<Array<{ userId: string; role: string }>> {
    return (await this.col<MembershipDoc>('memberships').find({ orgId }).toArray()).map((m) => ({ userId: m.userId, role: m.role }));
  }

  /**
   * Remove a user's membership in an org (idempotent — a no-op if absent). Used by the SSO JIT-provision COMPENSATION
   * path (roll back a half-provisioned member when the link/user rollback runs) and available for an admin remove.
   * Returns whether a row was deleted.
   */
  async removeMember(orgId: string, userId: string, session?: ClientSession): Promise<boolean> {
    return (await this.col<MembershipDoc>('memberships').deleteOne({ orgId, userId }, { session })).deletedCount === 1;
  }

  /** Read / write the active org's IP allowlist (admin route enforces the self-lockout pre-gate before calling). */
  async getIpAllowlist(orgId: string): Promise<string[]> {
    return (await this.col<OrgDoc>('orgs').findOne({ _id: orgId }))?.ipAllowlist ?? [];
  }
  async setIpAllowlist(orgId: string, cidrs: string[]): Promise<void> {
    await this.col<OrgDoc>('orgs').updateOne({ _id: orgId }, { $set: { ipAllowlist: cidrs } });
  }
}
