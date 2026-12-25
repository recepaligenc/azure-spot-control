import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, Logger, NotFoundException, Optional, ServiceUnavailableException } from '@nestjs/common';
import { AzureInteractiveConnectService } from './azure-interactive-connect.service';
import { createHash, randomBytes } from 'node:crypto';
import { requireExpressConfig, expressConfig } from './express-config';
import { CONNECT_LIMITS } from './connect-time-limits';
import { ExpressAccountNameTaken, ExpressGrantOperationRepo } from './express-grant-operation.repo';
import { ExpressTokenReader } from './express-token-reader';
import { ExpressTokenBroker } from './express-token-broker';
import {
  EXPRESS_MACHINE_ACTIONS, EXPRESS_SUBSCRIPTION_ACTIONS, ExpressScopeRefused, expressCostRoleDefinition,
  expressRoleDefinition, installedExpressManifest, isResourceGroupScope, retainedBeyondCurrent,
} from './express-role-definition';
import { assignmentIdFor } from './express-grant-writer';
import {
  EXPRESS_MACHINE_BUNDLES, EXPRESS_MANIFEST_VERSION, EXPRESS_PROVIDER_NAMESPACES, EXPRESS_SUBSCRIPTION_BUNDLES,
} from '../../../../contracts/src/express-manifest';
import { ExpressTargetLeaseExpired, ExpressTargetLeaseRepo, ExpressTargetSuperseded, ExpressTargetTakenOver, expressTargetKey, type HeldTargetLease } from './express-target-lease.repo';
import { bindExpressAccount, boundExpressScope, matchesExpressAccount, type ExpressAccountBinding } from './express-account-binding';
import { OrgService, type OrgContext } from '../org.service';
import { ipAllowed } from '../../auth/ip-allowlist';
import { ExpressAttemptRepo, type ExpressAttemptDoc } from './express-attempt.repo';
import { ExpressHandoffRepo } from './express-handoff.repo';
import { MongoAccountsRepo, type ExpressCreateAccountCheck } from '../repos/accounts.repo';
import { MongoAuditRepo } from '../repos/audit.repo';
import { ExpressGrantError } from './express-grant-error';
import { ProviderCheckpointRefused, ProviderCheckpointUncertain, ProviderStepDeadline, foldProviderEvidence, providerEvidenceOf, withinProviderBudget } from './express-provider-registration';
import { ExpressGrantGatedError } from './express-grant-gate';
import { ExpressOAuthStateRepo, stateDigest } from './express-oauth-state.repo';
import { ExpressConsentRepo } from './express-consent.repo';
import {
  buildConsentUrl, newConsentState, verifyConsentCallback, isTenantRef, type ConsentCallbackParams,
} from './express-consent';
import {
  isPersonalAccountTenant, newSigninNonce, verifySigninState, type SigninCallbackParams,
} from './express-signin';
import { TenantResolver } from './tenant-resolver';
import { applyExpressEvent, isTerminalExpressState, type ExpressEvent } from './express-connect.machine';
import { verifyCodeCallback, buildAuthorizationUrl, newCodeState, newCodeVerifier, codeChallengeFor, ARM_USER_IMPERSONATION, type CodePurpose } from './express-code-exchange';
import {
  EXPRESS_TOKEN_ENDPOINT, UnconfiguredTokenEndpoint, type ExpressTokenEndpointPort,
} from './express-token-endpoint.port';
import { CryptoService } from '../../crypto/crypto.service';
import type {
  DiscoveryResultV1, ExpressAvailabilityV1, ExpressConnectAttemptV1, ExpressFailureReason, ExpressGrantEvidenceV1, ExpressGrantJournalEntryV2,
  ExpressGrantPreviewV3, ExpressProviderJournalEntryV1, ExpressProviderResultV1,
} from '../../../../contracts/src/m7-express-connect';
import { generationOf, NEW_CONNECTION_GENERATION, type NameGeneration } from '../../azure/ownership-names';
import { allowNames, NewNamesGuard, NewNamesNotReady } from '../new-names/new-names.guard';

/**
 * The live Azure half of express connect, behind a seam.
 *
 * IT IS A PORT AND NOT A DIRECT SDK CALL because these two operations WRITE to a customer's Azure: they author a
 * role definition and create a role assignment. Under CLAUDE.md R5/R6 an operation with real external effect is
 * owner-gated per run, so the default implementation below refuses instead of calling — and refuses LOUDLY. The
 * flow either side of it (consent, discovery, the handoff, every state transition) is fully exercisable without it,
 * which is the entire reason for splitting it out.
 */
export interface ExpressArmPort {
  /** Read-only composition/configuration check; production never begins a flow the adapter cannot finish. */
  grantReadiness(): 'ready' | 'permission-grants-disabled' | 'configuration-required';
  /** Read-only: what this signer can actually see, and whether they may assign roles (DISCOVERY=YES). */
  discover(orgId: string, accountId: string, subscriptionId?: string): Promise<DiscoveryResultV1>;
  /**
   * WRITE: author our roles and assign them, then (GRANT-1 W3) register the manifest's providers when a step is
   * given. Returns the evidence a grant must leave behind.
   */
  grant(orgId: string, accountId: string, scope: string, progress?: (entry: ExpressGrantJournalEntryV2, beforeWrite: boolean) => Promise<void>,
    providerStep?: ExpressProviderStep,
    /** The attempt's recorded name generation: the brand words in the role names. Absent = 1, as on an older attempt. */
    names?: NameGeneration): Promise<ExpressGrantEvidenceV1>;
}

/** GRANT-1 W3 — what the provider-registration step needs from the orchestrator. */
export interface ExpressProviderStep {
  namespaces: readonly string[];
  /** The claim lease's end; the step's absolute deadline is derived from it (`express-arm.adapter.ts`). */
  leaseUntil: Date;
  /**
   * Per-namespace readings a new dispatch decision must honour (an unexpired `retryNotBefore`): the account's stored
   * results, what the resumed setup carried, and this attempt's own earlier provider journal (R6A1-B1).
   */
  prior: Readonly<Record<string, ExpressProviderResultV1>>;
  /**
   * Journal a provider step; with `beforeWrite` it is the fenced checkpoint (owner, target lease, cancellation).
   * `budgetMs` (R6A1-B3) bounds the whole call — fence reads and the write — and is exceeded with `ProviderStepDeadline`.
   */
  checkpoint: (entry: ExpressProviderJournalEntryV1, beforeWrite: boolean, budgetMs?: number) => Promise<void>;
}

/**
 * GRANT-1 W2 — the manifest-v2 preview: everything the grant will do, bound by one digest. Recomputed at grant time
 * from the same inputs, so an approval of a different manifest (or of a pre-GRANT-1 v2 preview) cannot be replayed.
 */
export function expressPreviewV3(input: { tenantId: string; clientId: string; subscriptionId: string; scope: string;
  /** What an older grant on THIS target still holds — only when the app knows it (a bound account below manifest v2). */
  retained?: readonly string[];
  /** The attempt's recorded name generation; absent = 1. */
  names?: NameGeneration }): ExpressGrantPreviewV3 {
  if (!isResourceGroupScope(input.scope)) throw new ExpressScopeRefused();
  const names = input.names ?? 1;
  const machine = expressRoleDefinition(input.scope, names);
  const subscriptionScope = `/subscriptions/${input.subscriptionId}`;
  const reader = expressCostRoleDefinition(input.subscriptionId, names);
  const definitionId = (scope: string, name: string) =>
    `${scope}/providers/Microsoft.Authorization/roleDefinitions/${assignmentIdFor(scope, 'role-definition', name)}`;
  const value = {
    v: 3 as const, manifestVersion: EXPRESS_MANIFEST_VERSION, tenantId: input.tenantId, clientId: input.clientId,
    subscriptionId: input.subscriptionId, scope: input.scope,
    machineRole: { name: machine.roleName, definitionId: definitionId(input.scope, machine.roleName) },
    subscriptionRole: { name: reader.roleName, definitionId: definitionId(subscriptionScope, reader.roleName) },
    machineBundles: [...EXPRESS_MACHINE_BUNDLES], subscriptionBundles: [...EXPRESS_SUBSCRIPTION_BUNDLES],
    machineActions: [...EXPRESS_MACHINE_ACTIONS], costActions: [...EXPRESS_SUBSCRIPTION_ACTIONS], costScope: subscriptionScope,
    providers: [...EXPRESS_PROVIDER_NAMESPACES], retainedBeyondCurrent: [...(input.retained ?? [])],
  };
  return { ...value, digest: createHash('sha256').update(JSON.stringify(value)).digest('hex') };
}

export interface ExpressActor { userId: string; session: string; kind: 'app' | 'guest' }
export const expressActorBinding = (ctx: OrgContext, actor: ExpressActor): string =>
  stateDigest(JSON.stringify([ctx.orgId, actor.kind, actor.userId, actor.session]));

export const EXPRESS_ARM_PORT = Symbol('EXPRESS_ARM_PORT');

/**
 * The default port: MOCKED, and honest about it.
 *
 * `discover` returns a plausible snapshot so every UI state downstream can be built and demoed. `grant` REFUSES,
 * because a fake success would be the worst possible default — the wizard would show "connected" for an account
 * that can do nothing, and the lie would only surface the first time a real operation ran.
 */
@Injectable()
export class MockedExpressArmPort implements ExpressArmPort {
  grantReadiness(): 'configuration-required' { return 'configuration-required'; }
  async discover(): Promise<DiscoveryResultV1> { throw new BadRequestException('Express is unconfigured'); }

  async grant(): Promise<ExpressGrantEvidenceV1> {
    throw new BadRequestException(
      'express grant writes to the customer Azure (role definition + role assignment) and is owner-gated per run ' +
        '(CLAUDE.md R5/R6). No live ARM implementation is wired yet — every other step of the flow works.',
    );
  }
}

/**
 * Express connect (design/OAUTH-EXPRESS-CONNECT-DESIGN.md), owner-approved 2026-07-27.
 *
 * The service OWNS NO RULES. Every state change goes through `applyExpressEvent`, which is total over
 * (state × event) — so an impossible event is REFUSED with a reason rather than silently ignored, and the wizard
 * can render why. Duplicating any of that logic here is what would let the UI and the machine drift apart.
 */
