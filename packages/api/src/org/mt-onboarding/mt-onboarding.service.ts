/**
 * M7 — Secret-less onboarding & identity (the install + identity-registration domain). The org-scoped control-plane
 * service: it mints a non-secret onboarding BIND, serves the dry-run PLAN (the security-reviewer artifact), registers
 * + verifies the secret-less identity on COMPLETE, runs the permission CHECK, changes the graduated GRANT, and
 * de-registers on OFFBOARD. Metadata-only — it NEVER runs a live install (the customer does, GATE-D) and NEVER holds
 * a long-lived cloud secret (A9). Every cloud touch is behind the mocked `CloudProbePort` (live = GATE-D, §8).
 *
 * Orchestration ONLY (§3.6): the DECISIONS live in pure modules — `bind-state-machine`, `permission-check`,
 * `role-catalog`, `capability-flags`, `id-grammar`. This service wires them + the store + the GATE-D ports + the
 * M5/M6 provisioning seams. Multi-tenant: the bind's `orgId` is the SOLE registration authority (A3); a cross-org
 * id resolves not-found (never confirmed to exist). Correlation id threaded (§7); typed `OnboardingError`, no swallow.
 */
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import type {
  CompleteBindV1, CreateBindV1, DryRunPlanV1, GrantTierV1, IacForm, OffboardResultV1,
  OnboardedAccountV1, OnboardingBindMaterialV1, OnboardingBindV1, OnboardingProvider, OnboardingTier,
  PermissionCheckResultV1, ProvisionEventSourcePort, RegisterActivatorKeyPort, WifConfigV1,
} from '../../../../contracts/src/m7-onboarding';
import type { OrgContext } from '../org.service';
import { ExpressAttemptRepo } from './express-attempt.repo';
import { MongoAuditRepo } from '../repos/audit.repo';
import { ONBOARDING_BINDS, IAC_ARTIFACTS, type IacArtifactsRegistry, type OnboardingBindDoc, type OnboardingBindsRegistry } from './onboarding-store';
import { ONBOARDING_EVENTS, OnboardingError, type OnboardingEvents } from './onboarding-events';
import { CLOUD_PROBE, type CloudProbePort, type ProbeIdentity } from './cloud-probe.port';
import { ACCOUNT_REGISTRATION, type AccountRegistrationPort, type RegisteredAccountIdentity } from './account-registration.port';
import { PROVISION_EVENT_SOURCE, REGISTER_ACTIVATOR_KEY } from './provisioning-seams';
import { INSTALLED_NAMES, NEW_CONNECTION_GENERATION, OWNERSHIP_NAMES, type NameGeneration } from '../../azure/ownership-names';
import { isCompletable } from './bind-state-machine';
import { classifyPermissionCheck, isVerifiable } from './permission-check';
import { capabilityFlagsForTier, effectiveCapabilityFlags } from './capability-flags';
import { expectedActions, rolePolicyFor } from './role-catalog';
import {
  hasDangerousKeys, isAwsAccountId, isAwsRoleArn, isAzureGuid, isBillingExportRef,
  isGcpProjectId, isGcpSaEmail, isGcpWifProvider,
} from './id-grammar';

const BIND_TTL_MS = 60 * 60 * 1000; // 1h — a bind a customer doesn't complete within the hour expires (A3)
const DEFAULT_FORM: Record<OnboardingProvider, IacForm> = { aws: 'cfn-stackset', gcp: 'gcp-tf', azure: 'bicep' };
const newId = (p: string): string => p + randomBytes(16).toString('hex'); // 128-bit unguessable

@Injectable()
export class MtOnboardingService {
  private readonly log = new Logger(MtOnboardingService.name);
  constructor(
    @Inject(ONBOARDING_BINDS) private readonly binds: OnboardingBindsRegistry,
    @Inject(IAC_ARTIFACTS) private readonly artifacts: IacArtifactsRegistry,
    @Inject(CLOUD_PROBE) private readonly cloud: CloudProbePort,
    @Inject(ACCOUNT_REGISTRATION) private readonly accounts: AccountRegistrationPort,
    @Inject(PROVISION_EVENT_SOURCE) private readonly eventSource: ProvisionEventSourcePort,
    @Inject(REGISTER_ACTIVATOR_KEY) private readonly activatorKey: RegisterActivatorKeyPort,
    @Inject(ONBOARDING_EVENTS) private readonly events: OnboardingEvents,
    private readonly audit: MongoAuditRepo,
    /**
     * Express attempts, so offboarding can forget the tokens taken for this account. `@Optional` because not every
     * composition that builds this service has the express feature wired, and a missing repo must not stop a
     * customer de-registering — the clearing is best-effort by design, the de-registration is not.
     */
    @Optional() private readonly expressAttempts?: ExpressAttemptRepo,
  ) {}

