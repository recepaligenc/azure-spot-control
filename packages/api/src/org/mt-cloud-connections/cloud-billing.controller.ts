import { Body, Controller, Get, Header, Param, Post, UseGuards } from '@nestjs/common';
import { IsBoolean, IsInt, Min } from 'class-validator';
import type { AwsBillingPrepareV1, AwsBillingVerifyV1 } from '../../../../contracts/src/cloud-connections';
import { OrgContextGuard } from '../org-context.guard';
import { OrgRoles, OrgRolesGuard } from '../org-roles.guard';
import { CurrentOrg } from '../current-org.decorator';
import type { OrgContext } from '../org.service';
import { CloudBillingService } from './cloud-billing.service';
class BillingGeneration implements AwsBillingPrepareV1 { @IsInt() @Min(1) expectedGeneration!: number; }
class VerifyBilling extends BillingGeneration implements AwsBillingVerifyV1 { @IsBoolean() setupApplied!: boolean; }
@Controller('mt/cloud-connections')
@UseGuards(OrgContextGuard, OrgRolesGuard)
@OrgRoles('org-admin')
export class CloudBillingController {
  constructor(private readonly billing: CloudBillingService) {}
  @Post(':id/billing/prepare') @Header('Cache-Control', 'private, no-store')
  prepare(@CurrentOrg() ctx: OrgContext, @Param('id') id: string, @Body() input: BillingGeneration) { return this.billing.prepare(ctx, id, input); }
  @Get(':id/billing/setup') @Header('Cache-Control', 'private, no-store')
  setup(@CurrentOrg() ctx: OrgContext, @Param('id') id: string) { return this.billing.artifact(ctx, id); }
  @Post(':id/billing/verify') @Header('Cache-Control', 'private, no-store')
  verify(@CurrentOrg() ctx: OrgContext, @Param('id') id: string, @Body() input: VerifyBilling) { return this.billing.verify(ctx, id, input); }
  @Post(':id/billing/revoke') @Header('Cache-Control', 'private, no-store')
  revoke(@CurrentOrg() ctx: OrgContext, @Param('id') id: string, @Body() input: BillingGeneration) { return this.billing.revoke(ctx, id, input); }
}