@Injectable()
export class ExpressConnectService {
  private readonly log = new Logger(ExpressConnectService.name);

  constructor(
    private readonly attempts: ExpressAttemptRepo,
    private readonly handoffs: ExpressHandoffRepo,
    private readonly accounts: MongoAccountsRepo,
    private readonly oauthStates: ExpressOAuthStateRepo,
    private readonly consents: ExpressConsentRepo,
    private readonly tenants: TenantResolver,
    @Optional() @Inject(EXPRESS_ARM_PORT) private readonly arm: ExpressArmPort = new MockedExpressArmPort(),
    /**
     * The token endpoint seam. `@Optional` with a REFUSING default, matching the ARM port beside it: a build that
     * never configured a client gets something that says so, not something that pretends.
     */
    @Optional() @Inject(EXPRESS_TOKEN_ENDPOINT)
    private readonly tokens: ExpressTokenEndpointPort = new UnconfiguredTokenEndpoint(),
    @Optional() private readonly crypto?: CryptoService,
    @Optional() private readonly operations?: ExpressGrantOperationRepo,
    @Optional() private readonly identity?: ExpressTokenReader,
    @Optional() private readonly broker?: ExpressTokenBroker,
    @Optional() private readonly audit?: MongoAuditRepo,
    @Optional() private readonly orgs?: OrgService,
    @Optional() private readonly interactive?: AzureInteractiveConnectService,
    /** GRANT-1 W2: the per-target lease. Registered in `MtOnboardingModule`; a grant refuses loudly without it. */
    @Optional() private readonly leases?: ExpressTargetLeaseRepo,
    @Optional() private readonly newNames?: NewNamesGuard,
  ) {}

  availability(): ExpressAvailabilityV1 {
    const reason = !expressConfig() ? 'configuration-required'
      : !this.crypto?.ready ? 'credential-storage-unavailable'
        : this.arm.grantReadiness();
    return { ready: reason === 'ready', reason };
  }
  private requireReady(): void {
    const status = this.availability();
    if (status.ready) return;
    const message = status.reason === 'permission-grants-disabled'
      ? 'Azure permission creation is disabled by this application administrator. No Azure changes were started; contact support before retrying.'
      : status.reason === 'credential-storage-unavailable'
        ? 'Secure Azure credential storage is unavailable. No Azure changes were started; contact support.'
        : 'Express is unconfigured; an operator must configure client credentials and explicit HTTPS callback URIs';
    throw new ServiceUnavailableException({ code: `express-${status.reason}`, message });
  }

  private async requireNewAccountAvailable(ctx: OrgContext, target: ExpressCreateAccountCheck): Promise<void> {
    const conflict = await this.accounts.findExpressCreateConflict(ctx, target);
    if (!conflict) return;
    throw new ConflictException({ code: 'express-account-conflict', reason: conflict.kind, accountId: conflict.accountId,
      message: conflict.kind === 'scope'
        ? 'An Express account already exists for this Azure scope. Open that account in Manage to verify or reconnect it.'
        : 'An account with this name already exists. Open that account in Manage, or choose a different connection name before starting again.' });
  }

  private async requireBoundAccount(ctx: OrgContext, doc: ExpressAttemptDoc, scope?: string, principalId?: string): Promise<void> {
    if (!doc.accountId) return;
    const binding = doc.accountBinding;
    const account = await this.accounts.get(ctx, doc.accountId);
    if (!binding || binding.accountId !== doc.accountId || binding.orgId !== ctx.orgId || !matchesExpressAccount(binding, account)
      || binding.clientId.toLowerCase() !== requireExpressConfig().clientId.toLowerCase()
      || (doc.consentedTenantId != null && binding.tenantId.toLowerCase() !== doc.consentedTenantId.toLowerCase())
      || (scope != null && boundExpressScope(binding).toLowerCase() !== scope.toLowerCase())
      || (principalId != null && binding.principalId.toLowerCase() !== principalId.toLowerCase())) {
      throw new ConflictException('The existing connection changed or this older attempt has no identity binding. Restart permission setup from the saved connection.');
    }
  }