  // ── START an onboarding (POST /binds) ──────────────────────────────────────────────────────────────────────────
  /** Mint a non-secret bind pinned to the caller's org. The bind's orgId is the sole registration authority (A3). */
  async createBind(ctx: OrgContext, body: CreateBindV1, correlationId: string): Promise<OnboardingBindV1> {
    const provider = body.provider;
    const tier = body.requestedTier;
    // Azure REQUIRES azureTenantId — without it the A4 consent-callback tenant check is un-implementable (codex2 MAJOR-4)
    if (provider === 'azure' && !isAzureGuid(body.expectedAccount?.azureTenantId)) {
      throw new OnboardingError('consent_state_invalid', 'createBind', { orgId: ctx.orgId, provider }, 'azureTenantId is required + must be a GUID for an Azure bind');
    }
    const expectedAccountScopeId = this.expectedScopeId(provider, body.expectedAccount);

    const bindId = newId('bind');
    const now = new Date();
    const doc: OnboardingBindDoc = {
      _id: bindId,
      orgId: ctx.orgId,
      provider,
      requestedTier: tier,
      state: 'pending',
      createdBy: ctx.userId,
      expiresAt: new Date(now.getTime() + BIND_TTL_MS),
      createdAt: now,
      expectedAccountScopeId,
      registeredAccountId: null,
    };
    const material = this.mintBindMaterial(provider, doc, body);

    await this.binds.insert(doc);
    await this.audit.append(ctx, { actorUserId: ctx.userId, action: 'onboarding-bind-created', detail: `${provider}/${tier}` });
    this.events.emit({ type: 'onboarding.bind-created.v1', payload: { v: 1, orgId: ctx.orgId, bindId, provider, requestedTier: tier, correlationId, at: now.toISOString() } });
    this.log.log(`onboarding-bind-created org=${ctx.orgId} bind=${bindId} provider=${provider} tier=${tier} cid=${correlationId}`);

    return { v: 1, bindId, provider, requestedTier: tier, state: 'pending', expiresAt: doc.expiresAt.toISOString(), bind: material };
  }

  // ── DRY-RUN plan (GET /binds/:id/plan) — the security-reviewer artifact, read-only ───────────────────────────────
  async plan(ctx: OrgContext, bindId: string): Promise<DryRunPlanV1> {
    const bind = await this.resolveOwnBind(ctx, bindId, 'plan');
    const provider = bind.provider;
    const tier = bind.requestedTier;
    const form = DEFAULT_FORM[provider];
    // The plan is always for a connection that does not exist yet.
    const role = rolePolicyFor(provider, tier, NEW_CONNECTION_GENERATION);
    const artifact = await this.artifacts.current(provider, tier, form);
    return {
      v: 1,
      provider,
      tier,
      form,
      willCreate: this.previewResources(provider, tier, NEW_CONNECTION_GENERATION),
      rolePolicyJson: role, // the golden-pinned least-priv role SHAPE (string-confirmed GATE-B, §4 Q3)
      templateDownloadRef: artifact?.templateRef ?? `iac:${provider}:${tier}:${form}:unpublished`,
      guardrailNotes: this.guardrailNotes(provider, NEW_CONNECTION_GENERATION),
    };
  }

