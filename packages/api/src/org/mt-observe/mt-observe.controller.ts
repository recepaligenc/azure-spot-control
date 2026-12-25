import { Body, Controller, Delete, Get, Param, Post, Query, UseGuards } from '@nestjs/common';
import { IsIn, IsString, MaxLength, MinLength } from 'class-validator';
// VALUE import via the relative contract file (repo convention — runtime bare-specifier value require would fail).
import { OBSERVATION_SCOPES } from '../../../../contracts/src/m14-observe';
import type { DiscoveredVmV1, ObservationScopeV1, ObservedCostV1, ObservedVmListV1, ObservedVmV1, ObserveRequestV1, SetObservationScopeRequestV1 } from '@idlezero/contracts';
import { OrgContextGuard } from '../org-context.guard';
import { OrgRoles, OrgRolesGuard } from '../org-roles.guard';
import { CurrentOrg } from '../current-org.decorator';
import type { OrgContext } from '../org.service';
import { MtObserveService } from './mt-observe.service';

class ObserveDto implements ObserveRequestV1 {
  @IsString() @MinLength(1) @MaxLength(64) accountId!: string;
  @IsString() @MinLength(1) @MaxLength(512) azureVmId!: string;
}

class SetScopeDto implements SetObservationScopeRequestV1 {
  @IsString() @MinLength(1) @MaxLength(64) accountId!: string;
  @IsIn(OBSERVATION_SCOPES as readonly string[], { message: 'scope must be exclusive or shared' }) scope!: ObservationScopeV1;
}

/**
 * BEYOND-SPOT C2 — observe an existing VM for READ-ONLY cost tracking (owner GATE-A 2026-07-10). Cost is MONEY data,
 * so the whole surface is role-gated to org-admin/finops/auditor (mirrors mt-cost); the MUTATING routes (observe /
 * release) are further narrowed to org-admin (method-level override + a service-side assertManage defense-in-depth).
 * There is NO power/tag/schedule route here — observing never mutates the VM.
 */
@Controller('mt/observe')
@OrgRoles('org-admin', 'finops', 'auditor')
@UseGuards(OrgContextGuard, OrgRolesGuard)
export class MtObserveController {
  constructor(private readonly svc: MtObserveService) {}

  /** The org's observed VMs (+ canManage). */
  @Get()
  list(@CurrentOrg() ctx: OrgContext): Promise<ObservedVmListV1> {
    return this.svc.list(ctx);
  }

  /** Candidate VMs to observe in an account's exclusive scope (literal path BEFORE :id). */
  @Get('discover')
  discover(
    @CurrentOrg() ctx: OrgContext,
    @Query('accountId') accountId: string,
    @Query('pageToken') pageToken?: string,
  ): Promise<{ candidates: DiscoveredVmV1[]; nextPageToken?: string }> {
    return this.svc.discover(ctx, accountId, pageToken);
  }

  /** Declare an account's observation scope (org-admin; literal path BEFORE :id). exclusive unlocks observation. */
  @Post('scope')
  @OrgRoles('org-admin')
  setScope(@CurrentOrg() ctx: OrgContext, @Body() dto: SetScopeDto): Promise<{ ok: true; scope: ObservationScopeV1 }> {
    return this.svc.setScope(ctx, dto.accountId, dto.scope);
  }

  /** Start observing (org-admin — cost/money mutation of the observed set). */
  @Post()
  @OrgRoles('org-admin')
  observe(@CurrentOrg() ctx: OrgContext, @Body() dto: ObserveDto): Promise<ObservedVmV1> {
    return this.svc.observe(ctx, dto);
  }

  /** The bounded-window cost for one observed VM (literal-then-param; :id/cost is unambiguous). */
  @Get(':id/cost')
  cost(@CurrentOrg() ctx: OrgContext, @Param('id') id: string): Promise<ObservedCostV1> {
    return this.svc.costOf(ctx, id);
  }

  /** Stop observing (org-admin). */
  @Delete(':id')
  @OrgRoles('org-admin')
  release(@CurrentOrg() ctx: OrgContext, @Param('id') id: string): Promise<{ ok: true }> {
    return this.svc.release(ctx, id);
  }
}
