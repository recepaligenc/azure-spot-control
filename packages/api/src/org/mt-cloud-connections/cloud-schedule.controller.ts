import { Body, Controller, Get, Header, HttpCode, Param, Post, Query, UseGuards } from '@nestjs/common';
import { ArrayMaxSize, ArrayUnique, IsArray, IsBoolean, IsDefined, IsIn, IsInt, IsObject, IsString, Matches, Max, MaxLength, Min, MinLength, ValidateIf, ValidateNested } from 'class-validator';
import { Type } from 'class-transformer';
import type { AwsSchedulePrepareV1, AwsScheduleVerifyV1, CloudOverrideInputV1, CloudPowerResolveV1, CloudScheduleInputV1, CloudScheduleWindowV1 } from '../../../../contracts/src/cloud-connections';
import { CurrentOrg } from '../current-org.decorator';
import { OrgContextGuard } from '../org-context.guard';
import { OrgRoles, OrgRolesGuard } from '../org-roles.guard';
import type { OrgContext } from '../org.service';
import { CloudScheduleAccessService } from './cloud-schedule-access.service';
import { CloudScheduleService } from './cloud-schedule.service';
class Generation implements AwsSchedulePrepareV1 { @IsInt() @Min(1) expectedGeneration!: number; }
class Verify extends Generation implements AwsScheduleVerifyV1 {
  @IsString() @MaxLength(512) resourceId!: string;
  @IsBoolean() setupApplied!: boolean;
}
class Target { @IsString() @MaxLength(512) resourceId!: string; }
class IntentInput extends Generation {
  @IsString() @MaxLength(512) resourceId!: string;
  @IsString() @Matches(/^[a-f0-9]{32}$/) requestId!: string;
  @IsInt() @Min(0) expectedCommandVersion!: number;
  @IsString() @Matches(/^[a-f0-9]{64}$/) expectedRevision!: string;
  @IsBoolean() acknowledgeComputeCharges!: boolean;
}
class Window implements CloudScheduleWindowV1 {
  @IsBoolean() enabled!: boolean;
  @ValidateIf(o => o.enabled === true) @IsString() @Matches(/^([01]\d|2[0-3]):[0-5]\d$/) openUk!: string | null;
  @ValidateIf(o => o.enabled === true) @IsString() @Matches(/^([01]\d|2[0-3]):[0-5]\d$/) closeUk!: string | null;
  @ValidateIf(o => o.enabled === true) @IsArray() @ArrayMaxSize(7) @ArrayUnique() @IsInt({ each: true }) @Min(1, { each: true }) @Max(7, { each: true }) days!: number[];
  @IsString() @MaxLength(64) tz!: string;
}
class Save extends IntentInput implements CloudScheduleInputV1 {
  @IsDefined() @IsObject() @ValidateNested() @Type(() => Window) schedule!: Window;
}
class Override extends IntentInput implements CloudOverrideInputV1 { @IsIn(['none', 'run', 'stop']) override!: 'none' | 'run' | 'stop'; }
class Resolve extends Generation implements CloudPowerResolveV1 {
  @IsBoolean() providerSettled!: boolean;
  @IsString() @MinLength(20) @MaxLength(500) reason!: string;
}
@Controller('mt/cloud-connections')
@UseGuards(OrgContextGuard, OrgRolesGuard)
@OrgRoles('org-admin')
export class CloudScheduleController {
  constructor(private readonly access: CloudScheduleAccessService, private readonly schedule: CloudScheduleService) {}
  @Post(':id/schedule-access/prepare') @Header('Cache-Control', 'private, no-store')
  prepare(@CurrentOrg() ctx: OrgContext, @Param('id') id: string, @Body() input: Generation) { return this.access.prepare(ctx, id, input); }
  @Get(':id/schedule-access/setup') @Header('Cache-Control', 'private, no-store')
  setup(@CurrentOrg() ctx: OrgContext, @Param('id') id: string) { return this.access.artifact(ctx, id); }
  @Post(':id/schedule-access/verify') @Header('Cache-Control', 'private, no-store')
  verify(@CurrentOrg() ctx: OrgContext, @Param('id') id: string, @Body() input: Verify) { return this.access.verify(ctx, id, input); }
  @Post(':id/schedule-access/revoke') @Header('Cache-Control', 'private, no-store')
  revoke(@CurrentOrg() ctx: OrgContext, @Param('id') id: string, @Body() input: Generation) { return this.access.revoke(ctx, id, input); }
  @Get(':id/schedule') @Header('Cache-Control', 'private, no-store') @OrgRoles('org-admin', 'operator', 'viewer', 'finops', 'auditor')
  view(@CurrentOrg() ctx: OrgContext, @Param('id') id: string, @Query() input: Target) { return this.schedule.view(ctx, id, input.resourceId); }
  @Post(':id/schedule') @HttpCode(202) @Header('Cache-Control', 'private, no-store') @OrgRoles('org-admin', 'operator')
  save(@CurrentOrg() ctx: OrgContext, @Param('id') id: string, @Body() input: Save) { return this.schedule.save(ctx, id, input); }
  @Post(':id/schedule/override') @HttpCode(202) @Header('Cache-Control', 'private, no-store') @OrgRoles('org-admin', 'operator')
  override(@CurrentOrg() ctx: OrgContext, @Param('id') id: string, @Body() input: Override) { return this.schedule.override(ctx, id, input); }
  @Get(':id/schedule/requests/:requestId') @Header('Cache-Control', 'private, no-store') @OrgRoles('org-admin', 'operator', 'viewer', 'finops', 'auditor')
  observe(@CurrentOrg() ctx: OrgContext, @Param('id') id: string, @Param('requestId') requestId: string) { return this.schedule.observe(ctx, id, requestId); }
  @Post(':id/schedule/requests/:requestId/resolve') @Header('Cache-Control', 'private, no-store')
  resolve(@CurrentOrg() ctx: OrgContext, @Param('id') id: string, @Param('requestId') requestId: string, @Body() input: Resolve) { return this.schedule.resolve(ctx, id, requestId, input); }
}