  // ── COMPLETE (POST /binds/:id/complete) — register + verify the identity ─────────────────────────────────────────
  /**
   * The customer applied the IaC; register + verify. Enforces: cross-org → 409 (A3); expired/terminal → 409 (A3);
   * the body is a discriminated union, EXACTLY ONE arm matching bind.provider, else 422 (A13); id grammar (A8);
   * account match (A3); identity assumable via the ExternalId/audience (A1/A2); the permission check (A5). A partial
   * install registers `needs-attention` (NO silent auto-downgrade, §6); the tier only advances on explicit accept.
   */
  async complete(ctx: OrgContext, bindId: string, body: CompleteBindV1, correlationId: string): Promise<OnboardedAccountV1> {
    const bind = await this.resolveOwnBind(ctx, bindId, 'complete');

    // expired / terminal → 409, no side effect (A3 replay-window close)
    if (!isCompletable(bind.state, Date.now(), bind.expiresAt.getTime())) {
      // idempotency: an already-completed bind returns its registered account, not an error
      if (bind.state === 'verified' && bind.registeredAccountId) {
        return this.viewForCompleted(bind, { status: 'ok', missing: [], excess: [] });
      }
      const cat = Date.now() >= bind.expiresAt.getTime() ? 'bind_expired' : 'bind_already_completed';
      throw new OnboardingError(cat, 'complete', { orgId: ctx.orgId, bindId, provider: bind.provider });
    }

    // prototype-pollution guard at the trust boundary (§5.1, A8)
    if (hasDangerousKeys(body)) {
      throw new OnboardingError('id_grammar', 'complete', { orgId: ctx.orgId, bindId }, 'dangerous keys in body');
    }

    // discriminated-union guard — EXACTLY ONE arm, matching bind.provider (A13 provider-mix confused deputy).
    // (Pure validation first, so a cross-org/expired/bad-body request is rejected BEFORE any state mutation.)
    const identity = this.buildIdentityFromBody(bind, body);

    // SINGLE-USE claim (A3): atomically compare-and-set the bind → `installed`, guarded by orgId + TTL + not-yet-
    // registered. A second concurrent complete (or a hijack-replay) loses the race → null. This closes the
    // double-register / replay window the prior unconditional setState left open (codex BLOCKER — atomicity).
    const claimed = await this.binds.claimForCompletion(bindId, ctx.orgId, Date.now());
    if (!claimed) {
      // lost the race: re-read; if a concurrent complete already verified it, return that idempotently, else 409.
      const fresh = await this.binds.findById(bindId);
      if (fresh && fresh.state === 'verified' && fresh.registeredAccountId) {
        return this.viewForCompleted(fresh, { status: 'ok', missing: [], excess: [] });
      }
      throw new OnboardingError('bind_already_completed', 'complete', { orgId: ctx.orgId, bindId, provider: bind.provider });
    }

    // POST-CLAIM: every throw from here MUST release the single-use completion claim (it is a mutex, NOT a lockout —
    // codex F3). The catch reverts to the bind's pre-claim state so a corrected retry can re-claim; without it a throw
    // (not-assumable, OR a transient probe/register/provisioning/persist error) would leave a live `completionClaimAt`
    // blocking re-completion until the stale-claim TTL. No verified account is committed on a throw — register is
    // idempotent by (org, provider, scope) and the terminal setState below runs ONLY on the success path — so a
    // re-completion is safe and converges. (A concurrent second complete already lost the claim race → 409, so
    // releasing here never enables a double-register.)
    try {
      // confirm the granted identity is ASSUMABLE (the first AssumeRole/WIF-exchange/SP-token — A1/A2) — mocked here
      const { assumable } = await this.cloud.confirmAssumable(identity);
      if (!assumable) {
        // a wrong/absent ExternalId or audience → the identity is not assumable → 422, account NOT verified.
        const cat = bind.provider === 'gcp' ? 'audience_mismatch' : 'external_id_mismatch';
        throw new OnboardingError(cat, 'complete', { orgId: ctx.orgId, bindId, provider: bind.provider });
      }

      // the permission check (A5) — the pure classifier over the mocked probe result
      const probe = await this.cloud.probePermissions(identity, bind.requestedTier);
      const permissionCheck = classifyPermissionCheck(bind.provider, bind.requestedTier, probe);

      // register the secret-less account (the v2-migration write is DEFERRED behind this seam, brief)
      const wifConfig = this.wifConfigFor(bind, identity);
      const verified = isVerifiable(permissionCheck);
      // NO SILENT AUTO-DOWNGRADE (design §6 / codex MED-7): a partial / non-ok / transient result does NOT quietly
      // register at `readonly`. The account is registered `needs-attention` AT THE REQUESTED TIER with the gap
      // surfaced; the EFFECTIVE capability flags for the ungranted tier stay FALSE until the org-admin explicitly
      // accepts (an audited `grant`). Only a confirmed `ok` marks `verified` + lights the tier's flags (A6/§6).
      const grantedTier: OnboardingTier = bind.requestedTier;
      const accountState: 'verified' | 'needs-attention' = verified ? 'verified' : 'needs-attention';
      const capabilityFlags = effectiveCapabilityFlags(grantedTier, accountState);

      // activator tier: request M5/M6 provisioning via their OWNED contracts (M7 requests, they own — §2.2) and
      // COMMIT `verified` only AFTER both land (codex 2026-07-23 HIGH: register carried `verified` BEFORE the
      // provisioning calls, so a provisioning failure left a stored verified/activator account with no event
      // source/key). The account is REGISTERED provisionally (`needs-attention` — canActivate stays false), the
      // idempotent provisioning runs, then the state commits to `verified`. A failure leaves the honest
      // needs-attention account; the released bind claim lets the customer re-complete (register is idempotent
      // by (org, provider, scope) and the provisioning seams by (orgId, accountId), so the retry re-drives it).
      const provisionalActivator = verified && bind.requestedTier === 'activator';
      const { accountId } = await this.accounts.register(ctx, {
        provider: bind.provider,
        accountScopeId: identity.accountScopeId,
        source: 'wif',
        grantedTier,
        wifConfig,
        accountState: provisionalActivator ? 'needs-attention' : accountState,
      });

      if (provisionalActivator) {
        await this.eventSource.provisionEventSource({ orgId: ctx.orgId, accountId, provider: bind.provider, authMode: 'eventgrid-entra' });
        await this.activatorKey.registerActivatorKey({ orgId: ctx.orgId, accountId, publicKey: 'pk:' + accountId });
        await this.accounts.setGrantedTier(ctx, accountId, grantedTier, 'verified'); // dependencies exist — NOW it's usable
      }

      // Persist the outcome AND RELEASE the completion-claim mutex: a `verified` bind is terminal (the idempotent
      // re-complete short-circuits at the top), but a `needs-attention` bind must be re-completable after the
      // customer fixes the partial install (design §6 re-apply), so the claim is cleared either way.
      await this.binds.setState(bindId, accountState, { registeredAccountId: accountId, completionClaimAt: null });
      await this.audit.append(ctx, { actorUserId: ctx.userId, action: 'onboarding-installed', detail: `${bind.provider}/${accountId}` });
      await this.audit.append(ctx, { actorUserId: ctx.userId, action: `onboarding-permission-check:${permissionCheck.status}`, detail: accountId });
      if (verified) {
        await this.audit.append(ctx, { actorUserId: ctx.userId, action: 'onboarding-verified', detail: `${accountId}/${grantedTier}` });
        this.events.emit({ type: 'onboarding.verified.v1', payload: { v: 1, orgId: ctx.orgId, accountId, grantedTier, permissionStatus: permissionCheck.status, correlationId, at: new Date().toISOString() } });
      } else {
        await this.audit.append(ctx, { actorUserId: ctx.userId, action: 'onboarding-needs-attention', detail: accountId });
      }
      this.events.emit({ type: 'onboarding.installed.v1', payload: { v: 1, orgId: ctx.orgId, bindId, provider: bind.provider, accountId, correlationId, at: new Date().toISOString() } });
      this.log.log(`onboarding-complete org=${ctx.orgId} bind=${bindId} account=${accountId} state=${accountState} perm=${permissionCheck.status} cid=${correlationId}`);

      return {
        v: 1,
        accountId,
        provider: bind.provider,
        source: 'wif',
        grantedTier,
        accountState,
        capabilityFlags,
        permissionCheck,
        warnings: this.warningsFor(bind),
      };
    } catch (e) {
      // RELEASE the claim on ANY post-claim failure (best-effort — a release failure must not mask the original
      // error). State reverts to the bind's pre-claim value; the terminal setState above only ran on success.
      await this.binds.setState(bindId, bind.state, { completionClaimAt: null }).catch(() => undefined);
      throw e;
    }
  }

