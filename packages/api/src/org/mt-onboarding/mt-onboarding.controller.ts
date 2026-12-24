import { Body, Controller, Get, Headers, HttpCode, HttpStatus, Param, Post, UseGuards } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { IsIn, IsObject, IsOptional, IsString, MaxLength, ValidateNested } from 'class-validator';
import { Type } from 'class-transformer';
import { OrgContextGuard } from '../org-context.guard';
import { OrgRoles, OrgRolesGuard } from '../org-roles.guard';
import { CurrentOrg } from '../current-org.decorator';
import type { OrgContext } from '../org.service';
import { MtOnboardingService } from './mt-onboarding.service';
import type {
  DryRunPlanV1, OffboardResultV1, OnboardedAccountV1, OnboardingBindV1, PermissionCheckResultV1,
} from '../../../../contracts/src/m7-onboarding';

const PROVIDERS = ['azure', 'aws', 'gcp'] as const;
const TIERS = ['readonly', 'power', 'activator'] as const;

class ExpectedAccountDto {
  @IsOptional() @IsString() @MaxLength(64) subscriptionId?: string;
  @IsOptional() @IsString() @MaxLength(20) awsAccountId?: string;
  @IsOptional() @IsString() @MaxLength(64) gcpProjectId?: string;
  @IsOptional() @IsString() @MaxLength(32) region?: string;
  @IsOptional() @IsString() @MaxLength(64) azureTenantId?: string;
}

class CreateBindDto {
  @IsIn(PROVIDERS) provider!: (typeof PROVIDERS)[number];
  @IsIn(TIERS) requestedTier!: (typeof TIERS)[number];
  @IsObject() @ValidateNested() @Type(() => ExpectedAccountDto) expectedAccount!: ExpectedAccountDto;
}

class CompleteBindDto {
  // a DISCRIMINATED UNION on bind.provider — the service enforces EXACTLY-ONE-arm-matching-provider (A13).
  @IsOptional() @IsObject() aws?: { assumeRoleArn: string };
  @IsOptional() @IsObject() gcp?: { wifProvider: string; serviceAccountEmail: string; billingExportRef?: { projectId: string; dataset: string; table: string } | null };
  @IsOptional() @IsObject() azure?: Record<string, never>;
}

class GrantDto {
  @IsIn(TIERS) tier!: (typeof TIERS)[number];
}

/** A per-request correlation id — threaded from the gateway header, else generated (design §7). */
function correlationOf(header: string | undefined): string {
  return (typeof header === 'string' && header.length > 0 && header.length <= 200) ? header : 'cid-' + randomBytes(8).toString('hex');
}

/**
 * M7 — Secret-less onboarding & identity (org-scoped, the human path). Behind SessionAuth + OrgContext + OrgRoles;
 * CSRF is the global mutating-route middleware (app.setup). An install is an ORG-ADMIN action; the read-only plan +
 * permission-check are operator-readable. Everything here is METADATA-only — it NEVER runs a live install (the
 * customer does, GATE-D) and NEVER returns secret material (A9). Cross-org ids resolve 404 (multi-tenant, §4).
 * Every mutating route has happy + 401 + 403 + 400/422 + the §5 adversarial cases (the spec covers them).
 */
@Controller('mt/onboarding')
@UseGuards(OrgContextGuard, OrgRolesGuard)
export class MtOnboardingController {
  constructor(private readonly onboarding: MtOnboardingService) {}

  @Post('binds')
  @OrgRoles('org-admin')
  @HttpCode(HttpStatus.CREATED)
  createBind(
    @CurrentOrg() ctx: OrgContext,
    @Body() dto: CreateBindDto,
    @Headers('x-correlation-id') cid: string | undefined,
  ): Promise<OnboardingBindV1> {
    return this.onboarding.createBind(ctx, dto, correlationOf(cid));
  }

  @Get('binds/:bindId/plan')
  plan(@CurrentOrg() ctx: OrgContext, @Param('bindId') bindId: string): Promise<DryRunPlanV1> {
    return this.onboarding.plan(ctx, bindId);
  }

  @Post('binds/:bindId/complete')
  @OrgRoles('org-admin')
  @HttpCode(HttpStatus.OK)
  complete(
    @CurrentOrg() ctx: OrgContext,
    @Param('bindId') bindId: string,
    @Body() dto: CompleteBindDto,
    @Headers('x-correlation-id') cid: string | undefined,
  ): Promise<OnboardedAccountV1> {
    return this.onboarding.complete(ctx, bindId, dto, correlationOf(cid));
  }

  @Post('accounts/:id/grant')
  @OrgRoles('org-admin')
  @HttpCode(HttpStatus.OK)
  grant(
    @CurrentOrg() ctx: OrgContext,
    @Param('id') id: string,
    @Body() dto: GrantDto,
    @Headers('x-correlation-id') cid: string | undefined,
  ): Promise<OnboardedAccountV1> {
    return this.onboarding.grant(ctx, id, dto, correlationOf(cid));
  }

  @Post('accounts/:id/permission-check')
  @OrgRoles('org-admin', 'operator')
  @HttpCode(HttpStatus.OK)
  permissionCheck(@CurrentOrg() ctx: OrgContext, @Param('id') id: string): Promise<PermissionCheckResultV1> {
    return this.onboarding.permissionCheck(ctx, id);
  }

  @Post('accounts/:id/offboard')
  @OrgRoles('org-admin')
  @HttpCode(HttpStatus.OK)
  offboard(
    @CurrentOrg() ctx: OrgContext,
    @Param('id') id: string,
    @Headers('x-correlation-id') cid: string | undefined,
  ): Promise<OffboardResultV1> {
    return this.onboarding.offboard(ctx, id, correlationOf(cid));
  }
}