  /**
   * Redeem a code for identity routing or ARM authorization. Only the ARM leg takes tokens into custody
   * (EXPRESS-TOKEN-CUSTODY, `CUSTODY=ONAY; REFRESH=EVET`). Identity proof only selects a subsequent authority.
   *
   * THE ORDER HERE IS THE SECURITY. The callback is judged first, against a request WE issued; only then is the
   * code redeemed; only then is anything stored. Redeeming before judging would spend a code on a callback we had
   * no reason to trust, and storing before redeeming would leave a half-record behind on every failure.
   *
   * WHAT IS STORED IS CIPHERTEXT. The plaintext exists as a local for the length of this method and is never
   * returned, logged, or put on the attempt view — the view has no field for it, which is deliberate: a token
   * that cannot be named in a response cannot leak through one by accident.
   */
  async redeemAuthorizationCode(
    ctx: OrgContext, attemptId: string, params: { code?: string; state?: string; error?: string }, actor?: ExpressActor,
  ): Promise<ExpressConnectAttemptV1> {
    const doc = await this.mustGet(ctx, attemptId);
    this.assertActor(ctx, doc, actor);
    const verdict = verifyCodeCallback(doc.codeRequest, {...params, state: params.state ? stateDigest(params.state) : undefined}, Date.now());
    if (!verdict.ok) throw new BadRequestException(`authorization code ${verdict.reason}`);
    if (!this.crypto?.ready || !this.identity) throw new BadRequestException('token custody is unavailable');
    const claimed = await this.attempts.consumeCodeRequest(ctx, attemptId, doc.codeRequest!.state);
    if (!claimed) throw new BadRequestException('authorization code state-consumed');
    const pending = claimed.codeRequest!;
    const redemption = {tenantId:pending.expectedTenantId, code:verdict.code,
      codeVerifier:this.crypto.decrypt(pending.verifier), redirectUri:pending.redirectUri!};
    if (pending.purpose === 'identity') {
      if (pending.expectedTenantId !== 'common' || actor!.kind !== 'app' || claimed.consentedTenantId) {
        throw new BadRequestException('invalid identity routing request');
      }
      const identity = await this.tokens.redeemIdentity(redemption);
      if (!identity.idToken || !pending.nonce) throw new BadRequestException('authorization returned no identity proof');
      const routed = await this.identity.routingFrom(identity.idToken, pending.nonce);
      const tenantId = routed.tid.toLowerCase();
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(tenantId)) {
        throw new BadRequestException('authorization returned an invalid directory');
      }
      const current = await this.mustGet(ctx, attemptId);
      this.assertActor(ctx, current, actor);
      if (current.state !== claimed.state || current.generation !== pending.generation ||
          current.codeRequest?.state !== pending.state || !current.codeRequest.consumedAt) {
        throw new BadRequestException('the authorization attempt changed during identity routing');
      }
      if (isPersonalAccountTenant(tenantId)) {
        const saved = await this.attempts.patchLive(ctx, attemptId, current.state, {
          state: 'failed', failureReason: 'azure-directory-required', pendingExchange: null,
          codeRequest: null, azureToken: null, generation: (current.generation ?? 1) + 1,
        }, { generation: pending.generation, codeState: pending.state, transition: 'personal-directory' });
        if (!saved) throw new BadRequestException('the authorization attempt changed during identity routing');
        return toView(saved);
      }
      // The identity proof routes a fresh request. It never authorizes ARM or enters credential custody.
      return this.issueCode(ctx, current, actor!, tenantId, 'arm', { continuation: pending, loginHint: routed.loginHint });
    }
    // Requests stored before the identity phase existed retain their ARM semantics.
    const grant = await this.tokens.redeem(redemption);
    if (!grant.idToken || !pending.nonce) throw new BadRequestException('authorization returned no identity proof');
    const proof = pending.expectedOid ? await this.identity.identityFrom(grant.idToken, pending.nonce) : undefined;
    const tenantId = proof?.tid ?? await this.identity.tenantFrom(grant.idToken, pending.nonce);
    if (pending.expectedOid && (actor!.kind !== 'app' || proof?.oid !== pending.expectedOid)) {
      throw new BadRequestException('Microsoft returned a different account; connect the selected account again');
    }
    if (isPersonalAccountTenant(tenantId)) throw new PersonalAccountSignedInError();
    if (pending.expectedTenantId !== 'organizations' && tenantId !== pending.expectedTenantId) throw new BadRequestException('authorization tenant mismatch');
    if (doc.consentedTenantId && tenantId !== doc.consentedTenantId) throw new BadRequestException('handoff tenant mismatch');
    const stored = await this.attempts.storeAzureToken(ctx, attemptId, {
      accessEnc:this.crypto.encrypt(grant.accessToken), refreshEnc:grant.refreshToken ? this.crypto.encrypt(grant.refreshToken) : null,
      expiresAt:grant.expiresAt, scope:grant.scope,
    }, pending.generation);
    if (!stored) throw new BadRequestException('the authorization attempt changed before token publication');
    // A guest has only the remaining subscription-admin step, never permission to replace the tenant approval.
    if (actor!.kind === 'guest') {
      const saved = await this.attempts.patchLive(ctx,attemptId,doc.state,{state:'granting',pendingExchange:null},{transition:'guest-authorized'});
      if (!saved) throw new BadRequestException('the handoff attempt changed');
      return toView(saved);
    }
    const raw = newConsentState();
    const saved = await this.attempts.patchLive(ctx,attemptId,doc.state,{consentedTenantId:tenantId,
      pendingExchange:'admin-consent', consent:{state:stateDigest(raw),expectedTenantId:tenantId,issuedAtMs:Date.now(),consumedAt:null}},
      {transition:'arm-authorized'});
    if (!saved) throw new BadRequestException('the authorization attempt changed');
    await this.oauthStates.issue({state:raw,orgId:ctx.orgId,attemptId,kind:'consent',bindingHash:expressActorBinding(ctx,actor!),generation:doc.generation});
    return {...toView(saved),consentUrl:this.consentUrlFor(tenantId,raw)};
  }

  /** Where Entra returns the customer. One place, so the value sent and the value redeemed cannot drift apart. */
  private redirectUriFor(): string { return requireExpressConfig().codeRedirectUri; }

  /**
   * S1 → S2: open an attempt and move it to `awaiting-admin-consent`.
   *
   * TWO ENTRY POINTS, because express is how a customer connects a subscription they have NOT added yet as well as
   * how they upgrade one they have. With no account the target details ride the attempt and the record is created
   * only once the grant lands — see `grant`. Creating it here would leave a half-real account behind every time
   * somebody opened the flow and changed their mind.
   */
  async start(ctx: OrgContext,
    target: ({accountId:string}|{pendingAccount:{name:string}}|{interactiveConnection:string}) & {tenantId?:string|null}, actor?: ExpressActor,
  ): Promise<ExpressConnectAttemptV1> {
    this.requireReady();
    if (!actor || actor.kind !== 'app' || !actor.userId || !actor.session) throw new BadRequestException('sign in before connecting Azure');
    if (!this.crypto?.ready) throw new BadRequestException('token custody is unavailable');
    let bridged: Awaited<ReturnType<AzureInteractiveConnectService['automationContext']>> | undefined;
    if ('interactiveConnection' in target) {
      if ('accountId' in target || 'pendingAccount' in target || target.tenantId != null || !/^[0-9a-f]{48}$/.test(target.interactiveConnection) || !this.interactive) {
        throw new BadRequestException('Select one Microsoft connection from this application session');
      }
      bridged = await this.interactive.automationContext({ ...actor, orgId: ctx.orgId }, target.interactiveConnection);
    }
    let tenantId = target.tenantId === undefined || target.tenantId === null ? 'common' : target.tenantId.trim().toLowerCase();
    let accountBinding: ExpressAccountBinding | undefined;
    // The names this setup installs: the saved connection's own generation, or the one new connections get today.
    let nameGeneration: NameGeneration = NEW_CONNECTION_GENERATION;
    if (bridged) tenantId = bridged.tenantId.toLowerCase();
    if ('accountId' in target) {
      const account = await this.accounts.get(ctx,target.accountId);
      if (!account) throw new NotFoundException('no such account');
      accountBinding = bindExpressAccount(account) ?? undefined;
      if (!accountBinding || accountBinding.accountId !== target.accountId || accountBinding.orgId !== ctx.orgId
        || accountBinding.clientId.toLowerCase() !== requireExpressConfig().clientId.toLowerCase()) {
        throw new ConflictException('Only the saved Express application identity can be reauthorized. Open the matching connection or create a separate connection.');
      }
      const stored = generationOf(account.spOrgNonce);
      if (stored === null) throw new ConflictException('The saved connection has no valid ownership code. Create a separate connection.');
      nameGeneration = stored;
      tenantId = account.azureTenantId;
    }
    if (target.tenantId !== undefined && target.tenantId !== null && (!isTenantRef(target.tenantId) || isPersonalAccountTenant(target.tenantId.trim()))) {
      throw new BadRequestException('Enter an Azure directory ID or verified domain');
    }
    if (tenantId !== 'common' || 'accountId' in target) {
      if (!isTenantRef(tenantId)) throw new BadRequestException('invalid tenant reference');
      if (isPersonalAccountTenant(tenantId)) throw new BadRequestException('Enter an Azure directory ID or verified domain');
      const resolved = await this.tenants.toTenantId(tenantId);
      if (!resolved || isPersonalAccountTenant(resolved)) throw new BadRequestException('that Azure directory could not be resolved');
      tenantId = resolved.toLowerCase();
    }
    if (bridged) await this.requireNewAccountAvailable(ctx, { name: bridged.name,
      scope: { clientId: requireExpressConfig().clientId, tenantId, ...bridged.scope } });
    else if ('pendingAccount' in target) await this.requireNewAccountAvailable(ctx, { name: target.pendingAccount.name });
    const names = await allowNames(this.newNames, nameGeneration);
    const doc = await this.attempts.create(ctx, accountBinding ? { accountId: accountBinding.accountId, accountBinding, nameGeneration: names }
      : { pendingAccount: { name: bridged ? bridged.name : (target as { pendingAccount: { name: string } }).pendingAccount.name }, nameGeneration: names });
    if (bridged) {
      const suggestedScope = `/subscriptions/${bridged.scope.subscriptionId}${bridged.scope.resourceGroup ? `/resourceGroups/${bridged.scope.resourceGroup}` : ''}`;
      const saved = await this.attempts.patchLive(ctx, doc._id, doc.state, { suggestedScope }, { transition: 'setup-annotated' });
      if (!saved) throw new BadRequestException('the connection changed before authorization started');
      doc.suggestedScope = suggestedScope;
    }
    await this.audit?.append(ctx,{actorUserId:ctx.userId,action:'cloud.connection.started',providerEventId:`${doc._id}:started`,
      detail:JSON.stringify({provider:'azure',route:'express',attemptId:doc._id}),occurredAt:doc.startedAt});
    if (bridged && 'interactiveConnection' in target) {
      const adopted = await this.adoptInteractiveAccess(ctx, doc, actor, target.interactiveConnection, tenantId, bridged.oid);
      if (adopted) return adopted;
    }
    return this.issueCode(ctx,doc,actor,tenantId,tenantId === 'common' ? 'identity' : 'arm',{ expectedOid: bridged?.oid });
  }

  /**
   * W5 TOKEN=REUSE (owner, 2026-10-04) — the setup adopts the Azure access its Microsoft connection already holds.
   *
   * Before this, a setup started from a Microsoft connection sent the person to Microsoft AGAIN for the very same
   * delegated ARM token: same application, same directory, same person. The hand-over is refused — and the ordinary
   * sign-in follows — unless all three match, the connection's access is live, and the token is stored before any
   * approval request goes out (an approval with no token behind it would lead to a setup that cannot grant).
   * Custody is the setup's existing custody: encrypted, deleted at every terminal state and when the window closes.
   */
  private async adoptInteractiveAccess(ctx: OrgContext, doc: ExpressAttemptDoc, actor: ExpressActor, connectionId: string,
    tenantId: string, oid: string): Promise<ExpressConnectAttemptV1 | null> {
    if (!this.interactive || !this.crypto?.ready || actor.kind !== 'app') return null;
    const access = await this.interactive.handOverAzureAccess({ userId: actor.userId, orgId: ctx.orgId, session: actor.session }, connectionId,
      { clientId: requireExpressConfig().clientId, tenantId, oid }).catch((error: unknown) => {
        // Not fatal — the ordinary sign-in follows — but never silent (review F10).
        this.log.warn(`express access hand-over unavailable attempt=${doc._id} reason=${error instanceof Error ? error.name : 'unknown'}`);
        return null;
      });
    if (!access) return null;
    const opened = await this.attempts.patchLive(ctx, doc._id, doc.state, {
      state: 'awaiting-admin-consent', pendingExchange: 'admin-consent', consentedTenantId: tenantId, codeRequest: null,
      actor: { ...actor, session: expressActorBinding(ctx, actor) }, initiatingUserId: doc.initiatingUserId || actor.userId,
    }, { generation: doc.generation, transition: 'access-handed-over' });
    if (!opened) return null;
    const stored = await this.attempts.storeAzureToken(ctx, doc._id, {
      accessEnc: this.crypto.encrypt(access.accessToken), refreshEnc: access.refreshToken ? this.crypto.encrypt(access.refreshToken) : null,
      expiresAt: access.expiresAt, scope: ARM_USER_IMPERSONATION,
    }, doc.generation);
    // Could not take custody: fall back to the ordinary sign-in for the same setup, rather than an approval with no token.
    if (!stored) return this.issueCode(ctx, opened, actor, tenantId, 'arm', { expectedOid: oid });
    const raw = newConsentState();
    const saved = await this.attempts.patchLive(ctx, doc._id, opened.state, {
      consent: { state: stateDigest(raw), expectedTenantId: tenantId, issuedAtMs: Date.now(), consumedAt: null },
    }, { generation: doc.generation, transition: 'arm-authorized' });
    if (!saved) throw new BadRequestException('the authorization attempt changed');
    await this.oauthStates.issue({ state: raw, orgId: ctx.orgId, attemptId: doc._id, kind: 'consent', bindingHash: expressActorBinding(ctx, actor), generation: doc.generation });
    await this.audit?.append(ctx, { actorUserId: ctx.userId, action: 'cloud.connection.access-handed-over',
      providerEventId: `${doc._id}:access-handed-over`, occurredAt: new Date(),
      detail: JSON.stringify({ provider: 'azure', route: 'express', attemptId: doc._id, source: 'microsoft-connection' }) });
    return { ...toView(saved), consentUrl: this.consentUrlFor(tenantId, raw) };
  }

  async issueCode(ctx: OrgContext, doc: ExpressAttemptDoc, actor: ExpressActor, tenantId: string,
    purpose: CodePurpose = 'arm',
    opts: {
      continuation?: NonNullable<ExpressAttemptDoc['codeRequest']>;
      expectedOid?: string;
      /** A new working window for this setup, written in the SAME patch that issues the sign-in (W1). */
      windowUntil?: Date;
      /** The account Microsoft verified on the previous leg — a hint only (W5). */
      loginHint?: string;
      /** Retire an outstanding approval request, so it cannot complete a setup that has no token (review N4). */
      retireApproval?: boolean;
    } = {},
  ): Promise<ExpressConnectAttemptV1> {
    const { continuation, expectedOid, windowUntil, loginHint, retireApproval } = opts;
    const config = requireExpressConfig();
    const redirectUri = actor.kind === 'guest' ? config.handoffCodeRedirectUri : config.codeRedirectUri;
    if (!redirectUri || !this.crypto?.ready) throw new BadRequestException('this Express authorization route is unconfigured');
    const state = newCodeState(); const verifier = newCodeVerifier(); const nonce = newSigninNonce();
    const saved = await this.attempts.patchLive(ctx,doc._id,doc.state,{
      state:actor.kind === 'guest' ? 'awaiting-subscription-admin' : 'awaiting-admin-consent',pendingExchange:'authorization-code',
      actor:{...actor,session:expressActorBinding(ctx,actor)},
      ...(windowUntil ? { expiresAt: windowUntil } : {}),
      ...(retireApproval ? { consent: null } : {}),
      ...(actor.kind === 'app' ? {initiatingUserId:doc.initiatingUserId || actor.userId} : {}),
      codeRequest:{state:stateDigest(state),verifier:this.crypto.encrypt(verifier),nonce,expectedTenantId:tenantId,
        redirectUri,generation:doc.generation,purpose,issuedAtMs:Date.now(),consumedAt:null,
        ...(expectedOid && actor.kind === 'app' ? { expectedOid } : {})},
    }, { generation: doc.generation, ...(continuation ? { codeState: continuation.state } : {}),
      transition: actor.kind === 'guest' ? 'guest-authorization-issued' : 'authorization-issued' });
    if (!saved) throw new BadRequestException('attempt changed before authorization started');
    await this.oauthStates.issue({state,orgId:ctx.orgId,attemptId:doc._id,kind:'code',bindingHash:expressActorBinding(ctx,actor),generation:doc.generation});
    if (continuation) {
      const current = await this.mustGet(ctx, doc._id);
      this.assertActor(ctx, current, actor);
      if (current.state !== saved.state || current.generation !== doc.generation ||
          current.codeRequest?.state !== stateDigest(state) || current.codeRequest.consumedAt) {
        throw new BadRequestException('the authorization attempt changed before continuation');
      }
    }
    return {...toView(saved), authorizationUrl:buildAuthorizationUrl({tenantId,clientId:config.clientId,redirectUri,
      state,nonce,codeChallenge:codeChallengeFor(verifier),purpose,selectAccount: !continuation && !expectedOid,loginHint})};
  }

  private assertActor(ctx: OrgContext, doc: ExpressAttemptDoc, actor?: ExpressActor): void {
    if (!actor || !doc.actor || doc.actor.kind !== actor.kind || doc.actor.userId !== actor.userId ||
        doc.actor.session !== expressActorBinding(ctx,actor) || (doc.expiresAt && doc.expiresAt.getTime() <= Date.now())) {
      throw new BadRequestException('this authorization belongs to a different or expired application session');
    }
  }

  /**
   * Build the admin-consent URL, or say plainly why it cannot be built.
   *
   * REFUSES rather than emitting a placeholder: a link missing the application id or redirect address sends the
   * customer to a Microsoft error page carrying our name, which reads as a broken product rather than an
   * unconfigured one.
   */
  private consentUrlFor(tenantId: string | null, state: string): string {
    const config = requireExpressConfig();
    return buildConsentUrl({tenantId,clientId:config.clientId,redirectUri:config.consentRedirectUri,state});
  }
  private requireClientId(): string { return requireExpressConfig().clientId; }
  private signinRedirectUri(): string { return requireExpressConfig().codeRedirectUri; }

  /**
   * The SIGN-IN callback — where the directory is learned.
   *
   * Two independent checks, in this order and for different reasons: the `state` proves the callback answers a
   * request we made (an identity token nobody asked for proves nothing, however valid its signature), and the
   * caller then validates the token itself against the `nonce` we minted. Only after both does a directory id
   * become a fact about this attempt.
   */
  async signinCallback(
    ctx: OrgContext,
    attemptId: string,
    params: SigninCallbackParams,
    /** Validates the identity token and returns its `tid`. Injected so this service holds no JWKS/crypto concern. */
    readTenantFromToken: (idToken: string, expectedNonce: string) => Promise<string>,
  ): Promise<ExpressConnectAttemptV1 & { consentUrl?: string }> {
    const doc = await this.mustGet(ctx, attemptId);
    if (doc.schemaVersion === 2) throw new BadRequestException('implicit sign-in was retired; restart authorization');
    const verdict = verifySigninState(doc.signin, params, Date.now());
    if (!verdict.ok) throw new BadRequestException(`sign-in callback refused: ${verdict.reason}`);

    const tenantId = await readTenantFromToken(params.id_token as string, (doc.signin as { nonce: string }).nonce);
    if (!isTenantRef(tenantId)) throw new BadRequestException('the identity token carried no usable directory id');

    /**
     * A PERSONAL account is a valid sign-in and a useless one here.
     *
     * Microsoft reports the same fixed pseudo-directory for every personal account; it is not an organisation, and
     * admin consent rejects it by name (`AADSTS9002328`). Building the consent URL anyway would send the customer
     * to a Microsoft error page that says nothing about what they actually did wrong — which is what happened on
     * 2026-08-09. Refusing HERE lets the surface say the one useful thing: sign in with the work or school account
     * for the organisation you want to connect.
     */
    if (isPersonalAccountTenant(tenantId)) {
      throw new PersonalAccountSignedInError();
    }

    // Consume the sign-in state before issuing the consent request, so a replay cannot mint a second one.
    const consentState = newConsentState();
    const saved = await this.attempts.patchLive(ctx, attemptId, doc.state, {
      signin: doc.signin ? { ...doc.signin, consumedAt: new Date() } : null,
      consent: { state: consentState, expectedTenantId: tenantId, issuedAtMs: Date.now(), consumedAt: null },
    }, { transition: 'setup-annotated' });
    await this.oauthStates.issue({ state: consentState, orgId: ctx.orgId, attemptId, kind: 'consent' });
    const consentUrl = this.consentUrlFor(tenantId, consentState);
    return { ...toView(saved ?? doc), consentUrl };
  }

  /**
   * The Entra admin-consent CALLBACK — the only path that may report a consent.
   *
   * It replaces a route that took an org-admin's word for it. The verification is pure and exhaustively tested
   * (`express-consent.ts`): single-use state we issued, an explicit approval rather than a decline, and the tenant
   * the attempt was pinned to.
   */
  async consentCallback(ctx: OrgContext, attemptId: string, params: ConsentCallbackParams, actor?: ExpressActor): Promise<ExpressConnectAttemptV1> {
    const doc = await this.mustGet(ctx,attemptId); this.assertActor(ctx,doc,actor);
    const verdict = verifyConsentCallback(doc.consent,{...params,state:params.state ? stateDigest(params.state) : undefined},Date.now());
    if (!verdict.ok) {
      if (!verdict.declined) throw new BadRequestException(`consent callback refused: ${verdict.reason}`);
      const saved = await this.attempts.patchLive(ctx,attemptId,doc.state,{state:'failed',failureReason:'consent-declined',pendingExchange:null},{transition:'consent-declined'});
      return toView(saved ?? doc);
    }
    if (verdict.tenantId !== doc.consentedTenantId) throw new BadRequestException('consent tenant mismatch');
    // The query is an echo, not identity evidence. The verified code identity is the tenant authority.
    await this.consents.record(ctx,verdict.tenantId,attemptId);
    const saved = await this.attempts.patchLive(ctx,attemptId,doc.state,{state:'granting',pendingExchange:null,
      consent:doc.consent ? {...doc.consent,consumedAt:new Date()} : null},{transition:'consent-verified'});
    if (!saved) throw new BadRequestException('consent attempt changed');
    return toView(saved);
  }

  /** Every surface reads this — the attempt's own state is what decides which of S1–S5 to render. */
  async get(ctx: OrgContext, attemptId: string): Promise<ExpressConnectAttemptV1> {
    const doc = await this.attempts.get(ctx, attemptId);
    if (!doc) throw new NotFoundException('no such attempt');
    return toView(doc);
  }

  /** The directories this org may add another subscription in without approving again. */
  /**
   * U01 — `verified` travels with each directory, because dropping it here is what let the wizard claim an
   * approval the backend had NOT verified.
   *
   * The repository has always returned it, and said in its own comment why: "presenting an unverified
   * observation as an approval would move the false claim from the database into the UI rather than removing
   * it." The claim moved anyway, because this signature discarded the field one layer above the store — a
   * reminder that a truthful record only stays truthful if every layer that carries it keeps the distinction.
   */
  async connectedDirectories(ctx: OrgContext): Promise<Array<{ tenantId: string; grantedAt: string; verified: boolean }>> {
    return this.consents.list(ctx);
  }

  async list(ctx: OrgContext): Promise<ExpressConnectAttemptV1[]> {
    return (await this.attempts.listForOrg(ctx)).map(toView);
  }

  /**
   * S2 — the customer came back from Microsoft.
   *
   * `signerCanAssignRoles` is the two-administrator fork and is NOT a detail: the same consent lands in `granting`
   * for a signer who can assign roles and in a WAIT for one who cannot. Getting it wrong produces either a dead end
   * or a grant that was always going to be refused.
   */
  async consentReturned(
    ctx: OrgContext, attemptId: string, outcome: 'granted' | 'declined', signerCanAssignRoles = false,
    /** The tenant that consented, as reported by the callback. LEARNED, never typed by the operator. */
    consentedTenantId?: string,
  ): Promise<ExpressConnectAttemptV1> {
    const doc = await this.mustGet(ctx, attemptId);

    if (doc.schemaVersion === 2) throw new BadRequestException('consent cannot be self-reported; complete the authorization code flow');

    /**
     * CALLER-ASSERTED CONSENT IS REFUSED unless this deployment has explicitly enabled the simulator.
     *
     * This route was reachable by any org-admin and took their word for it: no redirect to Microsoft, no
     * single-use state we issued, no reply verified as coming back for that request from the expected directory.
     * That is precisely the hole `MtOnboardingService.complete` already refuses for Azure — it would "register an
     * account with a fabricated `pending-consent` identity that bypassed EVERY consent check". It does not matter
     * whether an operator would lie; the flow had no way to tell, which is what makes it a bypass rather than a
     * trust decision.
     *
     * The real arm is the Entra admin-consent callback (the pattern the bind flow already implements). Until that
     * is wired, this refuses in any deployment where the simulator is not deliberately turned on.
     */
    if (!expressConsentSimulatorEnabled()) {
      throw new BadRequestException(
        'consent cannot be self-reported: it must arrive on the verified Entra admin-consent callback ' +
          '(single-use state + tenant check). No callback is wired yet — set EXPRESS_CONSENT_SIMULATOR=true for a ' +
          'demo/mock deployment only.',
      );
    }

    const event: ExpressEvent = outcome === 'declined'
      ? { kind: 'consent-declined' }
      : { kind: 'consent-granted', signerCanAssignRoles };
    const t = applyExpressEvent(doc.state, event);
    if (t.refused) throw new BadRequestException(t.refused);
    if (outcome === 'declined') {
      const saved = await this.attempts.patchLive(ctx, attemptId, doc.state, {
        state: t.state, failureReason: t.failureReason, pendingExchange: null,
      }, { transition: 'consent-declined' });
      return toView(saved ?? doc);
    }
    return this.applyConsentGranted(ctx, attemptId, signerCanAssignRoles, consentedTenantId);
  }

  /**
   * The ONE place a granted consent moves an attempt — shared by the verified callback and the demo simulator, so
   * the two can never drift into behaving differently.
   */
  private async applyConsentGranted(
    ctx: OrgContext, attemptId: string, signerCanAssignRoles: boolean, consentedTenantId?: string,
  ): Promise<ExpressConnectAttemptV1> {
    const doc = await this.mustGet(ctx, attemptId);
    const t = applyExpressEvent(doc.state, { kind: 'consent-granted', signerCanAssignRoles });
    if (t.refused) throw new BadRequestException(t.refused);

    let handoffId: string | null = doc.handoffId;
    let handoffToken: string | null = null;
    let linkExpiry: Date | null = null;
    if (t.needsHandoff) {
      // Issued BEFORE the state is written so an attempt can never sit in `awaiting-subscription-admin` with no way
      // to make progress — the dead end §5.5 forbids.
      handoffId = 'hf' + randomBytes(12).toString('hex');
      const issued = await this.handoffs.issue(ctx, { handoffId, accountId: handoffSubject(doc), attemptId });
      handoffToken = issued.rawToken; // returned ONCE; only its SHA-256 is stored
      linkExpiry = new Date(issued.expiresAt);
    }

    const saved = await this.attempts.patchLive(ctx, attemptId, doc.state, {
      state: t.state,
      failureReason: t.failureReason,
      handoffId,
      pendingExchange: t.state === 'granting' ? 'authorization-code' : null,
      ...(consentedTenantId ? { consentedTenantId } : {}),
      // Same rule as `handoff`: the setup stays open exactly as long as the link it gave out (W1).
      ...(linkExpiry ? { expiresAt: linkExpiry } : {}),
    }, { transition: 'consent-simulated' });
    if (!saved) throw new BadRequestException('attempt changed while being updated — reload and retry');
    const view = toView(saved);
    return handoffToken ? ({ ...view, handoffToken } as ExpressConnectAttemptV1 & { handoffToken: string }) : view;
  }

  /** S3 — the read-only snapshot that makes an honest scope list possible. Writes nothing to the customer's Azure. */
  async discover(ctx: OrgContext, attemptId: string, subscriptionId?: string): Promise<DiscoveryResultV1> {
    const doc = await this.mustGet(ctx,attemptId);
    if (doc.state !== 'granting' || doc.operation) throw new BadRequestException('authorization must complete before discovery; a started grant must keep its original preview');
    await this.requireBoundAccount(ctx, doc);
    if (doc.accountBinding && subscriptionId && subscriptionId.toLowerCase() !== doc.accountBinding.subscriptionId.toLowerCase()) {
      throw new BadRequestException('Reauthorization must keep the saved subscription and machine scope');
    }
    const result = await this.arm.discover(ctx.orgId,doc._id,subscriptionId || doc.accountBinding?.subscriptionId || doc.selectedSubscriptionId || undefined);
    const saved = await this.attempts.patchLive(ctx,attemptId,doc.state,{subscriptions:result.subscriptions,
      selectedSubscriptionId:result.subscriptionId || null,scope:null,preview:null,
      discovery:{visibleResourceGroups:[...result.visibleResourceGroups],signerCanAssignRoles:result.signerCanAssignRoles,observedAt:new Date(result.observedAt)}},
      {transition:'setup-annotated'});
    if (!saved) throw new BadRequestException('attempt changed during discovery');
    if (result.subscriptionId) await this.audit?.append(ctx,{actorUserId:ctx.userId||'express-guest',
      action:'cloud.connection.first-inventory',providerEventId:`${doc._id}:first-inventory`,
      detail:JSON.stringify({provider:'azure',route:'express',attemptId:doc._id,credential:'installer',inventory:'resource-groups',subscriptionId:result.subscriptionId}),
      occurredAt:new Date(result.observedAt),confirmedByApi:true});
    return result;
  }

  async chooseScope(ctx: OrgContext, attemptId: string, scope: string): Promise<ExpressConnectAttemptV1> {
    const doc = await this.mustGet(ctx,attemptId);
    await this.requireBoundAccount(ctx, doc, scope);
    const parsed = /^\/subscriptions\/([0-9a-f-]{36})(?:\/resourceGroups\/([A-Za-z0-9._()-]{1,90}))?$/i.exec(scope);
    if (doc.state !== 'granting' || !parsed || parsed[1] !== doc.selectedSubscriptionId || !doc.discovery ||
      (parsed[2] && !doc.discovery.visibleResourceGroups.includes(parsed[2])) || doc.operation) throw new BadRequestException('choose a scope from fresh discovery before granting');
    const config = requireExpressConfig();
    // Owner answer SCOPE=RG (GRANT-1): manifest v2 grants machine access inside ONE resource group. Refused here,
    // before any preview exists, and again at grant time.
    if (!parsed[2]) throw new BadRequestException(new ExpressScopeRefused().message);
    const preview = expressPreviewV3({ tenantId: doc.consentedTenantId!, clientId: config.clientId, subscriptionId: parsed[1], scope,
      retained: await this.retainedOnTarget(ctx, doc), names: doc.nameGeneration ?? 1 });
    const saved = await this.attempts.patchLive(ctx,attemptId,doc.state,{scope,preview},{transition:'setup-annotated'});
    if (!saved) throw new BadRequestException('attempt changed before preview');
    return toView(saved);
  }

  /** S4 — the second administrator opened the link. Verified and consumed by the handoff repo, then the machine moves. */
  async resumeFromHandoff(ctx: OrgContext, attemptId: string, rawToken: string): Promise<ExpressConnectAttemptV1> {
    const doc = await this.mustGet(ctx, attemptId);
    if (doc.schemaVersion === 2) throw new BadRequestException('open the private administrator link to authorize in its own browser session');
    if (!doc.handoffId) throw new BadRequestException('this attempt has no handoff outstanding');
    const consumed = await this.handoffs.consume(ctx, doc.handoffId, rawToken, handoffSubject(doc));
    if (!consumed.ok) {
      // 'expired' | 'replayed' | 'not-found' are DISTINCT outcomes with distinct operator meanings (S4), so the
      // reason is passed through rather than flattened into a generic failure.
      throw new BadRequestException(`handoff ${consumed.reason}`);
    }
    const t = applyExpressEvent(doc.state, { kind: 'admin-resumed' });
    if (t.refused) throw new BadRequestException(t.refused);
    const saved = await this.attempts.patchLive(ctx, attemptId, doc.state, {
      state: t.state, pendingExchange: 'authorization-code',
    }, { transition: 'admin-resumed' });
    if (!saved) throw new BadRequestException('attempt changed while being updated — reload and retry');
    return toView(saved);
  }

  /**
   * W2 — the owner comes back to a setup whose Microsoft link was lost (a reload, a closed tab, a lost response).
   *
   * The link is not stored — it carries a raw `state` only its digest may rest — so the page could only offer
   * "restart", which opened a NEW setup and orphaned this one. Re-issuing gives the SAME setup a fresh request: a new
   * `state`, verifier and nonce replace the old ones (so the lost link can no longer complete), for the same person
   * and session, inside the same window. When only the approval is outstanding, a fresh approval request is issued.
   */
  async reissueAuthorization(ctx: OrgContext, attemptId: string, actor?: ExpressActor): Promise<ExpressConnectAttemptV1> {
    const doc = await this.mustGet(ctx, attemptId);
    this.assertActor(ctx, doc, actor);
    if (actor!.kind !== 'app' || doc.state !== 'awaiting-admin-consent') throw new BadRequestException('this setup is not waiting for Microsoft');
    await this.auditReissue(ctx, doc, ctx.userId, doc.pendingExchange === 'admin-consent' ? 'approval' : 'sign-in');
    // Approval alone only when the setup still holds Azure access; otherwise an approval would lead to a setup
    // that cannot grant (review F6), so the sign-in is re-issued instead.
    if (doc.pendingExchange === 'admin-consent' && doc.consentedTenantId && !doc.azureToken) {
      return this.issueCode(ctx, doc, actor!, doc.consentedTenantId, 'arm', { retireApproval: true });
    }
    if (doc.pendingExchange === 'admin-consent' && doc.consentedTenantId) {
      const raw = newConsentState();
      const saved = await this.attempts.patchLive(ctx, attemptId, doc.state, {
        consent: { state: stateDigest(raw), expectedTenantId: doc.consentedTenantId, issuedAtMs: Date.now(), consumedAt: null },
      }, { generation: doc.generation, transition: 'arm-authorized' });
      if (!saved) throw new BadRequestException('the authorization attempt changed');
      await this.oauthStates.issue({ state: raw, orgId: ctx.orgId, attemptId, kind: 'consent', bindingHash: expressActorBinding(ctx, actor!), generation: doc.generation });
      return { ...toView(saved), consentUrl: this.consentUrlFor(doc.consentedTenantId, raw) };
    }
    const pending = doc.codeRequest;
    const tenant = pending?.expectedTenantId ?? 'common';
    return this.issueCode(ctx, doc, actor!, tenant, pending?.purpose ?? (tenant === 'common' ? 'identity' : 'arm'), { expectedOid: pending?.expectedOid });
  }

  /** W2 — the second administrator's Microsoft return was refused: give the same guest session a fresh request. */
  async reissueGuestAuthorization(ctx: OrgContext, attemptId: string, session: string, ip?: string): Promise<ExpressConnectAttemptV1> {
    const doc = await this.mustGet(ctx, attemptId);
    const actor: ExpressActor = { kind: 'guest', userId: 'express-guest', session };
    this.assertActor(ctx, doc, actor);
    await this.assertSponsor(ctx, doc, ip);
    if (doc.state !== 'awaiting-subscription-admin' || !doc.consentedTenantId || doc.operation) throw new BadRequestException('no live administrator handoff');
    await this.auditReissue(ctx, doc, 'express-guest', 'administrator-sign-in');
    return this.issueCode(ctx, doc, actor, doc.consentedTenantId);
  }

  /** One audit row per re-issued Microsoft request (CLAUDE.md: every mutating route leaves an audit row). */
  private async auditReissue(ctx: OrgContext, doc: ExpressAttemptDoc, actorUserId: string, leg: 'approval' | 'sign-in' | 'administrator-sign-in'): Promise<void> {
    const at = new Date();
    await this.audit?.append(ctx, { actorUserId, action: 'cloud.connection.reauthorized',
      providerEventId: `${doc._id}:reauthorized:${at.getTime()}:${randomBytes(4).toString('hex')}`,
      detail: JSON.stringify({ provider: 'azure', route: 'express', attemptId: doc._id, leg }), occurredAt: at });
  }

  async handoff(ctx: OrgContext, attemptId: string): Promise<{attempt:ExpressConnectAttemptV1;handoffToken:string}> {
    if (!expressConfig()?.handoffCodeRedirectUri) throw new BadRequestException('external administrator handoff is unconfigured');
    const doc = await this.mustGet(ctx,attemptId);
    if (!['granting','awaiting-subscription-admin'].includes(doc.state) || doc.operation || !doc.consentedTenantId) throw new BadRequestException('this attempt cannot be handed off');
    const handoffId = `hf${randomBytes(12).toString('hex')}`;
    const issued = await this.handoffs.issue(ctx,{handoffId,accountId:doc._id,attemptId});
    await this.handoffs.revokeGuestSessions(ctx.orgId,attemptId);
    await this.attempts.clearTokens(ctx,attemptId);
    // W1: the link and the setup share one clock. The setup holds NO token while it waits (cleared above), so keeping
    // it open for the link's lifetime extends no custody; it only stops a valid link from opening a dead setup.
    const saved = await this.attempts.patchLive(ctx,attemptId,doc.state,{handoffId,state:'awaiting-subscription-admin',pendingExchange:'authorization-code',codeRequest:null,
      expiresAt:new Date(issued.expiresAt)},{transition:'handoff-issued'});
    if (!saved) throw new BadRequestException('attempt changed before handoff');
    return {attempt:toView(saved),handoffToken:issued.rawToken};
  }

  async redeemHandoff(ctx: OrgContext, attemptId: string, rawToken: string, ip?: string): Promise<{session:string;attempt:ExpressConnectAttemptV1}> {
    const doc = await this.mustGet(ctx,attemptId);
    await this.assertSponsor(ctx,doc,ip);
    if (doc.state !== 'awaiting-subscription-admin' || !doc.handoffId || !doc.consentedTenantId || doc.operation) throw new BadRequestException('no live administrator handoff');
    // Judged BEFORE the one-time link is spent: an expired setup must not cost the administrator their link and a
    // Microsoft sign-in only to be refused on the way back (audit H2, 2026-10-04).
    if (doc.expiresAt && doc.expiresAt.getTime() <= Date.now()) throw new BadRequestException('administrator link expired, used or invalid');
    const result = await this.handoffs.consume(ctx,doc.handoffId,rawToken,doc._id);
    if (!result.ok) throw new BadRequestException('administrator link expired, used or invalid');
    const session = await this.handoffs.createGuestSession(ctx.orgId,attemptId);
    const actor: ExpressActor = {kind:'guest',userId:'express-guest',session};
    const attempt = await this.issueCode(ctx,doc,actor,doc.consentedTenantId,'arm',
      { windowUntil: new Date(Date.now() + CONNECT_LIMITS.expressSetupWindowMs) });
    return {session,attempt};
  }

  async assertGuest(ctx: OrgContext, attemptId: string, session: string, ip?: string): Promise<void> {
    const doc = await this.mustGet(ctx,attemptId);
    this.assertActor(ctx,doc,{kind:'guest',userId:'express-guest',session});
    await this.assertSponsor(ctx,doc,ip);
  }

  private async assertSponsor(ctx: OrgContext, doc: ExpressAttemptDoc, ip?: string): Promise<void> {
    if (!this.orgs || !doc.initiatingUserId) throw new ForbiddenException('administrator link has no active application sponsor');
    const sponsor = await this.orgs.resolveContext(doc.initiatingUserId,ctx.orgId);
    if (sponsor.role !== 'org-admin' || (ip !== undefined && !ipAllowed(ip,sponsor.ipAllowlist))) {
      throw new ForbiddenException('administrator link is no longer authorized by this organization');
    }
  }

  /** S5 — perform the grant. The ONLY step that writes to the customer's Azure, and the only one gated. */
  async grant(ctx: OrgContext, attemptId: string, previewDigest?: string): Promise<ExpressConnectAttemptV1> {
    const doc = await this.mustGet(ctx,attemptId);
    if (doc.state === 'granted') return toView(doc);
    this.requireReady(); // Configuration refusal is not a partial Azure write; do not claim an operation.
    if (!this.leases) throw new ServiceUnavailableException('the Azure setup lease store is not available; no Azure change was started');
    if (!this.operations || !this.broker || !doc.preview || !previewDigest || previewDigest !== doc.preview.digest) throw new BadRequestException('review the current grant preview before granting');
    // SCOPE=RG, enforced server-side before any credential is touched (an older subscription-wide preview included).
    if (!doc.scope || !isResourceGroupScope(doc.scope)) throw new BadRequestException(new ExpressScopeRefused().message);
    const current = { clientId: requireExpressConfig().clientId };
    // The digest is recomputed from the CURRENT manifest: a v2 (pre-GRANT-1) preview or one built against another
    // manifest cannot be approved into this grant.
    const recomputed = expressPreviewV3({ tenantId: doc.consentedTenantId!, clientId: current.clientId,
      subscriptionId: doc.selectedSubscriptionId!, scope: doc.scope, retained: await this.retainedOnTarget(ctx, doc), names: doc.nameGeneration ?? 1 });
    if (recomputed.digest !== previewDigest) throw new BadRequestException('the permission manifest changed; review a new preview');
    await this.requireBoundAccount(ctx, doc, doc.scope!);
    // A different attempt may have completed after start. Refuse before a claim or any Azure credential/write.
    // This is a preflight, not atomic uniqueness for two different attempts completing simultaneously.
    if (!doc.accountId && doc.pendingAccount) await this.requireNewAccountAvailable(ctx, { name: doc.pendingAccount.name,
      scope: expressScopeOf(current.clientId, doc.consentedTenantId!, doc.selectedSubscriptionId!, doc.scope!) });
    // Asked from the STORED generation, before anything is claimed or written; asked again before the account record.
    await allowNames(this.newNames, doc.nameGeneration ?? 1);
    const claimed = await this.operations.claim(ctx,attemptId,previewDigest);
    if (!claimed?.operation) throw new BadRequestException('grant is already running, cancelled, expired or not ready');
    const owner = claimed.operation.owner;
    // GRANT-1 W2: one setup at a time per TARGET. Overlap is made harmless elsewhere (identical idempotent writes);
    // this makes it rare and decides who may complete. Nothing has been written yet, so a refusal releases cleanly.
    let lease: HeldTargetLease | null;
    try {
      lease = await this.leases.claim(ctx,
        expressTargetKey(claimed.consentedTenantId!, claimed.selectedSubscriptionId!, claimed.scope!), attemptId, owner, claimed.operation.leaseUntil);
    } catch (err) {
      // Nothing was written: hand the claim back before surfacing the store failure.
      await this.operations.releaseUnstarted(ctx, attemptId, owner);
      throw err;
    }
    if (!lease) {
      await this.operations.releaseUnstarted(ctx, attemptId, owner);
      throw new ConflictException('Another setup for this Azure subscription and resource group is running. Wait a few minutes, then review and confirm again.');
    }
    try {
      if (claimed.actor?.kind === 'guest') await this.assertSponsor(ctx,claimed);
      const principalId = await this.broker.principalIdFor(ctx,attemptId);
      await this.requireBoundAccount(ctx, claimed, claimed.scope!, principalId);
      const fence = async (before: boolean) => {
        if (before && claimed.actor?.kind === 'guest') await this.assertSponsor(ctx,claimed);
        if (before) await this.requireBoundAccount(ctx, claimed, claimed.scope!, principalId);
        if (before) await this.leases!.assertHeld(ctx, lease);
      };
      const prior = foldProviderEvidence(claimed.accountId ? await this.accounts.expressProviderReadiness(ctx, claimed.accountId) : {},
        claimed.selectedSubscriptionId!, claimed.priorProviders, claimed.operation.providerJournal);
      const evidence = await this.arm.grant(ctx.orgId,attemptId,claimed.scope!,async(entry,before)=>{
        if (entry.principalId !== principalId) throw new BadRequestException('grant principal changed');
        await fence(before);
        await this.operations!.checkpoint(ctx,attemptId,owner,entry,before);
      }, { namespaces: EXPRESS_PROVIDER_NAMESPACES, leaseUntil: claimed.operation.leaseUntil, prior,
        checkpoint: (entry, before, budgetMs) => {
          // R20A-B1: the budget is an ABSOLUTE end. The race below stops the step from WAITING past it, but the work keeps
          // running; a fence that resolves after the end must start no write, and one that resolves before it gets only
          // the time that is left — never the original full budget.
          const until = budgetMs === undefined ? undefined : Date.now() + budgetMs;
          return withinProviderBudget(async () => {
            await fence(before);
            const left = until === undefined ? undefined : until - Date.now();
            if (left !== undefined && left <= 0) throw new ProviderStepDeadline();
            try {
              await this.operations!.providerCheckpoint(ctx, attemptId, owner, entry, before, left);
            } catch (err) {
              // R21A-D2: once the write was SENT, only its own refusal (nothing landed) or a timeout keeps its meaning;
              // any other failure means it MAY have landed — said so, never passed on as if nothing was written.
              if (err instanceof ProviderCheckpointRefused || err instanceof ProviderStepDeadline
                || (err as { name?: unknown } | null)?.name === 'MongoOperationTimeoutError') throw err;
              throw new ProviderCheckpointUncertain(err instanceof Error ? err.name : 'non-error value');
            }
          }, budgetMs);
        } }, claimed.nameGeneration ?? 1);
      if (claimed.actor?.kind === 'guest') await this.assertSponsor(ctx,claimed);
      const config = requireExpressConfig();
      const names = await allowNames(this.newNames, claimed.nameGeneration ?? 1);
      const completed = await this.operations.complete(ctx,claimed,owner,
        { ...evidence, manifest: { version: EXPRESS_MANIFEST_VERSION, digest: previewDigest } },
        {v:1,clientId:config.clientId,principalId,credentialRef:config.credentialRef}, lease, names);
      if (!completed) { await this.operations.fail(ctx,attemptId,owner,true); await this.leases.releaseQuietly(ctx, lease); return this.get(ctx,attemptId); }
      // GRANT-1: the grant is a mutating action on the customer's Azure, so it leaves an audit row a customer or support
      // can find later — what was written where, which manifest, each provider's outcome, and who acted. No secret.
      await this.audit?.append(ctx, { actorUserId: ctx.userId || 'express-guest', action: 'cloud.connection.permissions-granted',
        providerEventId: `${attemptId}:granted:${owner}`, occurredAt: new Date(), confirmedByApi: true,
        detail: JSON.stringify({ provider: 'azure', route: 'express', attemptId, accountId: completed.accountId ?? null,
          actor: claimed.actor?.kind ?? 'app', manifestVersion: EXPRESS_MANIFEST_VERSION, previewDigest,
          machineScope: evidence.scope, machineRole: evidence.roleDefinitionId, machineAssignment: evidence.assignmentId,
          subscriptionScope: evidence.cost?.scope ?? null, subscriptionRole: evidence.cost?.roleDefinitionId ?? null,
          subscriptionAssignment: evidence.cost?.assignmentId ?? null,
          providers: (evidence.providers ?? []).map((p) => ({ namespace: p.namespace, outcome: p.outcome, dispatch: p.dispatch })) }) })
        // The grant HAS completed: a failed audit write is reported loudly, never turned into an "incomplete" grant.
        .catch((auditErr: unknown) => this.log.error(`express grant audit row failed after completion attempt=${attemptId}: ${(auditErr as Error)?.name ?? 'error'}`));
      return toView(completed);
    } catch (err) {
      if (err instanceof ExpressGrantGatedError && await this.operations.releaseUnstarted(ctx, attemptId, owner)) {
        await this.leases.releaseQuietly(ctx, lease);
        throw new ServiceUnavailableException({ code: 'express-permission-grants-disabled', message: 'Azure permission creation was disabled before any Azure write. No Azure changes were started; contact support before retrying.' });
      }
      const reason: ExpressFailureReason = err instanceof ExpressTargetSuperseded ? 'superseded'
        : err instanceof ExpressTargetTakenOver ? 'taken-over'
        : err instanceof ExpressTargetLeaseExpired ? 'timed-out'
        : err instanceof ExpressAccountNameTaken ? 'name-taken'
        : err instanceof NewNamesNotReady ? 'names-not-ready'
        : err instanceof ConflictException ? 'grant-identity-mismatch' : classifyGrantFailure(err);
      try {
        await this.operations.fail(ctx,attemptId,owner,!(err instanceof ExpressGrantError) || err.kind !== 'refused',reason);
      } finally {
        // Released even if recording the failure throws. A taken-over owner's lease is already someone else's;
        // releasing it is a no-op by its (owner, epoch) filter.
        await this.leases.releaseQuietly(ctx, lease);
      }
      this.log.warn(`express grant incomplete attempt=${attemptId} reason=${reason}`);
      // The incomplete outcome is audited too: Azure may already hold some of the writes (the journal says which).
      await this.audit?.append(ctx, { actorUserId: ctx.userId || 'express-guest', action: 'cloud.connection.permissions-incomplete',
        providerEventId: `${attemptId}:incomplete:${owner}`, occurredAt: new Date(), confirmedByApi: true,
        detail: JSON.stringify({ provider: 'azure', route: 'express', attemptId, actor: claimed.actor?.kind ?? 'app',
          manifestVersion: EXPRESS_MANIFEST_VERSION, previewDigest, machineScope: claimed.scope, reason }) })
        .catch((auditErr: unknown) => this.log.error(`express grant audit row failed attempt=${attemptId}: ${(auditErr as Error)?.name ?? 'error'}`));
      return this.get(ctx,attemptId);
    }
  }

  /**
   * W4 — "Finish setup" for a setup that stopped as `partial` or `recovery-required`, at any age.
   *
   * Before this, both states could only continue inside the original 60-minute window with the original token, so
   * an interruption always became "start over": new Microsoft sign-ins, a new approval, a new scope choice. Resuming
   * opens ONE new setup that carries the old one's directory, subscription and scope (as a suggestion the new
   * sign-in must re-verify), needs a new Microsoft sign-in (plus the approval page while CONSENT=ALWAYS-ASK holds),
   * and closes the old one. Azure writes are already safe
   * to repeat — fixed assignment ids and read-back matching (`express-arm.adapter.ts` `grantOne`) — so the resumed
   * grant writes only what is missing.
   */
  async resumeSetup(ctx: OrgContext, attemptId: string, actor?: ExpressActor): Promise<ExpressConnectAttemptV1> {
    this.requireReady();
    if (!actor || actor.kind !== 'app' || !actor.userId || !actor.session) throw new BadRequestException('sign in before connecting Azure');
    const old = await this.mustGet(ctx, attemptId);
    if (!isResumable(old)) throw new BadRequestException('this setup cannot be finished here; start a new connection');
    if (old.accountId) await this.requireBoundAccount(ctx, old, old.scope!);
    // The new setup continues with the stopped one's names. Asked first: a refusal leaves no reservation and no document.
    const names = await allowNames(this.newNames, old.nameGeneration ?? 1);
    const nonce = randomBytes(12).toString('hex');
    const reserved = await this.attempts.reserveResume(ctx, attemptId, nonce);
    if (!reserved) throw new ConflictException('this setup was already finished or changed; reload it');
    // GRANT-1 (build review round 5): a NEW connection whose target is already connected has nothing left to finish.
    // Without this, the linked setup's grant preflight would refuse it on every try and the stopped setup would keep
    // offering "Finish setup" forever. Read with the preflight's own rule, while holding the reservation.
    if (!old.accountId && old.selectedSubscriptionId) {
      let saved: string | null;
      try {
        saved = await this.accounts.findExpressForScope(ctx,
          expressScopeOf(requireExpressConfig().clientId, old.consentedTenantId!, old.selectedSubscriptionId, old.scope!));
      } catch (err) {
        await this.attempts.releaseResume(ctx, attemptId, nonce).catch(() => this.log.warn(`express resume release failed attempt=${attemptId}`));
        throw err;
      }
      if (saved) {
        const superseded = await this.attempts.supersedeResume(ctx, attemptId, nonce);
        if (!superseded) throw new ConflictException('this setup changed while it was being finished; reload it');
        return toView(superseded);
      }
    }
    let created: ExpressAttemptDoc | null = null;
    let view: ExpressConnectAttemptV1 | null = null;
    try {
      // Every step that can fail happens BEFORE the old setup is closed (review F7): a failure leaves the old one
      // resumable and the new one cancelled, never both stranded.
      created = await this.attempts.create(ctx, old.accountBinding && old.accountId
        ? { accountId: old.accountId, accountBinding: old.accountBinding, nameGeneration: names }
        : { pendingAccount: { name: old.pendingAccount?.name ?? 'Azure' }, nameGeneration: names });
      // R6A1-B1: the stopped setup's provider readings travel with it, so its recorded Retry-After is still honoured.
      const carried = providerEvidenceOf(old.priorProviders, old.operation?.providerJournal);
      const linked = await this.attempts.patchLive(ctx, created._id, created.state,
        { resumeOf: old._id, suggestedScope: old.scope!, ...(carried.length ? { priorProviders: carried } : {}) },
        { transition: 'setup-annotated' });
      if (!linked) throw new BadRequestException('the new setup changed before authorization started');
      view = await this.issueCode(ctx, linked, actor, old.consentedTenantId!, 'arm');
      await this.audit?.append(ctx,{actorUserId:ctx.userId,action:'cloud.connection.started',providerEventId:`${created._id}:started`,
        detail:JSON.stringify({provider:'azure',route:'express',attemptId:created._id,resumeOf:old._id}),occurredAt:created.startedAt});
      if (!await this.attempts.completeResume(ctx, attemptId, nonce, created._id)) throw new ConflictException('this setup changed while it was being finished; reload it');
      return view;
    } catch (err) {
      if (created) {
        // R6A2-B1: the hand-over write may have COMMITTED with its answer lost. Read the old setup before undoing
        // anything: if it already points at the new one, the hand-over happened — keep the new setup. If the read
        // itself fails, the outcome is unknown: leave both as they are (the reservation lapses on its own), rather than
        // cancel a setup that may be the only live one.
        const parent = await this.attempts.get(ctx, attemptId).then((d) => ({ d }), () => null);
        if (!parent) { this.log.warn(`express resume outcome unknown attempt=${attemptId}; nothing undone`); throw err; }
        if (parent.d?.resumedBy === created._id) {
          if (view) return view;
          throw err;
        }
      }
      await this.attempts.releaseResume(ctx, attemptId, nonce).catch(() => this.log.warn(`express resume release failed attempt=${attemptId}`));
      if (created) {
        const current = await this.attempts.get(ctx, created._id).catch(() => null);
        if (current && !isTerminalExpressState(current.state)) {
          await this.attempts.patchLive(ctx, created._id, current.state, { state: 'abandoned' }, { transition: 'cancel-requested' })
            .catch(() => this.log.warn(`express resume cleanup failed attempt=${created!._id}`));
        }
      }
      throw err;
    }
  }

  async abandon(ctx: OrgContext, attemptId: string, _reason: 'expired'|'user-abandoned'): Promise<ExpressConnectAttemptV1> {
    if (!this.operations) throw new BadRequestException('grant cancellation store is unavailable');
    const saved = await this.operations.cancel(ctx,attemptId);
    return saved ? toView(saved) : this.get(ctx,attemptId);
  }

  /**
   * The older-grant disclosure is a CLAIM about this target, so it is made only when the app knows it: a re-authorization
   * of a bound express account still below manifest v2 holds the v1 roles. A new connection gets none — the app cannot
   * see a role another tenant member left behind, and "an earlier role still grants …" would be invented there.
   */
  private async retainedOnTarget(ctx: OrgContext, doc: ExpressAttemptDoc): Promise<string[]> {
    if (!doc.accountId) return [];
    const account = await this.accounts.get(ctx, doc.accountId);
    return account && account.connectRoute === 'express' && installedExpressManifest(account) < 2 ? retainedBeyondCurrent() : [];
  }

  private async mustGet(ctx: OrgContext, attemptId: string): Promise<ExpressAttemptDoc> {
    const doc = await this.attempts.get(ctx, attemptId);
    if (!doc) throw new NotFoundException('no such attempt');
    return doc;
  }
}

