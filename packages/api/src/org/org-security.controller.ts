import { BadRequestException, Body, Controller, Get, Put, Req, UseGuards } from '@nestjs/common';
import { ArrayMaxSize, IsArray, IsString } from 'class-validator';
import type { Request } from 'express';
import { OrgContextGuard } from './org-context.guard';
import { OrgRoles, OrgRolesGuard } from './org-roles.guard';
import { CurrentOrg } from './current-org.decorator';
import { OrgService, type OrgContext } from './org.service';
import { validateAllowlistChange } from '../auth/ip-allowlist';

class SetAllowlistDto {
  @IsArray() @ArrayMaxSize(50) @IsString({ each: true }) cidrs!: string[];
}

/**
 * Org security settings (the per-org IP allowlist, §5). Org-bound + org-admin. The SET applies the self-lockout
 * pre-gate against the admin's CURRENT request IP (codex) — you cannot remove your own access in one move.
 */
@Controller('orgs/security')
@UseGuards(OrgContextGuard, OrgRolesGuard)
export class OrgSecurityController {
  constructor(private readonly orgs: OrgService) {}

  @Get('ip-allowlist')
  ipAllowlist(@CurrentOrg() ctx: OrgContext): { cidrs: string[] } {
    return { cidrs: ctx.ipAllowlist ?? [] };
  }

  @Put('ip-allowlist')
  @OrgRoles('org-admin')
  async setIpAllowlist(@CurrentOrg() ctx: OrgContext, @Body() dto: SetAllowlistDto, @Req() req: Request): Promise<{ cidrs: string[] }> {
    const cidrs = dto.cidrs.map((c) => c.trim()).filter(Boolean);
    const check = validateAllowlistChange(cidrs, req.ip ?? '');
    if (!check.ok) {
      throw new BadRequestException(
        check.error === 'self-lockout'
          ? 'this allowlist would lock you out — it must include your current IP'
          : `invalid CIDR: ${check.invalid}`,
      );
    }
    await this.orgs.setIpAllowlist(ctx.orgId, cidrs);
    return { cidrs };
  }
}
