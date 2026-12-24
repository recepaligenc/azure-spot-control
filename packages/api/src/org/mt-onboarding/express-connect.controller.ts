import { BadRequestException, Body, Controller, Get, HttpCode, HttpStatus, Param, Post, Req, UseGuards } from '@nestjs/common';
import type { GatewayBoundRequest } from '../../auth/gateway-context.service';
import { interactiveActor } from './azure-interactive-connect.controller';
import { IsBoolean, IsIn, IsOptional, IsString, Matches, MaxLength, MinLength } from 'class-validator';
import { OrgContextGuard } from '../org-context.guard';
import { OrgRoles, OrgRolesGuard } from '../org-roles.guard';
import { CurrentOrg } from '../current-org.decorator';
import type { OrgContext } from '../org.service';
import { ExpressConnectService } from './express-connect.service';
import { ExpressTokenReader } from './express-token-reader';
import type { DiscoveryResultV1, ExpressConnectAttemptV1 } from '../../../../contracts/src/m7-express-connect';

/**
 * A directory reference: a GUID **or a verified domain**, because Entra's admin-consent endpoint accepts either.
 *
 * Shape-checked here AND re-checked in `express-consent.ts`, which owns the authoritative rule — this value becomes
 * a URL PATH SEGMENT, so anything that could escape it must be refused rather than encoded away (§5.1).
 */
const TENANT_REF =
  /^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}|[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+)$/i;

/**
 * Start against an EXISTING account, or against a subscription not added yet.
 *
 * Exactly one of the two must be given. The "new subscription" form carries only NON-SECRET identifiers — express
 * exists precisely so no client secret or certificate has to change hands, and accepting one here would give that
 * back.
 */
class StartDto {
  @IsOptional() @IsString() @Matches(/^[0-9a-f]{48}$/) interactiveConnection?: string;
  @IsOptional() @IsString() @MinLength(1) @MaxLength(64) accountId?: string;
  /** Human label only. Subscription/scope selection still comes from authorized Azure discovery. */
  @IsOptional() @IsString() @MinLength(1) @MaxLength(80) name?: string;

  /**
   * Optional Azure directory domain or ID for a first connection, required by the UI for personal accounts.
   * It selects the authorization tenant; it is not proof of access. The backend resolves a domain and verifies
   * the returned token against that tenant. Existing accounts use their server-held directory instead.
   */
  @IsOptional() @IsString() @MaxLength(253)
  @Matches(TENANT_REF, { message: 'tenantId must be a GUID or a verified domain name' })
  tenantId?: string;

  /**
   * REMOVED 2026-08-25 — the `allowPersonalAccounts` knob is gone, and the reason is worth keeping.
   *
   * It switched the sign-in authority to `/common`, which accepts a personal Microsoft account. Its only reachable
   * effect was therefore a sign-in that SUCCEEDS and then dead-ends at admin consent — the precise experience three
   * waves of work went into removing. It was never wired into the UI, so nobody could reach it except an API caller,
   * for whom it could only make things worse.
   *
   * It was kept "so the decision is on the record". The record is `design/LIGHTHOUSE-CONNECT-DESIGN.md` and the
   * finding `express-msa-boundary-overdeclared`, not an unreachable boolean.
   *
   * What did NOT go away is the GUARD: `signinCallback` still refuses a consumers-pseudo-directory `tid` outright
   * (`PersonalAccountSignedInError`). That is fail-closed and cheap, and it must survive any future change of
   * authority — so a test pins it as an invariant rather than leaving it to depend on this file's default.
   */
}

/** The DEMO simulator's input (`EXPRESS_CONSENT_SIMULATOR`), never a real consent — see the service's refusal. */
class ConsentReturnDto {
  @IsIn(['granted', 'declined']) outcome!: 'granted' | 'declined';
  /** The two-administrator fork (§2.1) — whether the signer holds `roleAssignments/write` at the target scope. */
  @IsOptional() @IsBoolean() signerCanAssignRoles?: boolean;
  /** The directory, for a simulated run. A real consent learns it from the verified callback instead. */
  @IsOptional() @IsString() @MaxLength(253)
  @Matches(TENANT_REF, { message: 'tenantId must be a GUID or a verified domain name' })
  tenantId?: string;
}

class ChooseScopeDto {
  // Shape-checked here AND re-checked in the service: this string becomes an ARM path, so a free-form value must
  // never reach it (§5.1). The service owns the authoritative check; this one fails fast with a clear message.
  @IsString() @MaxLength(300)
  @Matches(/^\/subscriptions\/[0-9a-fA-F-]{36}(\/resourceGroups\/[A-Za-z0-9._()-]{1,90})?$/, {
    message: 'scope must be a subscription or resource-group ARM id',
  })
  scope!: string;
}

class ResumeDto {
  @IsString() @MinLength(16) @MaxLength(256) token!: string;
}
class DiscoverDto { @IsOptional() @IsString() @Matches(/^[0-9a-f-]{36}$/i) subscriptionId?: string; }
class GrantDto { @IsString() @Matches(/^[0-9a-f]{64}$/) previewDigest!: string; }

