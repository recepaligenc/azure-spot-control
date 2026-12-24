import { Body, Controller, Get, Header, HttpCode, Param, Post, Query, UseGuards } from '@nestjs/common';
import { IsBoolean, IsIn, IsInt, IsString, Matches, MaxLength, Min, MinLength } from 'class-validator';
import type { AwsControlPrepareV1, AwsControlVerifyV1, CloudPowerInputV1, CloudPowerResolveV1 } from '../../../../contracts/src/cloud-connections';
import { OrgContextGuard } from '../org-context.guard';
import { OrgRoles, OrgRolesGuard } from '../org-roles.guard';
import { CurrentOrg } from '../current-org.decorator';
import type { OrgContext } from '../org.service';
import { CloudControlService } from './cloud-control.service';
import { CloudPowerService } from './cloud-power.service';
class Generation implements AwsControlPrepareV1 { @IsInt() @Min(1) expectedGeneration!: number; }
class VerifyControl extends Generation implements AwsControlVerifyV1 {
  @IsString() @MaxLength(512) resourceId!: string;
  @IsBoolean() setupApplied!: boolean;
}
class PowerInput extends Generation implements CloudPowerInputV1 {
  @IsInt() @Min(0) expectedPowerVersion!: number;
  @IsString() @MaxLength(512) resourceId!: string;
  @IsIn(['start', 'stop']) action!: 'start' | 'stop';
  @IsString() @Matches(/^[a-f0-9]{32}$/) requestId!: string;
  @IsBoolean() acknowledgeComputeCharges!: boolean;
}
class PendingQuery { @IsString() @MaxLength(512) resourceId!: string; }
class ResolveInput extends Generation implements CloudPowerResolveV1 {
  @IsBoolean() providerSettled!: boolean;
  @IsString() @MinLength(20) @MaxLength(500) reason!: string;
}
@Controller('mt/cloud-connections')
@UseGuards(OrgContextGuard, OrgRolesGuard)
@OrgRoles('org-admin', 'operator', 'viewer', 'auditor', 'finops')
export class CloudPowerController {
  constructor(private readonly controls: CloudControlService, private readonly power: CloudPowerService) {}
  @Post(':id/control/prepare') @Header('Cache-Control', 'private, no-store') @OrgRoles('org-admin')
  prepare(@CurrentOrg() ctx: OrgContext, @Param('id') id: string, @Body() input: Generation) { return this.controls.prepare(ctx, id, input); }
  @Get(':id/control/setup') @Header('Cache-Control', 'private, no-store') @OrgRoles('org-admin')
  setup(@CurrentOrg() ctx: OrgContext, @Param('id') id: string) { return this.controls.artifact(ctx, id); }
  @Post(':id/control/verify') @Header('Cache-Control', 'private, no-store') @OrgRoles('org-admin')
  verify(@CurrentOrg() ctx: OrgContext, @Param('id') id: string, @Body() input: VerifyControl) { return this.controls.verify(ctx, id, input); }
  @Post(':id/control/revoke') @Header('Cache-Control', 'private, no-store') @OrgRoles('org-admin')
  revoke(@CurrentOrg() ctx: OrgContext, @Param('id') id: string, @Body() input: Generation) { return this.controls.revoke(ctx, id, input); }
  @Post(':id/power') @HttpCode(202) @Header('Cache-Control', 'private, no-store') @OrgRoles('org-admin', 'operator')
  execute(@CurrentOrg() ctx: OrgContext, @Param('id') id: string, @Body() input: PowerInput) { return this.power.execute(ctx, id, input); }
  @Get(':id/power/:requestId') @Header('Cache-Control', 'private, no-store')
  observe(@CurrentOrg() ctx: OrgContext, @Param('id') id: string, @Param('requestId') requestId: string) { return this.power.observe(ctx, id, requestId); }
  @Get(':id/power-pending') @Header('Cache-Control', 'private, no-store')
  pending(@CurrentOrg() ctx: OrgContext, @Param('id') id: string, @Query() query: PendingQuery) { return this.power.pending(ctx, id, query.resourceId); }
  @Get(':id/power-requests') @Header('Cache-Control', 'private, no-store')
  list(@CurrentOrg() ctx: OrgContext, @Param('id') id: string) { return this.power.list(ctx, id); }
  @Post(':id/power/:requestId/resolve') @Header('Cache-Control', 'private, no-store') @OrgRoles('org-admin')
  resolve(@CurrentOrg() ctx: OrgContext, @Param('id') id: string, @Param('requestId') requestId: string, @Body() input: ResolveInput) { return this.power.resolve(ctx, id, requestId, input); }
}