/**
 * Is the consent SIMULATOR enabled for this deployment?
 *
 * Default OFF, and only the exact string enables it — the same shape as every other gate here, so a truthy-looking
 * value ("1", "yes") cannot switch on a path that fabricates consent.
 */
export function expressConsentSimulatorEnabled(): boolean {
  return process.env.EXPRESS_CONSENT_SIMULATOR === 'true';
}

/**
 * The sign-in produced a personal account, so THIS ATTEMPT has no directory to address an approval to.
 *
 * Deliberately scoped to the attempt, not to the person (narrowed after review, 2026-08-25): the earlier wording
 * said there is "no organisation to consent for", which reads as a fact about the account. It is not one — the
 * account may well administer or be a guest in a directory; what is true is that a sign-in resolving to Microsoft's
 * shared personal-accounts pseudo-directory leaves THIS flow with nothing to name in a consent URL.
 *
 * A named error rather than a generic one because the remedy is specific and the customer can act on it — and
 * because the surface must be able to offer the retry, not just report a failure.
 */
export class PersonalAccountSignedInError extends BadRequestException {
  constructor() {
    /**
     * Name the route that WORKS, not just the rule that was broken — and state the reason ACCURATELY.
     *
     * CORRECTED 2026-08-25 (finding `express-msa-boundary-overdeclared`). The previous wording said a personal
     * Microsoft account "administers no Azure directory". That is FALSE: Microsoft creates a directory when someone
     * signs up for Azure with a personal account and makes that account its Global Administrator, and the
     * admin-consent reference says personal accounts can consent "except in the context of a tenant… to ensure best
     * compatibility with personal accounts that manage tenants, use the tenant ID when possible".
     *
     * What is ACTUALLY true, and all this branch can honestly claim: the identity token from this sign-in reports
     * Microsoft's fixed pseudo-directory for personal accounts, so THIS FLOW has no real directory to address the
     * approval to — and a consent URL built from that value is refused by name (AADSTS9002328). A behaviour resting
     * on a wrong stated reason is a live hazard: the next reader removes the guard on the strength of the comment.
     */
    super(
      'you signed in with a personal Microsoft account, so Microsoft reports your directory as the shared ' +
        '"personal accounts" one rather than a real Azure directory — this flow has nothing to address the approval ' +
        'to. Sign in with the work or school account you administer that Azure directory with, or connect with a ' +
        'Service Principal instead',
    );
  }
}

