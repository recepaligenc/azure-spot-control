import { Body, Controller, Get, Headers, HttpCode, HttpStatus, Param, Post, Put, UseGuards } from '@nestjs/common';
import { ArrayMaxSize, IsArray, IsIn, IsInt, IsObject, IsOptional, IsString, Matches, Max, MaxLength, Min, MinLength } from 'class-validator';
import { randomBytes } from 'node:crypto';
import { OrgContextGuard } from '../org-context.guard';
import { OrgRoles, OrgRolesGuard } from '../org-roles.guard';
import { CurrentOrg } from '../current-org.decorator';
import type { OrgContext } from '../org.service';
import { MtAccessService } from './mt-access.service';
import type {
  AccessMode, AccessViewV1, AccessDriftReportV1, LockdownPlanV1, MgmtAccessKind, PrivatePlanV1,
} from '../../../../contracts/src/m10-access-modes';

const ACCESS_MODES: AccessMode[] = ['public', 'private'];
const MGMT_KINDS: MgmtAccessKind[] = ['ssh-key', 'bastion', 'none'];

// STRICT-schema DTOs (§5.1): unknown fields are stripped by the global ValidationPipe (whitelist:true,
// forbidNonWhitelisted), so a scope-widening `orgId`/`nsgId`/`bastionUrl` extra field is rejected — request input
// NEVER steers the observe target or the rule source (the SSRF/over-broad root cause, §5).
class SetAccessModeDto {
  @IsIn(ACCESS_MODES) mode!: AccessMode;
  // §5.1: the ELEMENTS were validated but the LENGTH was not, unlike `cidrs`/`days` elsewhere in this repo — so a
  // request could carry an arbitrarily long port list. Found 2026-07-27 while writing the accumulation inventory's
  // justification for this field (the claim "size-validated" was false, which is how the gap surfaced).
  @IsOptional() @IsArray() @ArrayMaxSize(64) @IsInt({ each: true }) @Min(1, { each: true }) @Max(65535, { each: true }) appPorts?: number[];
  @IsOptional() @IsIn(MGMT_KINDS) mgmtAccess?: MgmtAccessKind;
}
class SetDefaultsDto {
  @IsIn(ACCESS_MODES) defaultAccessMode!: AccessMode;
  // the activator source is a STRUCTURED cloud-resource descriptor (never a free-text URL) — validated as an object;
  // its inner shape is re-validated in the service against the account (confused-deputy defense, §5).
  @IsOptional() @IsObject() activatorSource?: Record<string, unknown>;
  @IsOptional() @IsString() @MaxLength(64) adminCidr?: string | null;
}
// The lockdown/drift/private routes take NO body (request input never steers them — §5 SSRF row). The :id is the
// only input, resolved via OrgContext; a body is rejected by the strict pipe.
class IdParamGuardDto {
  @IsString() @MinLength(1) @MaxLength(256) @Matches(/^[A-Za-z0-9._\-/]+$/) id!: string;
}

/**
 * Org-scoped access-mode / lockdown management — all under `/v1/mt/vms/:id/access*` + `/v1/access/defaults`, behind
 * `SessionAuthGuard + OrgContextGuard + OrgRolesGuard`. RBAC (design §7.2): reads = any org member (auditor+);
 * set-mode / drift-check / plans = operator+; the LIVE GATE-D apply / private-provision = org-admin (and still
 * owner-gated to run — the live mutator throws GateDRequiredError unless the owner flag is set). RBAC is re-checked
 * in the service guards too (never UI-only — §5.2). A cross-org `:id` resolves to 404 (IDOR closed).
 *
 * SAFE SLICE: set-mode (policy) · lockdown-PLAN · drift-CHECK · private-PLAN — all metadata/registry writes + the pure
 * decision + the event emit. The LIVE apply / private-provision are GATE-D (the service's port throws before any SDK
 * call unless the owner opened the flag — design §8.1).
 */
@Controller('v1')
@UseGuards(OrgContextGuard, OrgRolesGuard)
export class MtAccessController {
  constructor(private readonly access: MtAccessService) {}

  @Get('mt/vms/:id/access')
  getAccess(@CurrentOrg() ctx: OrgContext, @Param('id') id: string): Promise<AccessViewV1> {
    return this.access.getAccess(ctx, id);
  }

  @Put('mt/vms/:id/access-mode')
  @OrgRoles('org-admin', 'operator')
  @HttpCode(HttpStatus.OK)
  setAccessMode(
    @CurrentOrg() ctx: OrgContext,
    @Param('id') id: string,
    @Body() dto: SetAccessModeDto,
    @Headers('x-correlation-id') correlationId?: string,
  ): Promise<AccessViewV1> {
    return this.access.setAccessMode(ctx, id, dto, this.corr(correlationId));
  }

  @Put('access/defaults')
  @OrgRoles('org-admin', 'operator')
  @HttpCode(HttpStatus.NO_CONTENT)
  setDefaults(
    @CurrentOrg() ctx: OrgContext,
    @Body() dto: SetDefaultsDto,
    @Headers('x-correlation-id') correlationId?: string,
  ): Promise<void> {
    return this.access.setDefaults(ctx, dto as never, this.corr(correlationId));
  }

  @Post('mt/vms/:id/access/drift-check')
  @OrgRoles('org-admin', 'operator')
  @HttpCode(HttpStatus.OK)
  driftCheck(@CurrentOrg() ctx: OrgContext, @Param('id') id: string, @Headers('x-correlation-id') correlationId?: string): Promise<AccessDriftReportV1> {
    return this.access.driftCheck(ctx, id, this.corr(correlationId));
  }

  @Post('mt/vms/:id/access/lockdown-plan')
  @OrgRoles('org-admin', 'operator')
  @HttpCode(HttpStatus.OK)
  lockdownPlan(@CurrentOrg() ctx: OrgContext, @Param('id') id: string, @Headers('x-correlation-id') correlationId?: string): Promise<LockdownPlanV1> {
    return this.access.lockdownPlan(ctx, id, this.corr(correlationId));
  }

  @Post('mt/vms/:id/access/lockdown-apply')
  @OrgRoles('org-admin') // LIVE GATE-D — org-admin signs; the live run is owner-gated (the port throws otherwise)
  @HttpCode(HttpStatus.OK)
  lockdownApply(@CurrentOrg() ctx: OrgContext, @Param('id') id: string, @Headers('x-correlation-id') correlationId?: string): Promise<{ converged: boolean }> {
    return this.access.lockdownApply(ctx, id, this.corr(correlationId));
  }

  @Post('mt/vms/:id/access/private-plan')
  @OrgRoles('org-admin', 'operator')
  @HttpCode(HttpStatus.OK)
  privatePlan(@CurrentOrg() ctx: OrgContext, @Param('id') id: string, @Headers('x-correlation-id') correlationId?: string): Promise<PrivatePlanV1> {
    return this.access.privatePlan(ctx, id, this.corr(correlationId));
  }

  @Post('mt/vms/:id/access/private-provision')
  @OrgRoles('org-admin') // LIVE GATE-D — org-admin signs; the live run is owner-gated
  @HttpCode(HttpStatus.OK)
  privateProvision(@CurrentOrg() ctx: OrgContext, @Param('id') id: string, @Headers('x-correlation-id') correlationId?: string): Promise<{ infraKind: string }> {
    return this.access.privateProvision(ctx, id, this.corr(correlationId));
  }

  private corr(header?: string): string {
    return header || 'c' + randomBytes(8).toString('hex');
  }
}

// re-export the DTOs so the controller spec can assert their validation grammar
export { SetAccessModeDto, SetDefaultsDto, IdParamGuardDto };
