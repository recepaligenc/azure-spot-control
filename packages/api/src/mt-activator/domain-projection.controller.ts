import { Body, Controller, Get, HttpCode, Param, Post, UseGuards } from '@nestjs/common';
import { IsInt, IsString, MaxLength, Min, MinLength } from 'class-validator';
import { CurrentOrg } from '../org/current-org.decorator';
import { OrgContextGuard } from '../org/org-context.guard';
import { OrgRoles, OrgRolesGuard } from '../org/org-roles.guard';
import type { OrgContext } from '../org/org.service';
import { DomainProjectionService } from './domain-projection.service';
class RetryProjectionDto {
  @IsInt() @Min(1) revision!: number;
  @IsString() @MinLength(1) @MaxLength(500) reason!: string;
}
@Controller('v1/mt/domain-projection')
@UseGuards(OrgContextGuard, OrgRolesGuard)
@OrgRoles('org-admin', 'operator')
export class DomainProjectionController {
  constructor(private readonly projection: DomainProjectionService) {}
  @Get() status(@CurrentOrg() ctx: OrgContext) { return this.projection.status(ctx); }
  @Post(':id/retry') @HttpCode(204)
  retry(@CurrentOrg() ctx: OrgContext, @Param('id') id: string, @Body() dto: RetryProjectionDto) {
    return this.projection.retry(ctx, id, dto.revision, dto.reason);
  }
}