/** The subscription an ARM scope belongs to — the scope was chosen from DISCOVERED values, so this is learned too. */
export function subscriptionIdFromScope(scope: string | null): string | null {
  const m = /^\/subscriptions\/([0-9a-fA-F-]{36})/.exec(scope ?? '');
  return m ? m[1] : null;
}

/**
 * The identity a handoff link and the ARM port are bound to.
 *
 * An attempt for a NEW subscription has no account yet, so the attempt's own id stands in. It is stable for the
 * attempt's whole life, which is exactly what the handoff's wrong-target check needs — the check exists to stop a
 * link issued for one target being spent on another, and an id that changed mid-flow would defeat it.
 */
function handoffSubject(doc: ExpressAttemptDoc): string {
  return doc.accountId ?? doc._id;
}

/**
 * Map a grant failure onto the taxonomy the customer's screen speaks.
 *
 * IT ASKS THE ERROR WHAT IT IS, and only falls back to reading words. The adapter now throws `ExpressGrantError`
 * carrying a kind and a stage, so the ordinary path is a lookup rather than a guess. That change was not
 * housekeeping: this function used to match `roleassignment`, which does not occur in the phrase "role
 * assignments", so the adapter's real refusal message would have been classified as an outage — telling a
 * customer to wait for something to recover when Azure had said no.
 *
 * THE GATE IS ITS OWN ANSWER. A run without the owner's consent has not been refused BY AZURE and is not an
 * outage either; nothing was attempted. Reporting it as `assignment-refused` would put a permissions problem on
 * the customer's screen for an operator's decision. `provider-unavailable` is the honest one of the available
 * reasons — the connection genuinely cannot proceed right now and retrying later is the right advice — and the
 * log line beside it says which it really was.
 *
 * THE STRING FALLBACK STAYS for anything thrown from further down (an SDK, a helper) that is not ours to type.
 * Its default is unchanged and deliberate: "we could not tell" is NOT "Azure said no", because defaulting to a
 * refusal sends people to fix a permission that was never the problem.
 */
