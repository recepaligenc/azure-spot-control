import { Controller, Get, HttpCode, HttpStatus, Param, Post, UseGuards } from '@nestjs/common';
import type { BoxOperationV1 } from '@idlezero/contracts';
import { CurrentOrg } from '../current-org.decorator';
import { OrgContextGuard } from '../org-context.guard';
import { OrgRoles, OrgRolesGuard } from '../org-roles.guard';
import type { OrgContext } from '../org.service';
import { BoxOperationsService } from './box-operations.service';

/**
 * BOX OPERATIONS (LIFE-1 Part 2 A5): the journaled deletes of this org, reachable without the box row or the VM —
 * a result survives a refresh or a lost response. org-admin only; org-scoped (another org's id is not in this org's
 * collection → 404); CSRF guards every POST (global guard).
 *
 * The prefix is `mt/box-operations`, not the plan's `mt/vms/operations`: `GET mt/vms/:id` already exists, so
 * `GET mt/vms/operations` would resolve to the box detail of a box named "operations" depending on registration order.
 */
@Controller('mt/box-operations')
@UseGuards(OrgContextGuard, OrgRolesGuard)
export class MtBoxOperationsController {
  constructor(private readonly boxOps: BoxOperationsService) {}

  /** Unresolved operations plus finished results not yet seen (last 7 days). */
  @Get()
  @OrgRoles('org-admin')
  list(@CurrentOrg() ctx: OrgContext): Promise<BoxOperationV1[]> {
    return this.boxOps.list(ctx);
  }

  @Get(':opId')
  @OrgRoles('org-admin')
  get(@CurrentOrg() ctx: OrgContext, @Param('opId') opId: string): Promise<BoxOperationV1> {
    return this.boxOps.get(ctx, opId);
  }

  @Post(':opId/resume')
  @OrgRoles('org-admin')
  @HttpCode(HttpStatus.OK)
  resume(@CurrentOrg() ctx: OrgContext, @Param('opId') opId: string): Promise<BoxOperationV1> {
    return this.boxOps.resume(ctx, opId);
  }

  @Post(':opId/cancel')
  @OrgRoles('org-admin')
  @HttpCode(HttpStatus.OK)
  cancel(@CurrentOrg() ctx: OrgContext, @Param('opId') opId: string): Promise<BoxOperationV1> {
    return this.boxOps.cancel(ctx, opId);
  }

  @Post(':opId/acknowledge')
  @OrgRoles('org-admin')
  @HttpCode(HttpStatus.OK)
  acknowledge(@CurrentOrg() ctx: OrgContext, @Param('opId') opId: string): Promise<BoxOperationV1> {
    return this.boxOps.acknowledge(ctx, opId);
  }

  /** The owner has seen a finished result; it leaves the card. */
  @Post(':opId/seen')
  @OrgRoles('org-admin')
  @HttpCode(HttpStatus.NO_CONTENT)
  seen(@CurrentOrg() ctx: OrgContext, @Param('opId') opId: string): Promise<void> {
    return this.boxOps.markSeen(ctx, opId);
  }
}
