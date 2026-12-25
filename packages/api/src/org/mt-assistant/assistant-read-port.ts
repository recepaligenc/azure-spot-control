import { ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import type { AssistantSourceV1, StopCauseSummary } from '@idlezero/contracts';
import { canonicalStopResource } from '../../mt-events/stop-runtime/evidence-store';
import { StopCauseReadStore } from '../../mt-events/stop-runtime/read-store';
import { StopRuntimeMode } from '../../mt-events/stop-runtime/runtime-mode';
import { MtAuditService } from '../mt-audit/mt-audit.service';
import { MtCostService } from '../mt-cost/mt-cost.service';
import { MtSaasFeedService } from '../mt-saas-feed/mt-saas-feed.module';
import { BoxOperationsService } from '../mt-vms/box-operations.service';
import { MtVmsService } from '../mt-vms/mt-vms.service';
import type { OrgContext } from '../org.service';
import { MongoVmsRepo } from '../repos/vms.repo';
import { SOURCE_ROLES, roleAllows, type AssistantReadPort, type AssistantVmRef } from './assistant-tools';
import { VmDiagnosticsService } from './vm-diagnostics.service';

const DAY_MS = 86_400_000;

/**
 * The assistant's read port (UI-P1-003 wave 8): each source is read through the EXISTING service behind its own route,
 * called with the ASKER's own context — so the assistant sees exactly what that person's screens show, never more.
 * `runTool` has already checked the catalogue, the organisation's setting, the role and the chat's scope; the role is
 * checked here once more so a wiring mistake fails closed (a 403 is reported as "your role does not see this").
 *
 * None of the called services takes an AbortSignal; the live reads carry their own bounds (the activity log caps its
 * events, the serial-log fetch has an 8-second timeout) and `runTool` stops waiting at its own deadline.
 */
@Injectable()
export class AssistantReadPortImpl implements AssistantReadPort {
  constructor(
    private readonly vms: MtVmsService,
    private readonly feed: MtSaasFeedService,
    private readonly boxOps: BoxOperationsService,
    private readonly audit: MtAuditService,
    private readonly cost: MtCostService,
    private readonly stopReads: StopCauseReadStore,
    private readonly stopMode: StopRuntimeMode,
    private readonly vmsRepo: MongoVmsRepo,
    private readonly diagnostics: VmDiagnosticsService,
  ) {}

  /**
   * The machine as `GET /mt/vms/:id` shows it to this person; null when it is not in their organisation. `ref` is the
   * machine's id or, failing that, its exact name (ASSIST-F-004 live finding: in a general chat the model only knows the
   * name the person typed). Both lookups go through this organisation's own collection, so another organisation's
   * machine is never found by either.
   */
  async findVm(ctx: OrgContext, ref: string): Promise<AssistantVmRef | null> {
    const byId = await this.getVm(ctx, ref);
    if (byId) return byId;
    const named = await this.vmsRepo.findByName(ctx, ref);
    return named ? this.getVm(ctx, String(named._id)) : null;
  }

  private async getVm(ctx: OrgContext, id: string): Promise<AssistantVmRef | null> {
    try {
      const v = await this.vms.get(ctx, id);
      return { id: v.id, name: v.name, priority: v.priority, powerState: v.powerState };
    } catch (e) {
      if (e instanceof NotFoundException) return null;
      throw e;
    }
  }

  async read(ctx: OrgContext, source: Exclude<AssistantSourceV1, 'vm-serial-log'>, vmId: string | null, signal: AbortSignal): Promise<unknown> {
    this.assertRole(ctx, source);
    if (signal.aborted) throw new Error('the read was cancelled');
    switch (source) {
      case 'vm-list':
        return this.machineList(ctx); // GET /mt/vms, reduced to four fields (ASSIST-F-005)
      case 'vm-status':
        return this.vms.get(ctx, need(vmId)); // GET /mt/vms/:id
      case 'vm-audit':
        return this.vms.audit(ctx, need(vmId)); // GET /mt/vms/:id/audit
      case 'stop-causes':
        return this.stopCauses(ctx, need(vmId)); // GET /mt/stop-causes/vm/:id
      case 'eviction-history':
        return this.feed.evictionHistory(ctx); // GET /mt/eviction-history
      case 'notifications':
        return this.feed.notifications(ctx); // GET /mt/notifications
      case 'box-operations':
        return this.boxOps.list(ctx); // GET /mt/box-operations
      case 'org-audit':
        return this.audit.list(ctx); // GET /mt/audit
      case 'cost-history':
        return this.cost.history(ctx, 6); // GET /mt/cost/history (default 6 months)
      case 'vm-activity-log':
        return this.diagnostics.activityLog(ctx, need(vmId)); // GET /mt/vms/:id/activity-log
      default: {
        const unknown: never = source;
        throw new Error(`no reader for source ${String(unknown)}`);
      }
    }
  }

  /**
   * The organisation's machines as `GET /mt/vms` lists them for this person, cut to the four fields the plan allows
   * (ASSIST-F-005): no tags, Azure resource ids, costs or schedules go to the provider from this source.
   */
  private async machineList(ctx: OrgContext): Promise<{ machines: AssistantVmRef[] }> {
    const all = await this.vms.list(ctx);
    return { machines: all.map((v) => ({ id: v.id, name: v.name, powerState: v.powerState, priority: v.priority })) };
  }

  /** The raw serial tail, or null when boot diagnostics are off. A refusal by Azure is a failed read, not "off". */
  async serialLog(ctx: OrgContext, vmId: string, signal: AbortSignal): Promise<string | null> {
    this.assertRole(ctx, 'vm-serial-log');
    if (signal.aborted) throw new Error('the read was cancelled');
    const r = await this.diagnostics.bootLogRaw(ctx, vmId);
    if (r.status === 'ok' && r.raw !== null) return r.raw;
    if (r.status === 'not_enabled') return null;
    throw new Error(r.status === 'forbidden' ? 'Azure refused this account the boot-log read' : 'the boot log could not be read');
  }

  private assertRole(ctx: OrgContext, source: AssistantSourceV1): void {
    if (!roleAllows(SOURCE_ROLES[source], ctx.role)) throw new ForbiddenException('your role does not see this');
  }

  /**
   * The same read as `StopCausesController.vmSummary` (`mt-saas-feed/stop-causes.controller.ts`): the machine from the
   * caller's organisation, then the durable stop-cause summary of the last 30 days, or the legacy marker when the
   * durable runtime is off or the machine is not an Azure resource.
   */
  private async stopCauses(ctx: OrgContext, vmId: string): Promise<StopCauseSummary | { provenance: 'legacy' }> {
    const vm = await this.vmsRepo.get(ctx, vmId);
    if (!vm) throw new NotFoundException('VM not found');
    if (!this.stopMode.enabled || !vm.azureId.toLowerCase().startsWith('/subscriptions/')) return { provenance: 'legacy' };
    const to = new Date();
    return this.stopReads.summary(ctx, new Date(to.getTime() - 30 * DAY_MS), to, {
      accountId: vm.accountId,
      resourceId: canonicalStopResource(vm.azureId),
      vmId: vm.vmId ?? null,
    });
  }
}

function need(vmId: string | null): string {
  if (!vmId) throw new NotFoundException('no machine named');
  return vmId;
}
