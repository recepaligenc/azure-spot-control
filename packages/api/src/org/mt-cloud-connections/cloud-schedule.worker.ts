import { ConflictException, ForbiddenException, Injectable, Logger, NotFoundException, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { InFlight } from '../../common/in-flight';
import { AwsControlSdk } from '../../providers/aws/aws-control-sdk';
import { AwsScheduleSdk } from '../../providers/aws/aws-schedule-sdk';
import { awsScheduledDesired } from '../../providers/aws/aws-schedule-intent';
import { parseHolidays } from '../../reconcile-shared/now';
import { OrgService, type OrgContext } from '../org.service';
import { CloudConnectionsRepo } from './cloud-connections.repo';
import { CloudPowerRepo, type PowerHead } from './cloud-power.repo';
import { CloudPowerService } from './cloud-power.service';
import { CloudScheduleService } from './cloud-schedule.service';
import { CloudScheduleAuthorityService } from './cloud-schedule-authority.service';

/** One bounded org/page per turn; durable per-VM request/version fences arbitrate every API replica. */
@Injectable()
export class CloudScheduleWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(CloudScheduleWorker.name);
  private timer?: ReturnType<typeof setInterval>;
  private running = false;
  private stopping = false;
  private readonly inFlight = new InFlight();
  private afterOrg?: string;
  constructor(private readonly orgs: OrgService, private readonly ops: CloudPowerRepo, private readonly connections: CloudConnectionsRepo,
    private readonly power: CloudPowerService, private readonly schedules: CloudScheduleService,
    private readonly sdk: AwsScheduleSdk, private readonly control: AwsControlSdk, private readonly authority: CloudScheduleAuthorityService) {}
  private enabled() { return this.sdk.enabled() && this.control.enabled() && this.sdk.configured(); }
  onModuleInit() {
    if (process.env.NODE_ENV === 'test' || !this.enabled()) return;
    this.timer = setInterval(() => { void this.tick(); }, 5000); this.timer.unref(); void this.tick();
  }
  async onModuleDestroy() { this.stopping = true; if (this.timer) clearInterval(this.timer); await this.inFlight.stopAndDrain(); }
  async tick(): Promise<void> {
    if (this.running || this.stopping || !this.enabled()) return;
    const end = this.inFlight.begin(); if (!end) return;
    this.running = true; const deadline = Date.now() + 30000;
    const current = () => !this.stopping && this.enabled() && Date.now() < deadline;
    try {
      let ids = await this.orgs.listOrgIdsPage(this.afterOrg, 1, 1500);
      if (!ids.length && this.afterOrg) ids = await this.orgs.listOrgIdsPage(undefined, 1, 1500);
      if (!ids.length) { this.afterOrg = undefined; return; }
      const orgId = ids[0]; this.afterOrg = orgId;
      // Registry-derived scope is for DB housekeeping/READ-only completion, never a forged operator identity.
      const system: OrgContext = { orgId, userId: 'system:aws-schedule', role: 'system:aws-schedule', subtreeIds: [orgId] };
      const cursor = await this.ops.schedulerCursor(system);
      let pending = await this.ops.recoveryPage(system, cursor.requestAfter, 1);
      if (!pending.length && cursor.requestAfter) pending = await this.ops.recoveryPage(system, undefined, 1);
      if (pending[0] && current()) {
        const record = pending[0]; await this.ops.advanceScheduler(system, 'requestAfter', record._id);
        try {
          if (record.status === 'dispatching') await this.ops.abandonDispatch(system, record);
          else if (record.action === 'schedule' || record.action === 'override') await this.schedules.observe(system, record.connectionId, record.requestId);
          else await this.power.observe(system, record.connectionId, record.requestId);
        } catch { this.logger.warn('AWS command observation unavailable; cursor advanced and its durable lock retained'); }
      }
      if (!current()) return;
      let heads = await this.ops.automationPage(system, cursor.headAfter, 1);
      if (!heads.length && cursor.headAfter) heads = await this.ops.automationPage(system, undefined, 1);
      if (heads[0]) { await this.ops.advanceScheduler(system, 'headAfter', heads[0]._id); await this.converge(system, heads[0], current); }
    } catch (error) {
      // Raw SDK errors can carry account/session details. Keep both logs and repeated work bounded.
      if (!(error instanceof ConflictException)) this.logger.warn('AWS schedule pass could not complete; durable journal and authority retained');
    } finally { this.running = false; end(); }
  }
  private async converge(system: OrgContext, head: PowerHead, current: () => boolean): Promise<void> {
    const approval = head.automation; if (!approval || approval.state !== 'approved' || !current()) return;
    let ctx: OrgContext;
    try { ctx = await this.authority.actor(system, approval.actorUserId); }
    catch (error) {
      if (error instanceof ForbiddenException || error instanceof NotFoundException) { await this.ops.pauseAutomation(system, head, 'approver-authority-lost'); return; } throw error;
    }
    const doc = await this.connections.get(ctx, approval.connectionId);
    if (!doc || doc.orgId !== ctx.orgId || doc.status !== 'connected' || doc.generation !== approval.generation || doc.aws?.control?.status !== 'verified'
        || doc.aws?.schedule?.status !== 'verified' || doc.aws.control.nonce !== approval.nonce || doc.aws.schedule.nonce !== approval.nonce) {
      await this.ops.pauseAutomation(ctx, head, 'connection-authority-changed'); return;
    }
    if ((await this.ops.pending(ctx, doc._id, approval.resourceId)).pending || !current()) return;
    const tz = await this.authority.fallbackTz(ctx), observed = await this.sdk.observe(doc, approval.resourceId, tz);
    if (!current()) return;
    if (observed.intent.status !== 'ready' || observed.intent.revision !== approval.revision) { await this.ops.pauseAutomation(ctx, head, 'intent-changed-or-unreadable'); return; }
    const desired = awsScheduledDesired(observed.intent, Date.now(), parseHolidays());
    if (!desired || !['running', 'stopped'].includes(observed.state) || desired.desired === observed.state) return;
    if (desired.desired === 'running' && !approval.acknowledgeComputeCharges) { await this.ops.pauseAutomation(ctx, head, 'compute-consent-missing'); return; }
    const action = desired.desired === 'running' ? 'start' as const : 'stop' as const;
    const requestId = createHash('sha256').update(JSON.stringify([approval.id, head.version, approval.resourceId, action])).digest('hex').slice(0, 32);
    const result = await this.power.executeScheduled(ctx, doc._id, { requestId, resourceId: approval.resourceId, action, expectedGeneration: doc.generation,
      expectedPowerVersion: head.version, acknowledgeComputeCharges: approval.acknowledgeComputeCharges }, approval, current);
    if (['outcome-unknown'].includes(result.status) || ['provider-rejected', 'intent-provider-rejected'].includes(result.code ?? '')) {
      const latest = await this.ops.head(ctx, approval.resourceId);
      if (latest?.automation?.id === approval.id) await this.ops.pauseAutomation(ctx, latest, 'provider-review-required');
    }
  }
}