  // ── GRANT (POST /accounts/:id/grant) — change tier / accept a partial ────────────────────────────────────────────
  /**
   * Change the granted tier (graduated upgrade/downgrade OR accept a partial). The vendor-side grantedTier does NOT
   * advance until the permission check confirms the new perms exist (§6) — an upgrade returns a PLAN + leaves the
   * effective tier where it is; the actual cloud re-grant is the customer re-applying IaC (GATE-D). Every change audits.
   */
  async grant(ctx: OrgContext, accountId: string, body: GrantTierV1, correlationId: string): Promise<OnboardedAccountV1> {
    const account = await this.loadOwnAccount(ctx, accountId, 'grant');
    const fromTier = account.grantedTier;
    const identity = this.identityFromAccount(account);
    const toTier = body.tier;
    const probe = await this.cloud.probePermissions(identity, toTier);
    const permissionCheck = classifyPermissionCheck(identity.provider, toTier, probe);
    const verified = isVerifiable(permissionCheck);
    const effectiveTier = verified ? toTier : fromTier; // does NOT advance until the perms are confirmed (§6)
    // A NON-ADVANCING unverified grant PRESERVES the account's prior usable state — it must neither degrade an
    // already-working tier (a verified `power` account that fails a `power→activator` upgrade keeps `canPower`),
    // NOR falsely promote a never-proven `needs-attention` account to `verified` (codex round-3: usability comes
    // only from a confirmed probe, never from a no-op grant). A confirmed grant lands `verified` at the new tier;
    // an advancing-but-unverified grant (a partial at a NEW tier) lands `needs-attention`. `permissionCheck`
    // always surfaces the gap regardless. (The account's prior state is server truth, read via the port — A6.)
    const advanced = effectiveTier !== fromTier;
    const accountState: 'verified' | 'needs-attention' =
      verified ? 'verified' : advanced ? 'needs-attention' : account.accountState;

    // ACTIVATOR upgrade provisions its runtime dependencies BEFORE the tier advances (codex 2026-07-23 HIGH:
    // with Azure activator == power action-wise, an upgrade verifies instantly — and previously only the initial
    // complete() path installed the event source + activator key, so an upgraded account would activate with
    // neither). Same calls, same idempotency (keyed by org/account) as complete(); a provisioning failure aborts
    // the upgrade with the tier UNCHANGED (the customer retries the grant — nothing partial is committed).
    if (verified && toTier === 'activator' && fromTier !== 'activator') {
      await this.eventSource.provisionEventSource({ orgId: ctx.orgId, accountId, provider: account.provider, authMode: 'eventgrid-entra' });
      await this.activatorKey.registerActivatorKey({ orgId: ctx.orgId, accountId, publicKey: 'pk:' + accountId });
    }
    await this.accounts.setGrantedTier(ctx, accountId, effectiveTier, accountState);
    await this.audit.append(ctx, { actorUserId: ctx.userId, action: `onboarding-grant-changed:${effectiveTier}`, detail: `${fromTier}->${effectiveTier}` });
    if (verified && effectiveTier !== fromTier) {
      this.events.emit({ type: 'onboarding.grant-changed.v1', payload: { v: 1, orgId: ctx.orgId, accountId, fromTier, toTier: effectiveTier, correlationId, at: new Date().toISOString() } });
    }
    return {
      v: 1, accountId, provider: identity.provider, source: 'wif', grantedTier: effectiveTier,
      accountState, capabilityFlags: effectiveCapabilityFlags(effectiveTier, accountState), permissionCheck, warnings: [],
    };
  }

