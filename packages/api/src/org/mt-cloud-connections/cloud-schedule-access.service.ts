import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { knownAwsOwnershipNonce } from './cloud-ownership-scope';
import { randomBytes } from 'node:crypto';
import type { AwsSchedulePrepareV1, AwsScheduleVerifyV1 } from '../../../../contracts/src/cloud-connections';
import { AwsScheduleSdk } from '../../providers/aws/aws-schedule-sdk';
import { awsVmTarget } from '../../providers/cloud-vm-details';
import { OrgService, type OrgContext } from '../org.service';
import { ConnectionArtifactsService } from '../mt-onboarding/connection-artifacts.service';
import { MongoAuditRepo } from '../repos/audit.repo';
import { CloudConnectionsRepo, type CloudConnectionDoc } from './cloud-connections.repo';
import { awsRoleArn } from '../../azure/ownership-names';

@Injectable()
export class CloudScheduleAccessService {
  private readonly logger = new Logger(CloudScheduleAccessService.name);
  private readonly busy = new Set<string>();
  constructor(private readonly repo: CloudConnectionsRepo, private readonly sdk: AwsScheduleSdk,
    private readonly artifacts: ConnectionArtifactsService, private readonly orgs: OrgService, private readonly audit: MongoAuditRepo) {}
  private async admin(ctx: OrgContext): Promise<void> {
    const current = await this.orgs.resolveContext(ctx.userId, ctx.orgId);
    if (current.orgId !== ctx.orgId || current.role !== 'org-admin') throw new ForbiddenException('A current workspace admin must manage AWS schedule access');
  }
  private async doc(ctx: OrgContext, id: string, generation?: number, requirePower = true): Promise<CloudConnectionDoc> {
    await this.admin(ctx);
    if (!/^cc[a-f0-9]{24}$/.test(id)) throw new NotFoundException('Connection not found');
    const doc = await this.repo.get(ctx, id);
    if (!doc || doc.orgId !== ctx.orgId) throw new NotFoundException('Connection not found');
    if (doc.provider !== 'aws' || doc.status !== 'connected' || (requirePower && doc.aws?.control?.status !== 'verified')) throw new ConflictException('Verify AWS inventory and separate power access first');
    if (generation !== undefined && (!Number.isSafeInteger(generation) || generation < 1 || generation !== doc.generation)) throw new ConflictException('Connection generation changed; reload before managing schedule');
    return doc;
  }
  private async event(ctx: OrgContext, doc: CloudConnectionDoc, action: string): Promise<void> {
    try { await this.audit.append(ctx, { actorUserId: ctx.userId, action, detail: `${doc._id} generation ${doc.generation}`,
      providerEventId: `${doc._id}:${action}:${doc.generation}` }); }
    catch { this.logger.warn('AWS schedule audit projection unavailable; durable schedule binding retained'); }
  }
  async prepare(ctx: OrgContext, id: string, input: AwsSchedulePrepareV1) {
    const doc = await this.doc(ctx, id, input.expectedGeneration);
    if (doc.aws?.schedule?.status === 'verified') throw new ConflictException('Revoke the existing schedule binding before replacing it');
    // Repeating preparation never rotates a nonce or trust secret silently.
    let saved = doc;
    if (doc.aws?.schedule?.status !== 'prepared') {
      const nonce = knownAwsOwnershipNonce(doc);
      if (!nonce) throw new ConflictException('A verified power ownership scope is required');
      const schedule = { status: 'prepared' as const, nonce,
        roleArn: awsRoleArn('schedule', nonce, doc.scopeId, doc._id), externalId: randomBytes(32).toString('hex'),
        preparedAt: new Date(), preparedBy: ctx.userId, verifiedAt: null, dispatchFence: 0 };
      await this.admin(ctx);
      const result = await this.repo.prepareAwsSchedule(ctx, doc, schedule);
      if (!result) throw new ConflictException('Connection changed while preparing AWS schedule');
      saved = result; await this.event(ctx, saved, 'cloud.schedule.prepared');
    }
    return { connectionId: saved._id, generation: saved.generation, artifact: await this.artifacts.artifact(saved, 'schedule') };
  }
  async artifact(ctx: OrgContext, id: string) {
    return this.artifacts.artifact(await this.doc(ctx, id), 'schedule');
  }
  async verify(ctx: OrgContext, id: string, input: AwsScheduleVerifyV1) {
    const key = `${ctx.orgId}:${id}`;
    if (this.busy.has(key) || this.busy.size >= 50 || [...this.busy].filter(k => k.startsWith(`${ctx.orgId}:`)).length >= 5) throw new ConflictException('An AWS schedule verification is already running');
    this.busy.add(key);
    try { return await this.verifyBinding(ctx, id, input); } finally { this.busy.delete(key); }
  }
  private async verifyBinding(ctx: OrgContext, id: string, input: AwsScheduleVerifyV1) {
    if (input.setupApplied !== true) throw new BadRequestException('Confirm the separate AWS schedule setup was applied');
    const doc = await this.doc(ctx, id, input.expectedGeneration);
    if (doc.aws?.schedule?.status !== 'prepared') throw new ConflictException('Prepare an AWS schedule binding before verification');
    awsVmTarget(doc, input.resourceId);
    try { await this.sdk.verifySchedule(doc, input.resourceId); }
    catch { throw new ServiceUnavailableException({ code: 'schedule-verification-failed', message: 'AWS schedule setup or VM safety evidence could not be verified. No tags or power action were sent.' }); }
    await this.admin(ctx);
    const saved = await this.repo.verifyAwsSchedule(ctx, doc);
    if (!saved) throw new ConflictException('Connection changed during AWS schedule verification');
    await this.event(ctx, saved, 'cloud.schedule.verified');
    return { connectionId: id, generation: saved.generation, verified: true };
  }
  async revoke(ctx: OrgContext, id: string, input: AwsSchedulePrepareV1) {
    const doc = await this.doc(ctx, id, input.expectedGeneration, false);
    if (!doc.aws?.schedule || doc.aws.schedule.status === 'revoked') return { revoked: true, generation: doc.generation };
    const saved = await this.repo.revokeAwsSchedule(ctx, doc);
    if (!saved) throw new ConflictException('Connection changed during AWS schedule revocation');
    await this.event(ctx, saved, 'cloud.schedule.revoked');
    return { revoked: true, generation: saved.generation };
  }
}