class AbandonDto {
  @IsIn(['expired', 'user-abandoned']) reason!: 'expired' | 'user-abandoned';
}

/**
 * Express connect — the OAuth admin-consent onboarding path (design/OAUTH-EXPRESS-CONNECT-DESIGN.md, owner-approved
 * 2026-07-27). One route per thing that can HAPPEN to an attempt; the attempt's own state decides which of the five
 * wizard surfaces the client renders, so the UI never has to infer a step from a pile of booleans.
 *
 * ORG-ADMIN throughout. Connecting a cloud account is the act that grants this product standing access to a
 * customer's subscription — the same authority level as the credential-bearing paths beside it, so it takes the
 * same role. `GET` is included: an attempt reveals which subscription is being connected and by whom.
 *
 * The ONE deliberate exception is the handoff resume (§S4), which is reached by a second administrator who may not
 * be a user of this product at all. It is NOT public here: it still runs inside the org context, and its
 * authorisation is the single-use, expiring, hashed token — see `resume`.
 */
@Controller('mt/express')
@UseGuards(OrgContextGuard, OrgRolesGuard)
export class ExpressConnectController {
  constructor(
    private readonly express: ExpressConnectService,
    private readonly tenants: ExpressTokenReader,
  ) {}

  /** S1 — begin. Returns the attempt whose `state` tells the wizard what to show next. */
  @Post('start')
  @OrgRoles('org-admin')
  @HttpCode(HttpStatus.CREATED)
  start(@CurrentOrg() ctx: OrgContext, @Body() dto: StartDto, @Req() req?: GatewayBoundRequest): Promise<ExpressConnectAttemptV1> {
    const opts = { tenantId: dto.tenantId };
    if (!req) throw new BadRequestException('an application session is required');
    const actor = { ...interactiveActor(ctx,req), kind: 'app' as const };
    if ([dto.accountId, dto.name, dto.interactiveConnection].filter(v => v !== undefined).length !== 1) throw new BadRequestException('Select exactly one existing account, name, or Microsoft connection');
    if (dto.interactiveConnection) {
      if (dto.tenantId !== undefined) throw new BadRequestException('A Microsoft connection already identifies its Azure directory');
      return this.express.start(ctx, { interactiveConnection: dto.interactiveConnection }, actor);
    }
    if (dto.accountId) return this.express.start(ctx, { accountId: dto.accountId, ...opts }, actor);
    if (dto.name) return this.express.start(ctx, { pendingAccount: { name: dto.name }, ...opts }, actor);
    throw new BadRequestException('give either an accountId, or a name for the new account');
  }

  /**
   * Directories this org has already been approved in.
   *
   * The surface uses it to offer "add another subscription here" — which needs no sign-in and no approval, only a
   * new role assignment at the new scope.
   */
  // DECLARED BEFORE `:attemptId` deliberately: a parameterised route matches a literal one, so `/directories`
  // would otherwise be read as an attempt id and answered with a 404. The same shadowing swallowed the OAuth
  // callbacks earlier on 2026-08-09.
  @Get('directories')
  @OrgRoles('org-admin')
  directories(@CurrentOrg() ctx: OrgContext): Promise<Array<{ tenantId: string; grantedAt: string; verified: boolean }>> {
    return this.express.connectedDirectories(ctx);
  }

  @Get('availability')
  @OrgRoles('org-admin')
  availability() { return this.express.availability(); }

  /** Every surface polls this — S1..S5 are all just renderings of one attempt's state. */
  @Get(':attemptId')
  @OrgRoles('org-admin')
  get(@CurrentOrg() ctx: OrgContext, @Param('attemptId') id: string): Promise<ExpressConnectAttemptV1> {
    return this.express.get(ctx, id);
  }

  /** The operator's list of onboarding in flight. */
  @Get()
  @OrgRoles('org-admin')
  list(@CurrentOrg() ctx: OrgContext): Promise<ExpressConnectAttemptV1[]> {
    return this.express.list(ctx);
  }

  /**
   * S2 — return from Microsoft.
   *
   * Both outcomes come through ONE route because "declined" is a real, expected result the customer must be shown a
   * path out of — not an error to be swallowed. A declined consent lands the attempt in `failed:consent-declined`,
   * which S2 renders as its own state.
   */
  @Post(':attemptId/consent-return')
  @OrgRoles('org-admin')
  @HttpCode(HttpStatus.OK)
  consentReturn(
    @CurrentOrg() ctx: OrgContext,
    @Param('attemptId') id: string,
    @Body() dto: ConsentReturnDto,
  ): Promise<ExpressConnectAttemptV1> {
    return this.express.consentReturned(ctx, id, dto.outcome, dto.signerCanAssignRoles ?? false, dto.tenantId);
  }