  // ── PERMISSION-CHECK on demand (POST /accounts/:id/permission-check) — read-only ─────────────────────────────────
  async permissionCheck(ctx: OrgContext, accountId: string): Promise<PermissionCheckResultV1> {
    const account = await this.loadOwnAccount(ctx, accountId, 'permission-check');
    const probe = await this.cloud.probePermissions(this.identityFromAccount(account), account.grantedTier);
    return classifyPermissionCheck(account.provider, account.grantedTier, probe);
  }

  // ── OFFBOARD (POST /accounts/:id/offboard) — de-register vendor-side + emit the uninstall plan ───────────────────
  async offboard(ctx: OrgContext, accountId: string, correlationId: string): Promise<OffboardResultV1> {
    const account = await this.loadOwnAccount(ctx, accountId, 'offboard');
    const provider = account.provider;
    const tier = account.grantedTier;
    // vendor-side de-registration is immediate + idempotent (vendor STOPS using the identity even if reverse IaC lags)
    await this.accounts.markRevoked(ctx, accountId);
    await this.eventSource.disableEventSource(ctx.orgId, accountId);
    await this.activatorKey.revokeActivatorKey(ctx.orgId, accountId);
    /**
     * ...and forget any express tokens taken for this account (EXPRESS-TOKEN-CUSTODY).
     *
     * This call is the whole point of `clearTokensForAccount`, and it was MISSING when the custody work first
     * landed — the helper existed, its test called it directly, and nothing in production ever did (independent
     * review, 2026-09-10). A test that exercises a helper rather than the path that must use it proves the helper
     * works and hides that nobody calls it.
     *
     * It matters most here of all: the owner chose to take refresh tokens, so what would have been left behind is
     * not an hour-long credential but one that can keep minting access to a customer's cloud after they have
     * asked us to leave. Best-effort by design — a failure here must not block the de-registration the customer
     * asked for — but loud, because a token we failed to forget is exactly the thing somebody must know about.
     */
    await this.expressAttempts?.clearTokensForAccount(ctx, accountId).catch((err: unknown) => {
      // The error's NAME only. A repository failure's message can carry query fragments, and this line goes to a
      // log that a token must never reach — the kind of failure is what an operator needs, not its text.
      this.log.error(`offboard ${accountId}: express tokens could NOT be cleared (${(err as Error)?.name ?? 'error'})`);
    });
    await this.audit.append(ctx, { actorUserId: ctx.userId, action: 'onboarding-revoked', detail: accountId });
    this.events.emit({ type: 'onboarding.revoked.v1', payload: { v: 1, orgId: ctx.orgId, accountId, correlationId, at: new Date().toISOString() } });
    const form = DEFAULT_FORM[provider];
    return { v: 1, uninstallTemplateRef: `iac:uninstall:${provider}:${tier}:${form}`, state: 'revoked' };
  }