export function classifyGrantFailure(err: unknown): ExpressFailureReason {
  if (err instanceof ExpressGrantGatedError) return 'provider-unavailable';

  if (err instanceof ExpressGrantError) {
    if (err.reason === 'grant-identity-mismatch') return err.reason;
    if (err.kind === 'unreachable' || err.kind === 'throttled') return 'provider-unavailable';
    return err.stage === 'role-definition' ? 'role-definition-rejected' : 'assignment-refused';
  }

  const msg = String((err as { message?: unknown })?.message ?? err ?? '').toLowerCase();
  if (msg.includes('roleassignment') && (msg.includes('forbidden') || msg.includes('authorizationfailed'))) {
    return 'assignment-refused';
  }
  if (msg.includes('roledefinition')) return 'role-definition-rejected';
  return 'provider-unavailable';
}

/**
 * A failure that leaves nothing for THIS setup to continue — neither "Finish setup" nor a retry of the same grant.
 * `superseded`: a connection for the target is already saved. `name-taken` (API-F-002): another account took the
 * setup's name, and both a resume and a retry would carry that same name; the person picks another name and starts
 * again. Read by `isResumable` and by the view's `retryable`, so every screen follows the one rule.
 */
function endsSetup(reason: ExpressFailureReason | null | undefined): boolean {
  return reason === 'superseded' || reason === 'name-taken';
}

