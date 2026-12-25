import { BadRequestException, Controller, HttpCode, HttpStatus, Param, PipeTransform, Post, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import type { OwnershipAbandonResultV1, OwnershipOverrideResultV1 } from '@idlezero/contracts';
import { OrgContextGuard } from '../org-context.guard';
import { OrgRoles, OrgRolesGuard } from '../org-roles.guard';
import { CurrentOrg } from '../current-org.decorator';
import type { OrgContext } from '../org.service';
import { RolesGuard } from '../../auth/roles.guard';
import { Roles } from '../../auth/roles.decorator';
import { OwnershipAdminService, VM_ARM_ID } from './ownership-admin.service';

/** 400 for a path parameter that is not a VM resource id — before anything is read (§2 core 1: malformed input, no side effect). */
class VmArmIdPipe implements PipeTransform<string, string> {
  transform(value: string): string {
    if (typeof value !== 'string' || value.length > 400 || !VM_ARM_ID.test(value)) throw new BadRequestException('azureId must be an Azure virtualMachines resource id (URL-encoded)');
    return value;
  }
}

/**
 * Abandon an unfinished ownership operation (design §13.6.7). org-admin ONLY, of the operation's own organization: the
 * id is looked up in the registry and another organization's document reads as absent (404). The path parameter is the
 * URL-encoded ARM id of the VM; a malformed one is a 400 before anything is read. Mutating: CSRF runs globally.
 */
@Controller('mt/ownership')
@UseGuards(OrgContextGuard, OrgRolesGuard)
export class OwnershipAdminController {
  constructor(private readonly admin: OwnershipAdminService) {}

  @Post(':azureId/abandon')
  @OrgRoles('org-admin')
  @HttpCode(HttpStatus.OK)
  abandon(@CurrentOrg() ctx: OrgContext, @Param('azureId', new VmArmIdPipe()) azureId: string): Promise<OwnershipAbandonResultV1> {
    return this.admin.abandon(ctx, azureId, `user:${ctx.userId}`);
  }
}

/**
 * Resolve an unresolvable ownership write (design §13.6.7, OP-15). PLATFORM role only — never an org-admin. The operator is
 * the session's user; the audit row lands in the owning organization's log and names them.
 */
@Controller('platform/ownership')
@UseGuards(RolesGuard)
@Roles('admin')
export class PlatformOwnershipController {
  constructor(private readonly admin: OwnershipAdminService) {}

  @Post(':azureId/override')
  @HttpCode(HttpStatus.OK)
  override(@Param('azureId', new VmArmIdPipe()) azureId: string, @Req() req: Request): Promise<OwnershipOverrideResultV1> {
    const r = req as Request & { gatewayPrincipal?: boolean; gatewayContext?: { userId?: string } };
    const operator = r.gatewayPrincipal ? (r.gatewayContext?.userId ?? null) : (req.session?.userId ?? null);
    return this.admin.override(operator ?? 'unknown', azureId);
  }
}
