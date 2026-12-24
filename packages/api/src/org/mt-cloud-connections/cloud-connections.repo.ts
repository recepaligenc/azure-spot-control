import { Injectable } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { OrgStore } from '../org-store';
import type { OrgContext } from '../org.service';
import type { ConnectedCloud } from '../../../../contracts/src/cloud-connections';
export interface CloudConnectionDoc {
  _id: string; orgId: string; name: string; provider: ConnectedCloud; scopeId: string; regions: string[];
  generation: number; status: 'pending' | 'connected' | 'error' | 'disconnected';
  createdAt: Date; verifiedAt: Date | null; firstInventoryAt: Date | null; errorCode: string | null;
  powerResolutionFence?: number;
  costQueryFence?: number;
  costQuerySequence?: number;
  aws?: { roleArn: string; externalId: string; vendorPrincipal: string; ownershipNonce?: string; billing?: AwsBillingBinding; control?: AwsControlBinding; schedule?: AwsScheduleBinding };
  gcp?: { projectId: string; projectNumber: string; serviceAccount: string; poolId: string; providerId: string; audience: string; issuer: string; subject: string;
    signingKey?: GcpSigningBinding };
}
export interface AwsBillingBinding {
  status: 'prepared' | 'trust-verified' | 'revoked'; roleArn: string; externalId: string; ownershipNonce: string;
  preparedAt: Date; preparedBy: string; trustVerifiedAt: Date | null;
}
export interface AwsControlBinding {
  status: 'prepared' | 'verified' | 'revoked';
  nonce: string; roleArn: string; externalId: string;
  preparedAt: Date; preparedBy: string; verifiedAt: Date | null;
  dispatchFence?: number;
}
export interface AwsScheduleBinding {
  status: 'prepared' | 'verified' | 'revoked'; nonce: string; roleArn: string; externalId: string;
  preparedAt: Date; preparedBy: string; verifiedAt: Date | null;
  dispatchFence?: number;
}
export interface GcpSigningBinding { kid: string; jwkThumbprint: string; verifiedAt: Date | null; source: 'legacy' | 'created' | 'sts-verified'; }
@Injectable()
export class CloudConnectionsRepo {
  constructor(private readonly store: OrgStore) {}
  private col(ctx: OrgContext) { return this.store.for(ctx.orgId).collection<CloudConnectionDoc>('cloud_connections'); }
  newId(): string { return `cc${randomBytes(12).toString('hex')}`; }
  async insert(ctx: OrgContext, doc: CloudConnectionDoc): Promise<void> {
    if (doc.orgId !== ctx.orgId) throw new Error('Connection organization mismatch');
    await this.col(ctx).insertOne(doc);
  }
  async list(ctx: OrgContext): Promise<CloudConnectionDoc[]> { return this.col(ctx).find({ orgId: ctx.orgId }).sort({ createdAt: -1 }).limit(200).toArray(); }
  async get(ctx: OrgContext, id: string): Promise<CloudConnectionDoc | null> { return this.col(ctx).findOne({ _id: id, orgId: ctx.orgId }); }
  async active(ctx: OrgContext, id: string, generation: number): Promise<boolean> {
    return !!await this.col(ctx).findOne({ _id: id, orgId: ctx.orgId, generation, status: { $ne: 'disconnected' } }, { projection: { _id: 1 } });
  }
  async prepareAwsControl(ctx: OrgContext, snapshot: CloudConnectionDoc, control: AwsControlBinding): Promise<CloudConnectionDoc | null> {
    return this.col(ctx).findOneAndUpdate({ _id: snapshot._id, orgId: ctx.orgId, provider: 'aws', status: 'connected', generation: snapshot.generation,
      'aws.control.status': { $nin: ['prepared', 'verified'] } },
      { $set: { 'aws.control': control, 'aws.ownershipNonce': control.nonce }, $inc: { generation: 1 } }, { returnDocument: 'after' });
  }
  async verifyAwsControl(ctx: OrgContext, snapshot: CloudConnectionDoc): Promise<CloudConnectionDoc | null> {
    return this.col(ctx).findOneAndUpdate({ _id: snapshot._id, orgId: ctx.orgId, provider: 'aws', status: 'connected', generation: snapshot.generation,
      'aws.control.status': 'prepared', 'aws.control.nonce': snapshot.aws?.control?.nonce },
      { $set: { 'aws.control.status': 'verified', 'aws.control.verifiedAt': new Date() }, $inc: { generation: 1 } }, { returnDocument: 'after' });
  }
  async revokeAwsControl(ctx: OrgContext, snapshot: CloudConnectionDoc): Promise<CloudConnectionDoc | null> {
    return this.col(ctx).findOneAndUpdate({ _id: snapshot._id, orgId: ctx.orgId, provider: 'aws', status: { $ne: 'disconnected' }, generation: snapshot.generation,
      'aws.control.nonce': snapshot.aws?.control?.nonce },
      { $set: { 'aws.control.status': 'revoked', 'aws.control.verifiedAt': null }, $inc: { generation: 1 } }, { returnDocument: 'after' });
  }
  async prepareAwsSchedule(ctx: OrgContext, snapshot: CloudConnectionDoc, binding: AwsScheduleBinding): Promise<CloudConnectionDoc | null> {
    return this.col(ctx).findOneAndUpdate({ _id: snapshot._id, orgId: ctx.orgId, provider: 'aws', status: 'connected', generation: snapshot.generation,
      'aws.control.status': 'verified', 'aws.control.nonce': binding.nonce, 'aws.schedule.status': { $nin: ['prepared', 'verified'] } },
      { $set: { 'aws.schedule': binding, 'aws.ownershipNonce': binding.nonce }, $inc: { generation: 1 } }, { returnDocument: 'after' });
  }
  async verifyAwsSchedule(ctx: OrgContext, snapshot: CloudConnectionDoc): Promise<CloudConnectionDoc | null> {
    return this.col(ctx).findOneAndUpdate({ _id: snapshot._id, orgId: ctx.orgId, provider: 'aws', status: 'connected', generation: snapshot.generation,
      'aws.control.status': 'verified', 'aws.control.nonce': snapshot.aws?.schedule?.nonce,
      'aws.ownershipNonce': snapshot.aws?.schedule?.nonce, 'aws.schedule.status': 'prepared', 'aws.schedule.externalId': snapshot.aws?.schedule?.externalId },
      { $set: { 'aws.schedule.status': 'verified', 'aws.schedule.verifiedAt': new Date() }, $inc: { generation: 1 } }, { returnDocument: 'after' });
  }
  async revokeAwsSchedule(ctx: OrgContext, snapshot: CloudConnectionDoc): Promise<CloudConnectionDoc | null> {
    return this.col(ctx).findOneAndUpdate({ _id: snapshot._id, orgId: ctx.orgId, provider: 'aws', generation: snapshot.generation,
      'aws.schedule.externalId': snapshot.aws?.schedule?.externalId },
      { $set: { 'aws.schedule.status': 'revoked', 'aws.schedule.verifiedAt': null }, $inc: { generation: 1 } }, { returnDocument: 'after' });
  }
  async prepareAwsBilling(ctx: OrgContext, snapshot: CloudConnectionDoc, billing: AwsBillingBinding): Promise<CloudConnectionDoc | null> {
    return this.col(ctx).findOneAndUpdate({ _id: snapshot._id, orgId: ctx.orgId, provider: 'aws', status: 'connected', generation: snapshot.generation,
      'aws.billing.status': { $nin: ['prepared', 'trust-verified'] } },
      { $set: { 'aws.billing': billing, 'aws.ownershipNonce': billing.ownershipNonce }, $inc: { generation: 1 } }, { returnDocument: 'after' });
  }
  async verifyAwsBilling(ctx: OrgContext, snapshot: CloudConnectionDoc): Promise<CloudConnectionDoc | null> {
    return this.col(ctx).findOneAndUpdate({ _id: snapshot._id, orgId: ctx.orgId, provider: 'aws', status: 'connected', generation: snapshot.generation,
      'aws.billing.status': 'prepared', 'aws.billing.externalId': snapshot.aws?.billing?.externalId, 'aws.billing.ownershipNonce': snapshot.aws?.billing?.ownershipNonce,
      'aws.ownershipNonce': snapshot.aws?.billing?.ownershipNonce },
      { $set: { 'aws.billing.status': 'trust-verified', 'aws.billing.trustVerifiedAt': new Date() }, $inc: { generation: 1 } }, { returnDocument: 'after' });
  }
  async revokeAwsBilling(ctx: OrgContext, snapshot: CloudConnectionDoc): Promise<CloudConnectionDoc | null> {
    return this.col(ctx).findOneAndUpdate({ _id: snapshot._id, orgId: ctx.orgId, provider: 'aws', generation: snapshot.generation,
      'aws.billing.externalId': snapshot.aws?.billing?.externalId },
      { $set: { 'aws.billing.status': 'revoked', 'aws.billing.trustVerifiedAt': null }, $inc: { generation: 1 } }, { returnDocument: 'after' });
  }
  async bindLegacySigningKey(ctx: OrgContext, doc: CloudConnectionDoc, binding: GcpSigningBinding): Promise<CloudConnectionDoc | null> {
    return this.col(ctx).findOneAndUpdate({ _id: doc._id, orgId: ctx.orgId, provider: 'gcp', generation: doc.generation,
      status: { $ne: 'disconnected' }, 'gcp.issuer': doc.gcp!.issuer, 'gcp.signingKey': null } as never,
    { $set: { 'gcp.signingKey': binding }, $inc: { generation: 1 } }, { returnDocument: 'after' });
  }
  async promoteSigningKey(ctx: OrgContext, doc: CloudConnectionDoc, binding: GcpSigningBinding): Promise<CloudConnectionDoc | null> {
    const old = doc.gcp?.signingKey;
    return this.col(ctx).findOneAndUpdate({ _id: doc._id, orgId: ctx.orgId, provider: 'gcp', generation: doc.generation,
      status: { $ne: 'disconnected' }, 'gcp.issuer': doc.gcp!.issuer,
      ...(old ? { 'gcp.signingKey.kid': old.kid, 'gcp.signingKey.jwkThumbprint': old.jwkThumbprint } : { 'gcp.signingKey': null }) } as never,
    [{ $set: { 'gcp.signingKey': binding, generation: { $add: ['$generation',
      old?.kid === binding.kid && old.jwkThumbprint === binding.jwkThumbprint && old.verifiedAt ? 0 : 1] },
      status: 'connected', errorCode: null, verifiedAt: binding.verifiedAt,
      firstInventoryAt: { $ifNull: ['$firstInventoryAt', binding.verifiedAt] } } }], { returnDocument: 'after' });
  }
  async recordResult(ctx: OrgContext, doc: CloudConnectionDoc, ok: boolean, errorCode: string | null): Promise<boolean> {
    const now = new Date();
    const r = await this.col(ctx).updateOne({ _id: doc._id, orgId: ctx.orgId, generation: doc.generation, status: { $ne: 'disconnected' } }, [{
      $set: { status: ok ? 'connected' : 'error', errorCode,
        ...(ok ? { verifiedAt: now, firstInventoryAt: { $ifNull: ['$firstInventoryAt', now] },
          ...(doc.gcp?.signingKey ? { 'gcp.signingKey.verifiedAt': now, 'gcp.signingKey.source': 'sts-verified' } : {}) } : {}) },
    }]);
    return r.matchedCount === 1;
  }
  async disconnect(ctx: OrgContext, id: string): Promise<void> {
    await this.col(ctx).updateOne({ _id: id, orgId: ctx.orgId, status: { $ne: 'disconnected' } }, { $set: { status: 'disconnected', errorCode: null }, $inc: { generation: 1 } });
  }
}
