import { OwnershipRetryDto } from '../ownership/ownership-retry.dto';
import type { OwnershipReceiptV1 } from '@idlezero/contracts';
import { Body, Controller, Get, HttpCode, HttpStatus, Post, UseGuards } from '@nestjs/common';
import { IsString, Matches, MaxLength } from 'class-validator';
import type { UnmanagedReportV1, UnmanagedVm } from '@idlezero/contracts';
import { OrgContextGuard } from '../org-context.guard';
import { OrgRoles, OrgRolesGuard } from '../org-roles.guard';
import { CurrentOrg } from '../current-org.decorator';
import type { OrgContext } from '../org.service';
import { MtGovernanceService } from './mt-governance.service';

class AdoptVmDto extends OwnershipRetryDto {
  /** The org account the VM was DISCOVERED through (GAP-CONN A2 account binding). */
  @IsString()
  @MaxLength(64)
  @Matches(/^[A-Za-z0-9_-]+$/, { message: 'accountId must be an account id' })
  accountId!: string;

  @IsString()
  @MaxLength(400)
  // EXACT VM grammar (codex wave-review B1): a permissive `/providers/.+` accepted forged non-VM suffixes;
  // adopt may only ever name a virtualMachines resource (same grammar as azure-locator's VM_RESOURCE_ID).
  @Matches(/^\/subscriptions\/[^/]+\/resourceGroups\/[^/]+\/providers\/Microsoft\.Compute\/virtualMachines\/[^/]+$/i, { message: 'azureId must be an Azure virtualMachines resource id' })
  azureId!: string;
}

/**
 * Org-scoped fleet governance — discover unmanaged VMs in the org's accounts + adopt a spot one. Reads + adopt are
 * org-admin only (a governance action). Adoption stamps the org claim; the LIVE tag write is owner-gated (GATE-D).
 */
@Controller('mt/governance')
@UseGuards(OrgContextGuard, OrgRolesGuard)
export class MtGovernanceController {
  constructor(private readonly gov: MtGovernanceService) {}

  @Get('unmanaged')
  @OrgRoles('org-admin')
  unmanaged(@CurrentOrg() ctx: OrgContext): Promise<UnmanagedVm[]> {
    return this.gov.listUnmanaged(ctx);
  }

  /** Account-honest discovery report (GAP-CONN A2). READ opens to the fleet-visibility roles (owner-adjudicated
   *  2026-07-19): org-admin + finops + auditor — same read set as observe/cost surfaces. Adopt stays admin-only. */
  @Get('unmanaged-report')
  @OrgRoles('org-admin', 'finops', 'auditor')
  unmanagedReport(@CurrentOrg() ctx: OrgContext): Promise<UnmanagedReportV1> {
    return this.gov.unmanagedReport(ctx);
  }

  @Post('adopt')
  @OrgRoles('org-admin')
  @HttpCode(HttpStatus.OK)
  adopt(@CurrentOrg() ctx: OrgContext, @Body() dto: AdoptVmDto): Promise<void | OwnershipReceiptV1> {
    return this.gov.adopt(ctx, dto.accountId, dto.azureId, `user:${ctx.userId}`, dto.operationId);
  }
}
