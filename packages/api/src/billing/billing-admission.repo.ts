import { Injectable, OnModuleInit } from '@nestjs/common';
import type { ClientSession } from 'mongodb';
import { MongoService } from '../mongo/mongo.service';

export interface ManagedAdmission {
  id: string;
  orgId: string;
  kind: 'create' | 'clone' | 'adopt' | 'discovery';
  resourceId: string;
  at: Date;
}
export interface CancellationFence {
  subscriptionId: string;
  operationId: string;
  state: 'claimed' | 'indeterminate' | 'canceled';
  at: Date;
  eligibility?: { kind: 'unused-managed'; checkedAt: Date; history: 'verified-unused' };
}
export interface BillingAdmissionRoot {
  _id: string;
  v: 1;
  version: number;
  everManaged: boolean;
  history: 'unknown' | 'verified-unused';
  pending: ManagedAdmission[];
  cancel: CancellationFence | null;
  updatedAt: Date;
}

/** One shared write-conflict document arbitrates admissions and cancellation across API replicas.
 * No TTL: passage of time cannot prove whether a cloud write or cancellation committed. */
@Injectable()
export class BillingAdmissionRepo implements OnModuleInit {
  constructor(private readonly mongo: MongoService) {}
  roots() { return this.mongo.registryCollection<BillingAdmissionRoot>('billing_admission_roots'); }
  async onModuleInit(): Promise<void> {
    if (this.mongo.isConnected()) await this.activationAt();
  }
  async activationAt(): Promise<Date> {
    const meta = this.mongo.registryCollection<{ _id: string; at: Date }>('billing_admission_meta');
    try {
      await meta.updateOne({ _id: 'v1' }, { $setOnInsert: { at: new Date() } }, { upsert: true });
    } catch (e) { if ((e as { code?: number }).code !== 11000) throw e; }
    const record = await meta.findOne({ _id: 'v1' });
    if (!record?.at) throw new Error('billing admission activation is unavailable');
    return record.at;
  }
  async ensure(rootOrgId: string): Promise<void> {
    const activatedAt = await this.activationAt();
    const org = await this.mongo.registryCollection<{ _id: string; createdAt: Date }>('orgs').findOne({ _id: rootOrgId });
    if (!org) throw new Error('billing root organization is missing');
    const history = org.createdAt instanceof Date && org.createdAt >= activatedAt ? 'verified-unused' as const : 'unknown' as const;
    try {
      await this.roots().updateOne({ _id: rootOrgId }, { $setOnInsert: {
        v: 1, version: 0, everManaged: false, history, pending: [], cancel: null, updatedAt: new Date(),
      } }, { upsert: true });
    } catch (e) { if ((e as { code?: number }).code !== 11000) throw e; }
  }
  async locked<T>(rootOrgId: string, fn: (root: BillingAdmissionRoot, session: ClientSession) => Promise<T>, session?: ClientSession): Promise<T> {
    const run = async (s: ClientSession) => {
      const root = await this.roots().findOneAndUpdate(
        { _id: rootOrgId, v: 1 }, { $inc: { version: 1 }, $set: { updatedAt: new Date() } },
        { session: s, returnDocument: 'after' },
      );
      if (!root) throw new Error('billing admission root is missing or unsupported');
      return fn(root, s);
    };
    return session ? run(session) : this.mongo.withTransaction(run);
  }
  async save(root: BillingAdmissionRoot, session: ClientSession): Promise<void> {
    const saved = await this.roots().replaceOne({ _id: root._id, version: root.version }, root, { session });
    if (saved.matchedCount !== 1) throw new Error('billing admission fence was lost');
  }
}
