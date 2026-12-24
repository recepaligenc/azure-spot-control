import { Body, Controller, Get, Header, Param, Post, Query, UseGuards } from '@nestjs/common';
import { ArrayMaxSize, IsArray, IsIn, IsInt, IsOptional, IsString, Matches, MaxLength, Min } from 'class-validator';
import { OrgContextGuard } from '../org-context.guard';
import { OrgRoles, OrgRolesGuard } from '../org-roles.guard';
import { CurrentOrg } from '../current-org.decorator';
import type { OrgContext } from '../org.service';
import { CloudConnectionsService } from './cloud-connections.service';
import type { CloudConnectionInput, GcpSigningKeyVerifyV1 } from '../../../../contracts/src/cloud-connections';
class VmQuery {
  @IsString() @MaxLength(512) resourceId!: string;
}
class VerifySigningKey implements GcpSigningKeyVerifyV1 {
  @IsString() @Matches(/^[A-Za-z0-9_-]{1,64}$/) targetKid!: string;
  @IsInt() @Min(1) expectedGeneration!: number;
  @IsString() @Matches(/^[a-f0-9]{64}$/) jwksDigest!: string;
}
class CreateConnection implements CloudConnectionInput {
  @IsIn(['aws', 'gcp']) provider!: 'aws' | 'gcp';
  @IsString() @MaxLength(80) name!: string;
  @IsOptional() @IsString() @MaxLength(12) accountId?: string;
  @IsOptional() @IsArray() @ArrayMaxSize(20) @IsString({ each: true }) @MaxLength(30, { each: true }) regions?: string[];
  @IsOptional() @IsString() @MaxLength(30) projectId?: string;
  @IsOptional() @IsString() @MaxLength(30) projectNumber?: string;
}
@Controller('mt/cloud-connections')
@UseGuards(OrgContextGuard, OrgRolesGuard)
@OrgRoles('org-admin', 'operator', 'auditor', 'viewer', 'finops')
export class CloudConnectionsController {
  constructor(private readonly connections: CloudConnectionsService) {}
  @Get('readiness') readiness() { return this.connections.readiness(); }
  @Get() list(@CurrentOrg() ctx: OrgContext) { return this.connections.list(ctx); }
  @Post() @OrgRoles('org-admin') create(@CurrentOrg() ctx: OrgContext, @Body() input: CreateConnection) { return this.connections.create(ctx, input); }
  @Get(':id/setup') @Header('Cache-Control', 'private, no-store') @OrgRoles('org-admin') setup(@CurrentOrg() ctx: OrgContext, @Param('id') id: string) { return this.connections.artifact(ctx, id); }
  @Get(':id/signing-key') @Header('Cache-Control', 'private, no-store') @OrgRoles('org-admin') signingKey(@CurrentOrg() ctx: OrgContext, @Param('id') id: string) { return this.connections.signingKey(ctx, id); }
  @Post(':id/signing-key/verify') @Header('Cache-Control', 'private, no-store') @OrgRoles('org-admin') verifySigningKey(@CurrentOrg() ctx: OrgContext, @Param('id') id: string, @Body() input: VerifySigningKey) { return this.connections.verifySigningKey(ctx, id, input); }
  @Post(':id/verify') @OrgRoles('org-admin') verify(@CurrentOrg() ctx: OrgContext, @Param('id') id: string) { return this.connections.verify(ctx, id); }
  @Get(':id/inventory') inventory(@CurrentOrg() ctx: OrgContext, @Param('id') id: string) { return this.connections.inventory(ctx, id); }
  @Get(':id/vm') @Header('Cache-Control', 'private, no-store') vm(@CurrentOrg() ctx: OrgContext, @Param('id') id: string, @Query() query: VmQuery) { return this.connections.vm(ctx, id, query.resourceId); }
  @Post(':id/disconnect') @OrgRoles('org-admin') disconnect(@CurrentOrg() ctx: OrgContext, @Param('id') id: string) { return this.connections.disconnect(ctx, id); }
}
