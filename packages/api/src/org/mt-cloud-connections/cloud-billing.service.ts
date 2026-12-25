import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import type { AwsBillingPrepareV1, AwsBillingVerifyV1 } from '../../../../contracts/src/cloud-connections';
import { AwsCostSdk } from '../../providers/aws/aws-cost-sdk';
import { OrgService, type OrgContext } from '../org.service';
import { ConnectionArtifactsService } from '../mt-onboarding/connection-artifacts.service';
import { MongoAuditRepo } from '../repos/audit.repo';
import { CloudConnectionsRepo, type CloudConnectionDoc } from './cloud-connections.repo';
import { knownAwsOwnershipNonce } from './cloud-ownership-scope';
import { awsRoleArn, ownershipCodeFrom } from '../../azure/ownership-names';
@Injectable()
export class CloudBillingService {
  private readonly busy = new Set<string>();
  private readonly logger = new Logger(CloudBillingService.name);
  constructor(private readonly repo: CloudConnectionsRepo, private readonly sdk: AwsCostSdk,
    private readonly artifacts: ConnectionArtifactsService, private readonly orgs: OrgService, private readonly audit: MongoAuditRepo) {}
  private async admin(ctx: OrgContext) {
    const current = await this.orgs.resolveContext(ctx.userId, ctx.orgId);
    if (current.orgId !== ctx.orgId || current.role !== 'org-admin') throw new ForbiddenException('A current workspace admin must manage billing access');
  }
  private async doc(ctx: OrgContext, id: string, generation?: number): Promise<CloudConnectionDoc> {
    await this.admin(ctx);
    if (!/^cc[a-f0-9]{24}$/.test(id)) throw new NotFoundException('Connection not found');
    const doc = await this.repo.get(ctx, id);
    if (!doc || doc.orgId !== ctx.orgId) throw new NotFoundException('Connection not found');
    if (doc.provider !== 'aws' || doc.status !== 'connected') throw new ConflictException('Verify an AWS inventory connection first');
    if (generation !== undefined && (!Number.isSafeInteger(generation) || generation < 1 || generation !== doc.generation)) throw new ConflictException('Connection generation changed');
    knownAwsOwnershipNonce(doc); return doc;
  }
  private async event(ctx: OrgContext, doc: CloudConnectionDoc, action: string) {
    try { await this.audit.append(ctx, { actorUserId: ctx.userId, action, detail: `${doc._id} generation ${doc.generation}`, providerEventId: `${doc._id}:${action}:${doc.generation}` }); }
    catch { this.logger.warn('Billing audit projection unavailable; durable binding retained'); }
  }
  async prepare(ctx: OrgContext, id: string, input: AwsBillingPrepareV1) {
    if (!Number.isSafeInteger(input.expectedGeneration) || input.expectedGeneration < 1) throw new BadRequestException('A current connection generation is required');
    const doc = await this.doc(ctx, id, input.expectedGeneration);
    if (doc.aws?.billing?.status === 'trust-verified') throw new ConflictException('Revoke existing billing access before replacing its trust');
    let saved = doc;
    if (doc.aws?.billing?.status !== 'prepared') {
      // A connection without a stored code was made before the second generation existed, so it is generation 1.
      const ownershipNonce = knownAwsOwnershipNonce(doc) ?? ownershipCodeFrom(randomBytes(12).toString('hex'), 1);
      const binding = { status: 'prepared' as const, roleArn: awsRoleArn('billing', ownershipNonce, doc.scopeId, doc._id),
        externalId: randomBytes(32).toString('hex'), ownershipNonce, preparedAt: new Date(), preparedBy: ctx.userId, trustVerifiedAt: null };
      const result = await this.repo.prepareAwsBilling(ctx, doc, binding);
      if (!result) throw new ConflictException('Connection changed during billing preparation');
      saved = result; await this.event(ctx, saved, 'cloud.billing.prepared');
    }
    return { connectionId: id, generation: saved.generation, artifact: await this.artifacts.artifact(saved, 'billing') };
  }
  async artifact(ctx: OrgContext, id: string) { return this.artifacts.artifact(await this.doc(ctx, id), 'billing'); }
  async verify(ctx: OrgContext, id: string, input: AwsBillingVerifyV1) {
    if (input.setupApplied !== true || !Number.isSafeInteger(input.expectedGeneration) || input.expectedGeneration < 1) throw new BadRequestException('Confirm the separate billing stack was applied at the current generation');
    const key = `${ctx.orgId}:${id}`;
    if (this.busy.has(key) || this.busy.size >= 50 || [...this.busy].filter(k => k.startsWith(`${ctx.orgId}:`)).length >= 5) throw new ConflictException('A billing trust check is already running');
    this.busy.add(key);
    try {
      const doc = await this.doc(ctx, id, input.expectedGeneration);
      if (doc.aws?.billing?.status !== 'prepared') throw new ConflictException('Prepare a separate billing binding first');
      try { await this.sdk.verifyTrust(doc); }
      catch { throw new ServiceUnavailableException({ code: 'billing-trust-verification-failed', message: 'AWS billing trust could not be verified. No billed Cost Explorer query was sent.' }); }
      await this.admin(ctx);
      const saved = await this.repo.verifyAwsBilling(ctx, doc);
      if (!saved) throw new ConflictException('Connection changed during billing trust verification');
      await this.event(ctx, saved, 'cloud.billing.trust-verified');
      return { connectionId: id, generation: saved.generation, trustVerified: true, costPermissionChecked: false, billedQueries: 0 };
    } finally { this.busy.delete(key); }
  }
  async revoke(ctx: OrgContext, id: string, input: AwsBillingPrepareV1) {
    if (!Number.isSafeInteger(input.expectedGeneration) || input.expectedGeneration < 1) throw new BadRequestException('A current connection generation is required');
    const doc = await this.doc(ctx, id, input.expectedGeneration);
    if (!doc.aws?.billing || doc.aws.billing.status === 'revoked') return { revoked: true, generation: doc.generation };
    const saved = await this.repo.revokeAwsBilling(ctx, doc);
    if (!saved) throw new ConflictException('Connection changed during billing revocation');
    await this.event(ctx, saved, 'cloud.billing.revoked'); return { revoked: true, generation: saved.generation };
  }
}
