import { Injectable, Logger } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { UserStore } from '../../users/user-store.service';
import { OrgService } from '../../org/org.service';
import { OidcIdentityStore } from './oidc-identity.store';
import { OidcError } from './oidc-provider.port';
import type { VerifiedIdentity } from './id-token-validator';
import type { ResolvedTenant } from './tenant-allowlist';

/**
 * Identity MAPPING (AUTH-ARCHITECTURE §4.3 / §3b step 4, T5). Given a VERIFIED Entra identity `(tid, oid)` and the
 * resolved tenant (org + JIT policy), decide WHICH app user + org + role the session is issued for:
 *
 *   1. an existing `(tid,oid)` link  → that user (in the tenant's org, with their live membership role);
 *   2. no link + tenant policy 'jit' → JIT-provision a NEW app user at the least-privileged role, add them to the
 *      tenant's org, and create the `(tid,oid)` link (mirrors local self-serve's fail-safe, auth.service.ts:48-56);
 *   3. no link + tenant policy 'deny' → REFUSE (`oidc-no-account`, "no account — ask an admin").
 *
 * The load-bearing anti-takeover rule (T5): the link is ALWAYS keyed on `(tid,oid)`. We NEVER look up an existing
 * local user by email and silently attach the Entra identity to it — an attacker controlling a victim's email
 * cannot take over the local account. Linking an existing local user to an Entra identity is a SEPARATE explicit,
 * authenticated ceremony (a signed-in user opting in), NOT part of this login-time mapping.
 */

export interface MappedPrincipal {
  userId: string;
  username: string;
  role: string; // the PLATFORM role (users.role) — the session role; org role is resolved live by OrgContextGuard
  orgId: string; // the active org the tenant maps to (the session's activeOrgId)
  jitProvisioned: boolean;
}

@Injectable()
export class OidcIdentityMapper {
  private readonly logger = new Logger(OidcIdentityMapper.name);

  constructor(
    private readonly users: UserStore,
    private readonly orgs: OrgService,
    private readonly links: OidcIdentityStore,
  ) {}

  async resolve(identity: VerifiedIdentity, tenant: ResolvedTenant): Promise<MappedPrincipal> {
    // 1) Existing link — the authoritative path. Keyed on (tid,oid) ONLY (T5).
    const existing = await this.links.findByTidOid(identity.tid, identity.oid);
    if (existing) {
      const user = await this.users.findById(existing.userId);
      if (!user) {
        // The linked app user was deleted — do NOT silently re-provision (that could resurrect a removed account
        // under the same Entra identity). Refuse; an admin re-links intentionally.
        throw new OidcError('oidc-no-account', 'the linked account no longer exists — ask an admin');
      }
      // Do NOT re-add membership on an existing-link login (codex HIGH). Membership is granted ONCE — at JIT
      // provision or the explicit linking ceremony — and thereafter it is the ORG ADMIN's to manage. Re-adding
      // here would SILENTLY UNDO a deliberate removal: an admin removes a user from the org, but their next SSO
      // login re-creates the membership + sets activeOrgId. Instead we set the active org to the tenant's org and
      // let OrgContextGuard.resolveContext re-check membership LIVE every request (§0.2) — a removed user simply
      // gets a 403 on org routes ("not a member of the active org"), never a re-grant. This is the fail-closed
      // behaviour the whole app already relies on; SSO must not become a membership back-door.
      return { userId: user._id, username: user.username, role: user.role, orgId: tenant.orgId, jitProvisioned: false };
    }

    // 2/3) No link. The tenant's JIT policy decides provision-vs-deny.
    if (tenant.jitPolicy === 'deny') {
      throw new OidcError('oidc-no-account', 'no account for this identity — ask an admin to provision access');
    }

    // JIT-provision: a NEW app user at the least-privileged platform role (NEVER admin — §5 fail-safe), added to the
    // tenant's org at the tenant's least-priv org role, then the (tid,oid) link. A username is derived from the
    // Entra identity but is NOT a security key — it only needs to be unique + human-readable.
    return this.jitProvision(identity, tenant);
  }

  /** Individual signup creates a private workspace, never joins every user from one tenant to the same org. */
  async resolvePersonal(identity: VerifiedIdentity): Promise<MappedPrincipal> {
    let link = await this.links.findByTidOid(identity.tid, identity.oid);
    if (!link) {
      const created = await this.users.create({ username: `microsoft-${randomBytes(12).toString('hex')}`,
        passwordHash: 'sso-only:' + randomBytes(32).toString('base64url'), role: 'operator' });
      if (!created) throw new OidcError('oidc-no-account', 'Could not create your account; retry');
      try {
        link = await this.links.link({ tid: identity.tid, oid: identity.oid, userId: created._id, personalProvisioning: true });
      } catch (error) { await this.users.remove(created._id); throw error; }
      if (!link) {
        await this.users.remove(created._id);
        link = await this.links.findByTidOid(identity.tid, identity.oid);
      }
    }
    if (!link) throw new OidcError('oidc-no-account', 'Could not resolve your account; retry');
    if (!link.personalIdentity) throw new OidcError('oidc-tenant-not-allowed', 'This identity uses organization-managed sign-in; use the organization sign-in route');
    const user = await this.users.findById(link.userId);
    if (!user) throw new OidcError('oidc-no-account', 'The linked account no longer exists');
    if (link.personalProvisioning) {
      // Persisted initial-provisioning witness makes a crash resumable without resurrecting revoked memberships.
      await this.orgs.ensurePersonalWorkspace(user._id);
      await this.links.finishPersonalProvisioning(identity.tid, identity.oid, user._id);
    }
    const orgId = await this.orgs.defaultOrgIdFor(user._id);
    if (!orgId) throw new OidcError('oidc-no-account', 'No active workspace membership');
    await this.orgs.resolveContext(user._id, orgId);
    return { userId: user._id, username: user.username, role: user.role, orgId, jitProvisioned: !!link.personalProvisioning };
  }

