import { BadRequestException, ConflictException, ForbiddenException, Injectable } from '@nestjs/common';
import type { OrgContext } from '../org.service';
import { AzureInteractiveConnectService, type InteractiveActor } from '../mt-onboarding/azure-interactive-connect.service';
import { MongoAuditRepo } from '../repos/audit.repo';
import type { AzureInteractivePowerResultV1, AzureInteractiveVmV1 } from '../../../../contracts/src/azure-interactive-connect';
import { tagValues } from '../../azure/spot-org-gate';
import { TAG } from '../../azure/vm-tags';

/** A tag value that names an owner: anything but absent, null or a blank string. */
const ownerValue = (v: unknown) => v !== undefined && v !== null && !(typeof v === 'string' && v.trim() === '');

@Injectable()
export class AzureInteractiveVmService {
  private readonly running = new Set<string>();
  constructor(private readonly connections: AzureInteractiveConnectService, private readonly audit: MongoAuditRepo) {}
  private view(actor: InteractiveActor, connection: string, vm: Record<string, unknown>): AzureInteractiveVmV1 {
    const id = typeof vm.id === 'string' ? vm.id : '';
    const properties = vm.properties as { priority?: string; instanceView?: { statuses?: Array<{ code?: string }> } } | undefined;
    const powerState = properties?.instanceView?.statuses?.find(s => s.code?.startsWith('PowerState/'))?.code?.slice(11);
    const tags = vm.tags as Record<string, string> | undefined;
    const spot = properties?.priority?.toLowerCase() === 'spot';
    // Managed elsewhere = ANY ownership tag, in ANY casing (Azure tag names are case-insensitive — codex 2026-10-21
    // R4-1): another tool's or this platform's managedBy, or a workspace's spotOrg claim that outlived its managedBy.
    // An exact `tags.managedBy` read let `ManagedBy` through, and enroll + power then acted on that VM.
    const managedElsewhere = !!tags && (tagValues(tags, TAG.managedBy).some(ownerValue) || tagValues(tags, TAG.spotOrg).some(ownerValue));
    return { id, name: typeof vm.name === 'string' ? vm.name : '', resourceGroup: id.split('/')[4] ?? '',
      location: typeof vm.location === 'string' ? vm.location : '', priority: spot ? 'spot' : 'regular', ...(powerState ? { powerState } : {}),
      enrolled: this.connections.enrolled(actor, connection, id), manageable: spot && !managedElsewhere,
      ...(!spot ? { reason: 'Only Spot VMs support manual control in this connection' } : managedElsewhere ?
        { reason: 'Already managed by another connection or tool; use its existing controls' } : {}) };
  }
  async list(actor: InteractiveActor, connection: string, subscription: string, rg?: string): Promise<AzureInteractiveVmV1[]> {
    return (await this.connections.listResources(actor, connection, subscription, rg)).map(v => this.view(actor, connection, v));
  }
  async details(actor: InteractiveActor, connection: string, resourceId: string): Promise<AzureInteractiveVmV1> {
    return this.view(actor, connection, (await this.connections.vmRequest(actor, connection, resourceId)).body);
  }
  private async verified(actor: InteractiveActor, connection: string, resourceId: string): Promise<AzureInteractiveVmV1> {
    const r = await this.connections.vmRequest(actor, connection, resourceId);
    const view = this.view(actor, connection, r.body);
    if (view.id.toLowerCase() !== resourceId.toLowerCase()) throw new ForbiddenException('Azure returned a different VM');
    if (!view.manageable) throw new ForbiddenException(view.reason);
    return view;
  }
  async enroll(ctx: OrgContext, actor: InteractiveActor, connection: string, resourceId: string): Promise<void> {
    const assertCurrent = this.connections.operationGuard(actor, connection, resourceId);
    await this.verified(actor, connection, resourceId);
    // Enrollment is session-scoped permission to show the controls. It does not tag Azure or start a worker.
    await this.audit.append(ctx, { actorUserId: ctx.userId, action: 'azure-interactive-enroll', vmAzureId: resourceId,
      detail: 'Manual control enabled for this user session; no Azure tags or background automation changed' });
    assertCurrent();
    this.connections.enroll(actor, connection, resourceId);
  }
  async power(ctx: OrgContext, actor: InteractiveActor, connection: string, resourceId: string, action: 'start' | 'stop'): Promise<AzureInteractivePowerResultV1> {
    if (action !== 'start' && action !== 'stop') throw new BadRequestException('Unsupported power action');
    const key = resourceId.toLowerCase();
    if (this.running.has(key)) throw new ConflictException('A power request for this VM is in progress; refresh before retrying');
    this.running.add(key);
    try {
      const assertCurrent = this.connections.operationGuard(actor, connection, resourceId);
      const vm = await this.verified(actor, connection, resourceId);
      if (!vm.enrolled) throw new ForbiddenException('Enable manual control for this VM first');
      // Persist intent BEFORE the external effect. If Mongo is unavailable no power operation is issued.
      await this.audit.append(ctx, { actorUserId: ctx.userId, action: 'azure-interactive-power-requested', vmAzureId: resourceId, detail: action });
      assertCurrent();
      if (!this.connections.enrolled(actor, connection, resourceId)) throw new ForbiddenException('Enable manual control for this VM first');
      const response = await this.connections.vmRequest(actor, connection, resourceId, action === 'start' ? 'start' : 'deallocate');
      let auditRecorded = true;
      try { await this.audit.append(ctx, { actorUserId: ctx.userId, action: 'azure-interactive-power-accepted', vmAzureId: resourceId,
        detail: `${action}: ${response.status === 202 ? 'submitted' : 'completed'}` }); } catch { auditRecorded = false; }
      return { action, status: response.status === 202 ? 'submitted' : 'completed', auditRecorded };
    } finally { this.running.delete(key); }
  }
}