/**
 * W4 — may this setup be finished by a new linked setup? One rule, used by the view and by `resumeSetup`, so the
 * button and the server can never disagree about it.
 */
export function isResumable(doc: Pick<ExpressAttemptDoc, 'state' | 'resumedBy' | 'resumeLeaseUntil' | 'operation' | 'scope' | 'consentedTenantId' | 'schemaVersion' | 'failureReason'>, nowMs = Date.now()): boolean {
  const reserved = !!doc.resumedBy && !(doc.resumedBy.startsWith('pending:') && (doc.resumeLeaseUntil?.getTime() ?? 0) <= nowMs);
  // GRANT-1 (build review round 4): `superseded` is raised only when a connection for the target was READ as saved
  // inside the completion transaction, so nothing is left to finish. A mere takeover is `taken-over` and stays
  // resumable — the other setup may still fail; if it did save meanwhile, the resumed attempt ends as `superseded`.
  return (doc.state === 'partial' || doc.state === 'recovery-required') && !reserved && doc.schemaVersion === 2
    && !endsSetup(doc.failureReason)
    && doc.operation?.status !== 'running' && !!doc.scope && !!doc.consentedTenantId;
}

/** The stored document → the wire contract. Dates become ISO strings; nothing internal leaks. */
function toView(doc: ExpressAttemptDoc): ExpressConnectAttemptV1 {
  const cancelled = doc.operation?.cancellationRequested || doc.state === 'cancellation-requested';
  const running = doc.operation?.status === 'running';
  // Expiry is server-owned. Preserve cancellation/in-flight guidance and completed/failed evidence.
  const expired = !!doc.expiresAt && doc.expiresAt.getTime() <= Date.now()
    && !cancelled && !running && doc.state !== 'granted' && doc.state !== 'failed';
  return {
    v: doc.schemaVersion ?? 1,
    scope: doc.scope, preview: doc.preview ?? null,
    ...(doc.suggestedScope ? { suggestedScope: doc.suggestedScope } : {}),
    // A `superseded` or `name-taken` setup has nothing left to grant (`endsSetup`): never retryable.
    retryable: !!doc.operation && !!doc.azureToken && !expired && !cancelled && !running && !endsSetup(doc.failureReason)
      && !['granted','failed','abandoned'].includes(doc.state) && doc.operation.status !== 'complete',
    operation: doc.operation ? {status:doc.operation.status,journal:doc.operation.journal ?? [],
      // GRANT-1 W3: provider steps in their own array — never mixed into `journal` (rollback safety).
      ...(doc.operation.providerJournal?.length ? { providerJournal: doc.operation.providerJournal } : {})} : null,
    resumable: isResumable(doc),
    resumeOf: doc.resumeOf ?? null,
    resumedBy: doc.resumedBy && !doc.resumedBy.startsWith('pending:') ? doc.resumedBy : null,
    attemptId: doc._id,
    orgId: doc.orgId,
    accountId: doc.accountId ?? '',
    pendingAccount: doc.pendingAccount ? { name: doc.pendingAccount.name } : null,
    state: doc.state,
    pendingExchange: doc.pendingExchange,
    // A lapsed window reads as `expired` — except for `superseded`, which needs no authorization at all: a connection for
    // the target is saved, so "expired, start again" would send the customer to redo finished work (GRANT-1 round 5).
    failureReason: expired && doc.failureReason !== 'superseded' ? 'expired' : doc.failureReason,
    handoffId: doc.handoffId,
    evidence: doc.evidence,
    consentedTenantId: doc.consentedTenantId,
    startedAt: doc.startedAt.toISOString(),
    updatedAt: doc.updatedAt.toISOString(),
  };
}

/** The account-repository scope shape for an attempt's target — one derivation for the preflight and for resume. */
function expressScopeOf(clientId: string, tenantId: string, subscriptionId: string, scope: string) {
  return { clientId, tenantId, subscriptionId, resourceGroup: /\/resourceGroups\/([^/]+)$/i.exec(scope)?.[1] };
}
