import { ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { deploymentScheduleTz, resolveScheduleTz } from '../../reconcile-shared/schedule-tz';
import type { AwsScheduleIntent } from '../../providers/aws/aws-schedule-intent';
import { OrgService, type OrgContext } from '../org.service';
import { MongoSettingsRepo } from '../mt-settings/mt-settings.module';
import type { CloudConnectionDoc } from './cloud-connections.repo';
import type { CloudAutomationApproval, CloudPowerRecord } from './cloud-power.repo';

@Injectable()
export class CloudScheduleAuthorityService {
  constructor(private readonly orgs: OrgService, private readonly settings: MongoSettingsRepo) {}
  async fallbackTz(ctx: OrgContext): Promise<string> {
    return resolveScheduleTz(undefined, (await this.settings.load(ctx)).scheduleTzDefault, deploymentScheduleTz());
  }
  async actor(ctx: OrgContext, userId = ctx.userId): Promise<OrgContext> {
    const current = await this.orgs.resolveContext(userId, ctx.orgId);
    if (current.orgId !== ctx.orgId || !['operator', 'org-admin'].includes(current.role)) throw new ForbiddenException('A current operator or workspace admin is required');
    return current;
  }
  async observed(ctx: OrgContext, doc: CloudConnectionDoc, record: CloudPowerRecord, intent: AwsScheduleIntent): Promise<CloudAutomationApproval | undefined> {
    if (intent.status !== 'ready' || !intent.schedule.enabled || !record.intent || record.intent.afterRevision !== intent.revision
        || doc.generation !== record.generation || doc.status !== 'connected' || doc.aws?.schedule?.status !== 'verified'
        || doc.aws?.control?.status !== 'verified' || doc.aws.schedule.nonce !== record.nonce || doc.aws.control.nonce !== record.nonce
        || (!record.acknowledgeComputeCharges && record.intent.patch.manualOverride !== 'stop')) return;
    try { await this.actor(ctx, record.actorUserId); }
    catch (error) { if (error instanceof ForbiddenException || error instanceof NotFoundException) return; throw error; }
    return { id: record.requestId, connectionId: record.connectionId, resourceId: record.resourceId, generation: record.generation,
      nonce: record.nonce, actorUserId: record.actorUserId, revision: intent.revision,
      acknowledgeComputeCharges: !!record.acknowledgeComputeCharges, state: 'approved', at: new Date().toISOString() };
  }
}