  // ── internal helpers ─────────────────────────────────────────────────────────────────────────────────────────

  /** Resolve a bind that MUST belong to the caller's org; a cross-org / unknown bind is NOT FOUND (never leaked, A3). */
  private async resolveOwnBind(ctx: OrgContext, bindId: string, op: string): Promise<OnboardingBindDoc> {
    const bind = await this.binds.findById(bindId);
    if (!bind) throw new OnboardingError('bind_not_found', op, { orgId: ctx.orgId, bindId });
    if (bind.orgId !== ctx.orgId) {
      // a cross-org completion is the install-hijack attack — 409 (the bind exists but is not this org's, A3)
      if (op === 'complete') throw new OnboardingError('bind_cross_org', op, { orgId: ctx.orgId, bindId });
      // for reads, a cross-org id is simply not found (no existence leak)
      throw new OnboardingError('bind_not_found', op, { orgId: ctx.orgId, bindId });
    }
    return bind;
  }

  /** Resolve an account that MUST belong to the caller's org — a cross-org / unknown id is NOT FOUND (404, A6/§4). */
  private async loadOwnAccount(ctx: OrgContext, accountId: string, op: string): Promise<RegisteredAccountIdentity> {
    const account = await this.accounts.loadIdentity(ctx, accountId);
    if (!account) throw new OnboardingError('bind_not_found', op, { orgId: ctx.orgId, accountId });
    return account;
  }

  /** Build the ProbeIdentity from a registered account's NON-SECRET wifConfig (never from request input — A6). */
  private identityFromAccount(account: RegisteredAccountIdentity): ProbeIdentity {
    const wc = account.wifConfig;
    if (wc.provider === 'aws') return { provider: 'aws', accountScopeId: account.accountScopeId, assumeRoleArn: wc.aws.assumeRoleArn, externalId: wc.aws.externalId };
    if (wc.provider === 'gcp') return { provider: 'gcp', accountScopeId: account.accountScopeId, wifProvider: wc.gcp.wifProvider, saEmail: wc.gcp.saEmail, stsAudience: wc.gcp.stsAudience, oidcAudience: wc.gcp.oidcAudience };
    return { provider: 'azure', accountScopeId: account.accountScopeId, spClientId: wc.azure.spClientId, azureTenantId: wc.azure.azureTenantId };
  }

  /** The expected cloud-account scope id the customer claimed (validated by grammar — A8). */
  private expectedScopeId(provider: OnboardingProvider, expected: CreateBindV1['expectedAccount']): string | undefined {
    if (provider === 'aws') return isAwsAccountId(expected?.awsAccountId) ? expected!.awsAccountId : undefined;
    if (provider === 'gcp') return isGcpProjectId(expected?.gcpProjectId) ? expected!.gcpProjectId : undefined;
    return isAzureGuid(expected?.subscriptionId) ? expected!.subscriptionId : undefined;
  }

  /** Mint the per-cloud NON-SECRET bind material (the ExternalId / WIF audiences / consent state). */
  private mintBindMaterial(provider: OnboardingProvider, doc: OnboardingBindDoc, body: CreateBindV1): OnboardingBindMaterialV1 {
    if (provider === 'aws') {
      const externalId = randomBytes(24).toString('base64url'); // ≥128-bit CSPRNG, NEVER derived from ids (A1), never logged
      doc.externalId = externalId;
      return { provider: 'aws', externalId };
    }
    if (provider === 'gcp') {
      const stsAudience = `//iam.googleapis.com/projects/0/locations/global/workloadIdentityPools/spot/providers/oidc`;
      const oidcAudience = `spot-oidc:${doc._id}`; // tenant-specific aud, DISTINCT from the STS audience (A2)
      doc.wifStsAudience = stsAudience;
      doc.wifOidcAudience = oidcAudience;
      return { provider: 'gcp', stsAudience, oidcAudience };
    }
    const stateNonce = randomBytes(24).toString('base64url'); // OAuth state anti-CSRF nonce (single-use, A4)
    doc.entraConsentStateNonce = stateNonce;
    doc.expectedAzureTenantId = body.expectedAccount.azureTenantId;
    return { provider: 'azure', entraConsentUrl: `https://login.microsoftonline.com/${body.expectedAccount.azureTenantId}/adminconsent?state=${stateNonce}`, stateNonce };
  }

