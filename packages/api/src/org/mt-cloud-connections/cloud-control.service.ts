import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { knownAwsOwnershipNonce } from './cloud-ownership-scope';
import { randomBytes } from 'node:crypto';
import type { AwsControlPrepareV1, AwsControlVerifyV1 } from '../../../../contracts/src/cloud-connections';
import { AwsControlSdk } from '../../providers/aws/aws-control-sdk';
import { awsVmTarget } from '../../providers/cloud-vm-details';
import { OrgService, type OrgContext } from '../org.service';
import { ConnectionArtifactsService } from '../mt-onboarding/connection-artifacts.service';
import { MongoAuditRepo } from '../repos/audit.repo';
import { CloudConnectionsRepo, type CloudConnectionDoc } from './cloud-connections.repo';
import { awsRoleArn, ownershipCodeFrom } from '../../azure/ownership-names';

@Injectable()
export class CloudControlService {
  private readonly logger = new Logger(CloudControlService.name);
  private readonly busy = new Set<string>();
  constructor(private readonly repo: CloudConnectionsRepo, private readonly sdk: AwsControlSdk,
    private readonly artifacts: ConnectionArtifactsService, private readonly orgs: OrgService, private readonly audit: MongoAuditRepo) {}
  private async admin(ctx: OrgContext): Promise<void> {
    const current = await this.orgs.resolveContext(ctx.userId, ctx.orgId);
    if (current.orgId !== ctx.orgId || current.role !== 'org-admin') throw new ForbiddenException('A current workspace admin must manage AWS control access');
  }
  private async doc(ctx: OrgContext, id: string, generation?: number): Promise<CloudConnectionDoc> {
    await this.admin(ctx);
    if (!/^cc[a-f0-9]{24}$/.test(id)) throw new NotFoundException('Connection not found');
    const doc = await this.repo.get(ctx, id);
    if (!doc || doc.orgId !== ctx.orgId) throw new NotFoundException('Connection not found');
    if (doc.provider !== 'aws' || doc.status !== 'connected') throw new ConflictException('Verify an AWS inventory connection first');
    if (generation !== undefined && (!Number.isSafeInteger(generation) || generation < 1 || generation !== doc.generation)) throw new ConflictException('Connection generation changed; reload before managing control');
    return doc;
  }
  private async event(ctx: OrgContext, doc: CloudConnectionDoc, action: string): Promise<void> {
    try { await this.audit.append(ctx, { actorUserId: ctx.userId, action, detail: `${doc._id} generation ${doc.generation}`,
      providerEventId: `${doc._id}:${action}:${doc.generation}` }); }
    catch { this.logger.warn('AWS control audit projection unavailable; durable control binding retained'); }
  }
  async prepare(ctx: OrgContext, id: string, input: AwsControlPrepareV1) {
    const doc = await this.doc(ctx, id, input.expectedGeneration);
    if (doc.aws?.control?.status === 'verified') throw new ConflictException('Revoke the existing control binding before replacing it');
    // Repeating preparation never rotates a nonce or trust secret silently.
    let saved = doc;
    if (doc.aws?.control?.status !== 'prepared') {
      // A connection without a stored code was made before the second generation existed, so it is generation 1.
      const nonce = knownAwsOwnershipNonce(doc) ?? ownershipCodeFrom(randomBytes(12).toString('hex'), 1);
      const control = { status: 'prepared' as const, nonce,
        roleArn: awsRoleArn('control', nonce, doc.scopeId, doc._id), externalId: randomBytes(32).toString('hex'),
        preparedAt: new Date(), preparedBy: ctx.userId, verifiedAt: null, dispatchFence: 0 };
      const result = await this.repo.prepareAwsControl(ctx, doc, control);
      if (!result) throw new ConflictException('Connection changed while preparing AWS control');
      saved = result; await this.event(ctx, saved, 'cloud.control.prepared');
    }
    return { connectionId: saved._id, generation: saved.generation, artifact: await this.artifacts.artifact(saved, 'power') };
  }
  async artifact(ctx: OrgContext, id: string) {
    return this.artifacts.artifact(await this.doc(ctx, id), 'power');
  }
  async verify(ctx: OrgContext, id: string, input: AwsControlVerifyV1) {
    const key = `${ctx.orgId}:${id}`;
    if (this.busy.has(key) || this.busy.size >= 50 || [...this.busy].filter(k => k.startsWith(`${ctx.orgId}:`)).length >= 5) throw new ConflictException('An AWS control verification is already running');
    this.busy.add(key);
    try { return await this.verifyBinding(ctx, id, input); } finally { this.busy.delete(key); }
  }
  private async verifyBinding(ctx: OrgContext, id: string, input: AwsControlVerifyV1) {
    if (input.setupApplied !== true) throw new BadRequestException('Confirm the separate AWS control setup was applied');
    const doc = await this.doc(ctx, id, input.expectedGeneration);
    if (doc.aws?.control?.status !== 'prepared') throw new ConflictException('Prepare an AWS control binding before verification');
    awsVmTarget(doc, input.resourceId);
    try { await this.sdk.verifyControl(doc, input.resourceId); }
    catch { throw new ServiceUnavailableException({ code: 'control-verification-failed', message: 'AWS control setup or VM safety evidence could not be verified. No power action was sent.' }); }
    await this.admin(ctx);
    const saved = await this.repo.verifyAwsControl(ctx, doc);
    if (!saved) throw new ConflictException('Connection changed during AWS control verification');
    await this.event(ctx, saved, 'cloud.control.verified');
    return { connectionId: id, generation: saved.generation, verified: true };
  }
  async revoke(ctx: OrgContext, id: string, input: AwsControlPrepareV1) {
    const doc = await this.doc(ctx, id, input.expectedGeneration);
    if (!doc.aws?.control || doc.aws.control.status === 'revoked') return { revoked: true, generation: doc.generation };
    const saved = await this.repo.revokeAwsControl(ctx, doc);
    if (!saved) throw new ConflictException('Connection changed during AWS control revocation');
    await this.event(ctx, saved, 'cloud.control.revoked');
    return { revoked: true, generation: saved.generation };
  }
}