  private async jitProvision(identity: VerifiedIdentity, tenant: ResolvedTenant): Promise<MappedPrincipal> {
    const baseName = this.deriveUsername(identity);
    // Create a user with a RANDOM unusable password hash — this account has NO local password (SSO-only) until the
    // user explicitly sets one; a random 32-byte value can never be argon2-verified, so local login is impossible.
    const unusablePasswordHash = 'sso-only:' + randomBytes(32).toString('base64url');

    let created = await this.users.create({ username: baseName, passwordHash: unusablePasswordHash, role: 'operator' });
    // A username collision (someone already holds `baseName`) → suffix and retry a bounded number of times. We do
    // NOT reuse the existing same-named user (that would be an email/name auto-link — the exact T5 hole).
    for (let i = 0; !created && i < 5; i++) {
      created = await this.users.create({
        username: `${baseName}-${randomBytes(3).toString('hex')}`,
        passwordHash: unusablePasswordHash,
        role: 'operator',
      });
    }
    if (!created) throw new OidcError('oidc-no-account', 'could not provision an account for this identity — try again');

    // Order matters (codex MED — atomicity across three separate stores with no shared transaction): create the LINK
    // FIRST — it is the unique (tid,oid) guard, so it settles the concurrent-login race BEFORE we grant any org
    // membership. Only after we OWN the link do we attach membership. On ANY failure we roll back EVERYTHING we
    // created (link → membership → user), so a failed/raced callback leaves NO user, NO membership, NO link side
    // effect (the §5.5 "no side effect" bar). We do NOT use a Mongo transaction here because UserStore/OrgService are
    // separate registry collections whose writes aren't session-threaded; explicit compensating cleanup is the seam
    // that keeps this correct without re-plumbing every store for a session.
    let link;
    try {
      link = await this.links.link({ tid: identity.tid, oid: identity.oid, userId: created._id, email: identity.email });
    } catch (err) {
      await this.users.remove(created._id).catch(() => undefined); // roll back the orphan user on a DB error
      throw err;
    }
    if (!link) {
      // A concurrent login for the SAME (tid,oid) won the link race — resolve to the WINNER, drop our orphan user so
      // we don't leak a duplicate SSO account. No membership was granted yet, so there is nothing else to clean up.
      const winner = await this.links.findByTidOid(identity.tid, identity.oid);
      await this.users.remove(created._id).catch(() => undefined);
      if (winner) {
        const user = await this.users.findById(winner.userId);
        // The winner already provisioned itself (membership + link) — resolve to it WITHOUT re-adding membership
        // (mirrors the existing-link path: SSO never re-grants a possibly-revoked membership, codex HIGH).
        if (user) return { userId: user._id, username: user.username, role: user.role, orgId: tenant.orgId, jitProvisioned: false };
      }
      throw new OidcError('oidc-no-account', 'could not provision an account for this identity — try again');
    }

    // We own the link — now grant membership. If THIS fails, roll back EVERYTHING so nothing is half-provisioned.
    // The compensation removes the MEMBERSHIP too (by (orgId,userId)) — not only the link+user — because addMember
    // could have INSERTED the row and then thrown after the write (codex R2 MED): removing it by key guarantees no
    // orphan membership survives a failed callback, making the "NO user, NO membership, NO link side effect" claim
    // true rather than best-effort. (These three registry collections share one Mongo db; a cross-store session
    // transaction would be even tighter, but idempotent compensation by key is correct and avoids re-plumbing every
    // store's public signature.)
    try {
      await this.orgs.addMember(tenant.orgId, created._id, tenant.jitRole);
    } catch (err) {
      await this.orgs.removeMember(tenant.orgId, created._id).catch(() => undefined);
      await this.links.unlink(identity.tid, identity.oid).catch(() => undefined);
      await this.users.remove(created._id).catch(() => undefined);
      throw err;
    }

    this.logger.log(`SSO JIT-provisioned user for tenant org ${tenant.orgId} (jitProvisioned)`);
    return { userId: created._id, username: created.username, role: created.role, orgId: tenant.orgId, jitProvisioned: true };
  }

  /**
   * A human-readable, collision-tolerant username seed from the Entra identity. Prefer the email local-part, fall
   * back to a short oid slug. Sanitized to the username charset (auth.controller RegisterDto: [A-Za-z0-9._@+-]).
   */
  private deriveUsername(identity: VerifiedIdentity): string {
    const source = identity.email ?? `sso-${identity.oid}`;
    const cleaned = source.replace(/[^A-Za-z0-9._@+-]/g, '').slice(0, 48);
    return cleaned.length >= 3 ? cleaned : `sso-${identity.oid.replace(/[^A-Za-z0-9]/g, '').slice(0, 12)}`;
  }
}