  /**
   * Build the ProbeIdentity from the completion body, ENFORCING the discriminated-union guard (A13): EXACTLY one
   * arm, matching bind.provider; >1 arm / an arm ≠ provider / empty body / a failed id grammar → throw BEFORE any
   * cloud call or account write.
   */
  private buildIdentityFromBody(bind: OnboardingBindDoc, body: CompleteBindV1): ProbeIdentity {
    const arms = (['aws', 'gcp', 'azure'] as const).filter((k) => body[k] !== undefined);
    if (arms.length !== 1 || arms[0] !== bind.provider) {
      throw new OnboardingError('provider_mismatch', 'complete', { orgId: bind.orgId, bindId: bind._id, provider: bind.provider }, `arms=${arms.join(',')}`);
    }
    if (bind.provider === 'aws') {
      const arn = body.aws!.assumeRoleArn;
      if (!isAwsRoleArn(arn)) throw new OnboardingError('id_grammar', 'complete', { orgId: bind.orgId, bindId: bind._id }, 'bad assumeRoleArn');
      const arnAccount = this.arnAccountId(arn);
      // A3: the cloud account the completed identity proves MUST equal the account the bind was created for —
      // an org-admin who claimed account X cannot register a role from account Y (cross-account confused deputy).
      if (bind.expectedAccountScopeId && bind.expectedAccountScopeId !== arnAccount) {
        throw new OnboardingError('account_mismatch', 'complete', { orgId: bind.orgId, bindId: bind._id, provider: 'aws' }, 'completed role account ≠ bound expected account');
      }
      return { provider: 'aws', accountScopeId: bind.expectedAccountScopeId ?? arnAccount, assumeRoleArn: arn, externalId: bind.externalId };
    }
    if (bind.provider === 'gcp') {
      const { wifProvider, serviceAccountEmail, billingExportRef } = body.gcp!;
      if (!isGcpWifProvider(wifProvider) || !isGcpSaEmail(serviceAccountEmail) || !isBillingExportRef(billingExportRef)) {
        throw new OnboardingError('id_grammar', 'complete', { orgId: bind.orgId, bindId: bind._id }, 'bad gcp identity');
      }
      // A3: the completed identity must belong to the PROJECT the bind claimed — the runtime SA + the WIF provider
      // both name the project; a `<name>@<project>.iam.gserviceaccount.com` SA from a different project than
      // bind.expectedAccountScopeId is a cross-project confused deputy → 422 (symmetric with the AWS ARN check).
      const saProject = this.gcpProjectOfSaEmail(serviceAccountEmail);
      if (bind.expectedAccountScopeId && saProject && bind.expectedAccountScopeId !== saProject) {
        throw new OnboardingError('account_mismatch', 'complete', { orgId: bind.orgId, bindId: bind._id, provider: 'gcp' }, 'completed SA project ≠ bound expected project');
      }
      return { provider: 'gcp', accountScopeId: bind.expectedAccountScopeId ?? saProject ?? 'project', wifProvider, saEmail: serviceAccountEmail, stsAudience: bind.wifStsAudience, oidcAudience: bind.wifOidcAudience, gcpBillingExportRef: billingExportRef ?? null };
    }
    // Azure completes via the Entra admin-consent CALLBACK, never this human `complete` body (design §4.3 / A4).
    // The callback is the ONLY path that can validate the full A4 set — the single-use state nonce, the returned
    // `tenant == expectedAzureTenantId`, `admin_consent==True`, and the pinned redirect-uri — and provision/locate
    // the scoped SP (a live customer-tenant mutation = ⛔ GATE-D). Accepting `{ azure: {} }` here would register an
    // account with a fabricated `pending-consent` identity that bypassed EVERY consent check (the consent-bypass
    // hole codex flagged). So the human path REFUSES; the consent callback (GATE-D, owner-run) is the real arm.
    throw new OnboardingError(
      'consent_state_invalid',
      'complete',
      { orgId: bind.orgId, bindId: bind._id, provider: 'azure' },
      'azure completes via the admin-consent callback (A4 state/tenant/consent/redirect validation + GATE-D SP provisioning), not the complete body',
    );
  }

