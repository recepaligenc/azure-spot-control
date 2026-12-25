import { BadRequestException, Controller, Get, Param, UseGuards } from '@nestjs/common';
import type { VmActivityEvent } from '@idlezero/contracts';
import { CurrentOrg } from '../current-org.decorator';
import { OrgContextGuard } from '../org-context.guard';
import { OrgRoles, OrgRolesGuard } from '../org-roles.guard';
import type { OrgContext } from '../org.service';
import { VmDiagnosticsService, type BootLogView } from './vm-diagnostics.service';

const VM_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

function vmIdOf(id: string): string {
  if (!VM_ID_RE.test(id)) throw new BadRequestException('invalid machine id');
  return id;
}

/**
 * The per-VM LIVE diagnostics reads (UI-P1-003 wave 8, plan row 8 — the Events/diagnostics side): the machine's Azure
 * activity log and its boot-log error lines. They sit beside the other per-VM reads under `mt/vms/:id/…` (separate
 * literal segments, so they cannot collide with `GET mt/vms/:id`) and are served from the assistant module because the
 * assistant reads them through the same service. org-admin and operator only (the roles of the machine's power
 * actions); the machine is looked up in the caller's organisation (another organisation's id → 404); the read uses the
 * organisation's own account credential (R1). The boot log never leaves raw: only the reduced, redacted error lines.
 */
@Controller('mt/vms/:id')
@UseGuards(OrgContextGuard, OrgRolesGuard)
export class MtVmDiagnosticsController {
  constructor(private readonly diagnostics: VmDiagnosticsService) {}

  @Get('activity-log')
  @OrgRoles('org-admin', 'operator')
  activityLog(@CurrentOrg() ctx: OrgContext, @Param('id') id: string): Promise<VmActivityEvent[]> {
    return this.diagnostics.activityLog(ctx, vmIdOf(id));
  }

  @Get('boot-log')
  @OrgRoles('org-admin', 'operator')
  bootLog(@CurrentOrg() ctx: OrgContext, @Param('id') id: string): Promise<BootLogView> {
    return this.diagnostics.bootLog(ctx, vmIdOf(id));
  }
}
