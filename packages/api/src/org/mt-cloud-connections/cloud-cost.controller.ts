import { Body, Controller, Get, Header, Param, Post, UseGuards } from '@nestjs/common';
import { IsBoolean, IsInt, Matches, Max, Min } from 'class-validator';
import { OrgContextGuard } from '../org-context.guard';
import { OrgRoles, OrgRolesGuard } from '../org-roles.guard';
import { CurrentOrg } from '../current-org.decorator';
import type { OrgContext } from '../org.service';
import { CloudCostService } from './cloud-cost.service';
class CostGeneration { @IsInt() @Min(1) expectedGeneration!: number; }
class CostApproval extends CostGeneration {
  @Matches(/^[a-f0-9]{32}$/) approvalId!: string;
  @IsInt() @Min(1) @Max(100) maxRequests!: number;
  @IsBoolean() acknowledgePaidQueries!: boolean;
}
class CostBudget extends CostGeneration { @Matches(/^budget:[a-f0-9]{32}$/) budgetId!: string; }
class CostQuery extends CostBudget {
  @Matches(/^[a-f0-9]{32}$/) requestId!: string;
  @IsBoolean() acknowledgePaidQuery!: boolean;
}
@Controller('mt/cloud-connections')
@UseGuards(OrgContextGuard, OrgRolesGuard)
@OrgRoles('org-admin', 'finops')
export class CloudCostController {
  constructor(private readonly costs: CloudCostService) {}
  @Get(':id/cost') @OrgRoles('org-admin', 'finops', 'auditor') @Header('Cache-Control', 'private, no-store')
  cached(@CurrentOrg() ctx: OrgContext, @Param('id') id: string) { return this.costs.cached(ctx, id); }
  @Post(':id/cost/approve') @Header('Cache-Control', 'private, no-store')
  approve(@CurrentOrg() ctx: OrgContext, @Param('id') id: string, @Body() input: CostApproval) { return this.costs.approve(ctx, id, input); }
  @Post(':id/cost/query') @Header('Cache-Control', 'private, no-store')
  query(@CurrentOrg() ctx: OrgContext, @Param('id') id: string, @Body() input: CostQuery) { return this.costs.query(ctx, id, input); }
  @Post(':id/cost/revoke') @Header('Cache-Control', 'private, no-store')
  revoke(@CurrentOrg() ctx: OrgContext, @Param('id') id: string, @Body() input: CostBudget) { return this.costs.revoke(ctx, id, input); }
}