  private arnAccountId(arn: string): string {
    const m = /^arn:aws:iam::(\d{12}):/.exec(arn);
    return m ? m[1] : 'unknown';
  }

  /** The project id embedded in a user-managed SA email `<name>@<project>.iam.gserviceaccount.com`, or undefined. */
  private gcpProjectOfSaEmail(saEmail: string): string | undefined {
    const m = /@([a-z][a-z0-9-]{4,28}[a-z0-9])\.iam\.gserviceaccount\.com$/.exec(saEmail);
    return m ? m[1] : undefined; // a Google-managed/non-standard domain → undefined → the cross-check is skipped
  }

  /** The non-secret wifConfig descriptor stored on the account (NEVER a credential, A9). */
  private wifConfigFor(bind: OnboardingBindDoc, identity: ProbeIdentity): WifConfigV1 {
    if (bind.provider === 'aws') {
      return { provider: 'aws', aws: { assumeRoleArn: identity.assumeRoleArn!, externalId: bind.externalId!, regions: [] } };
    }
    if (bind.provider === 'gcp') {
      return { provider: 'gcp', gcp: { wifProvider: identity.wifProvider!, saEmail: identity.saEmail!, stsAudience: bind.wifStsAudience!, oidcAudience: bind.wifOidcAudience!, billingExportRef: identity.gcpBillingExportRef ?? null } };
    }
    return { provider: 'azure', azure: { spClientId: identity.spClientId ?? 'pending-consent', azureTenantId: bind.expectedAzureTenantId! } };
  }

  /** The GCP shared-project isolation warning (A5d) — never discloses a counterparty org's identity. */
  private warningsFor(bind: OnboardingBindDoc): string[] {
    if (bind.provider === 'gcp') {
      return ['GCP project isolation is app-side (label gate) until Resource-Manager-tag-conditioned IAM is enabled — a shared project requires explicit org-admin acceptance before power/activator.'];
    }
    return [];
  }

  private previewResources(provider: OnboardingProvider, tier: OnboardingTier, generation: NameGeneration) {
    const names = INSTALLED_NAMES[generation];
    const lines = [{ kind: 'custom-role', name: `${names.guidePrefix}${tier}`, detail: `${expectedActions(provider, tier).length} least-priv actions` }];
    if (provider === 'aws') lines.unshift({ kind: 'iam-role', name: names.awsGuideRole, detail: 'cross-account role + ExternalId trust policy' });
    if (provider === 'gcp') lines.unshift({ kind: 'wif-pool', name: `${names.guidePrefix}pool`, detail: 'workload identity pool + provider (dual audience)' });
    if (provider === 'azure') lines.unshift({ kind: 'scoped-sp', name: `${names.guidePrefix}sp`, detail: 'admin-consent scoped SP on the managed RG' });
    if (tier === 'activator') {
      lines.push(provider === 'azure'
        // codex 2026-07-23: on Azure the STANDING identity holds NO event permission — Event Grid pushes to our
        // webhook; the topic + subscription are created ONCE by the install IaC (eventSubscriptions/systemTopics write).
        ? { kind: 'event-channel-install', name: `${names.guidePrefix}events`, detail: 'install-time Event Grid system-topic + subscription creation (one-time IaC); the standing role adds NO event permission — events arrive as webhook pushes' }
        : { kind: 'event-channel-read', name: `${names.guidePrefix}events`, detail: 'read/consume on the install-created channel (NOT created by the runtime role)' });
    }
    return lines;
  }

  private guardrailNotes(provider: OnboardingProvider, generation: NameGeneration): string[] {
    const notes = ['The IaC bundle is signed — verify the signature + digest before apply (A11).'];
    if (provider === 'aws') notes.push('A customer SCP may deny iam:CreateRole — the StackSet will fail predictably if so.');
    if (provider === 'azure') notes.push(`Add an Azure-Policy deny on modifying managedBy/${OWNERSHIP_NAMES[generation].owner} tags on managed-RG resources (A5c isolation-tag immutability).`);
    if (provider === 'gcp') notes.push('A GCP org-policy may restrict WIF pools — the TF apply names the block, never bypasses it.');
    return notes;
  }

  private viewForCompleted(bind: OnboardingBindDoc, permissionCheck: PermissionCheckResultV1): OnboardedAccountV1 {
    const grantedTier = bind.requestedTier;
    return {
      v: 1, accountId: bind.registeredAccountId!, provider: bind.provider, source: 'wif', grantedTier,
      accountState: 'verified', capabilityFlags: capabilityFlagsForTier(grantedTier), permissionCheck, warnings: this.warningsFor(bind),
    };
  }
}
