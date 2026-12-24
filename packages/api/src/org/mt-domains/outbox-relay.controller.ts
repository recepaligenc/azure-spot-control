import { Body, Controller, Get, HttpCode, Param, Post, UseGuards } from '@nestjs/common';
import { IsInt, IsString, MaxLength, Min, MinLength } from 'class-validator';
import { CurrentOrg } from '../current-org.decorator';
import { OrgContextGuard } from '../org-context.guard';
import { OrgRoles, OrgRolesGuard } from '../org-roles.guard';
import type { OrgContext } from '../org.service';
import { OutboxRelayService } from './outbox-relay.service';
class ReplayDto {
  @IsInt() @Min(1) revision!: number;
  @IsString() @MinLength(1) @MaxLength(500) reason!: string;
}
@Controller('v1/mt/domain-outbox')
@UseGuards(OrgContextGuard, OrgRolesGuard)
@OrgRoles('org-admin', 'operator')
export class OutboxRelayController {
  constructor(private readonly relay: OutboxRelayService) {}
  @Get()
  status(@CurrentOrg() ctx: OrgContext) { return this.relay.status(ctx); }
  @Post(':id/retry')
  @HttpCode(204)
  retry(@CurrentOrg() ctx: OrgContext, @Param('id') id: string, @Body() dto: ReplayDto) {
    return this.relay.retry(ctx, id, dto.revision, dto.reason);
  }
}
