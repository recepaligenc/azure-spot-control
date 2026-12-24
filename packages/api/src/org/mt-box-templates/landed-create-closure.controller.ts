import { Body, Controller, HttpCode, Param, Post, UseGuards } from '@nestjs/common';
import { IsString, Matches, MaxLength, MinLength } from 'class-validator';
import { CurrentOrg } from '../current-org.decorator';
import { OrgContextGuard } from '../org-context.guard';
import { OrgRoles, OrgRolesGuard } from '../org-roles.guard';
import type { OrgContext } from '../org.service';
import { AttemptIdParams } from './box-template.dtos';
import { UnsafeJsonGuard } from './unsafe-json.guard';
import { LandedCreateClosureService } from './landed-create-closure.service';
class ConfirmationDto { @IsString() @Matches(/^[a-f0-9]{64}$/) expectedRevision!: string; }
class AttestationDto extends ConfirmationDto { @IsString() @MinLength(1) @MaxLength(1000) reason!: string; }
@Controller('mt/vms/attempts')
@UseGuards(OrgContextGuard, OrgRolesGuard, UnsafeJsonGuard)
@OrgRoles('org-admin')
export class LandedCreateClosureController {
  constructor(private readonly closure: LandedCreateClosureService) {}
  @Post(':requestId/verify-complete') @HttpCode(200)
  verify(@CurrentOrg() ctx: OrgContext, @Param() p: AttemptIdParams, @Body() dto: ConfirmationDto) {
    return this.closure.complete(ctx, p.requestId, dto.expectedRevision, 'technical-verified');
  }
  @Post(':requestId/attest-complete') @HttpCode(200)
  attest(@CurrentOrg() ctx: OrgContext, @Param() p: AttemptIdParams, @Body() dto: AttestationDto) {
    return this.closure.complete(ctx, p.requestId, dto.expectedRevision, 'operator-attested', dto.reason);
  }
}