  /*
   * The SIGN-IN and ADMIN-CONSENT callbacks USED TO LIVE HERE, session-bound, and that was wrong twice over.
   *
   * Entra returns the customer's browser cross-site with no cookie of ours, so the session + CSRF guards on this
   * controller answered Microsoft with 403/401 and the flow could not complete. They now live in
   * `ExpressOAuthController` under `/mt/express/oauth/*` — public by necessity, authorised by the single-use
   * `state`, and listed in the shared machine-route exemption.
   *
   * They are DELETED rather than left in place, because a duplicate surface here would also have shadowed the real
   * one: `:attemptId/signin-callback` happily matches `/mt/express/oauth/signin-callback` with `attemptId="oauth"`,
   * which is exactly how the public route was being swallowed and 401'd.
   */

  /** S3 — the read-only environment snapshot. Writes NOTHING to the customer's Azure. */
  @Post(':attemptId/discover')
  @OrgRoles('org-admin')
  @HttpCode(HttpStatus.OK)
  discover(@CurrentOrg() ctx: OrgContext, @Param('attemptId') id: string, @Body() dto: DiscoverDto = {}): Promise<DiscoveryResultV1> {
    return this.express.discover(ctx, id, dto.subscriptionId);
  }

  /** S3 — record the chosen scope, so a grant preview can be shown BEFORE anything is written. */
  @Post(':attemptId/scope')
  @OrgRoles('org-admin')
  @HttpCode(HttpStatus.OK)
  chooseScope(
    @CurrentOrg() ctx: OrgContext,
    @Param('attemptId') id: string,
    @Body() dto: ChooseScopeDto,
  ): Promise<ExpressConnectAttemptV1> {
    return this.express.chooseScope(ctx, id, dto.scope);
  }

  /**
   * S4 — the second administrator picked up the resumable link.
   *
   * The token is single-use, expiring, and stored only as a SHA-256, so a leaked log line cannot replay it. Its
   * distinct rejection reasons (`expired`, `already-consumed`, `wrong-target`, `not-found`) are passed through
   * rather than flattened, because S4 must tell the two apart: an expired link needs re-issuing, a replayed one
   * means somebody already finished the job.
   */
  @Post(':attemptId/resume')
  @OrgRoles('org-admin')
  @HttpCode(HttpStatus.OK)
  resume(
    @CurrentOrg() ctx: OrgContext,
    @Param('attemptId') id: string,
    @Body() dto: ResumeDto,
  ): Promise<ExpressConnectAttemptV1> {
    return this.express.resumeFromHandoff(ctx, id, dto.token);
  }

  @Post(':attemptId/handoff')
  @OrgRoles('org-admin')
  handoff(@CurrentOrg() ctx: OrgContext, @Param('attemptId') id: string) {
    return this.express.handoff(ctx,id);
  }

  /**
   * S5 — perform the grant. The ONLY route here that writes to a customer's Azure.
   *
   * With no live ARM implementation wired it REFUSES loudly rather than faking success: a wizard reporting
   * "connected" for an account that can do nothing is worse than one reporting a blocked step.
   */
  @Post(':attemptId/grant')
  @OrgRoles('org-admin')
  @HttpCode(HttpStatus.OK)
  grant(@CurrentOrg() ctx: OrgContext, @Param('attemptId') id: string, @Body() dto?: GrantDto): Promise<ExpressConnectAttemptV1> {
    return this.express.grant(ctx, id, dto?.previewDigest);
  }

  /**
   * W4 — "Finish setup": a `partial` or `recovery-required` setup opens ONE linked setup that keeps its directory,
   * subscription and scope and needs a single Microsoft sign-in. Org-admin, like every route that can lead to an
   * Azure write; the new setup still has to pass its own preview before anything is written.
   */
  @Post(':attemptId/resume-setup')
  @OrgRoles('org-admin')
  @HttpCode(HttpStatus.OK)
  resumeSetup(@CurrentOrg() ctx: OrgContext, @Param('attemptId') id: string, @Req() req?: GatewayBoundRequest): Promise<ExpressConnectAttemptV1> {
    if (!req) throw new BadRequestException('an application session is required');
    return this.express.resumeSetup(ctx, id, { ...interactiveActor(ctx, req), kind: 'app' });
  }

  /** W2 — re-issue the SAME setup's Microsoft link after it was lost (reload, closed tab), instead of a new setup. */
  @Post(':attemptId/reauthorize')
  @OrgRoles('org-admin')
  @HttpCode(HttpStatus.OK)
  reauthorize(@CurrentOrg() ctx: OrgContext, @Param('attemptId') id: string, @Req() req?: GatewayBoundRequest): Promise<ExpressConnectAttemptV1> {
    if (!req) throw new BadRequestException('an application session is required');
    return this.express.reissueAuthorization(ctx, id, { ...interactiveActor(ctx, req), kind: 'app' });
  }

  /** Terminal by choice — the customer walked away, or a link expired. */
  @Post(':attemptId/abandon')
  @OrgRoles('org-admin')
  @HttpCode(HttpStatus.OK)
  abandon(
    @CurrentOrg() ctx: OrgContext,
    @Param('attemptId') id: string,
    @Body() dto: AbandonDto,
  ): Promise<ExpressConnectAttemptV1> {
    return this.express.abandon(ctx, id, dto.reason);
  }
}
