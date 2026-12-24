import { BadRequestException, ForbiddenException, Injectable, Logger } from '@nestjs/common';
import { createHash } from 'node:crypto';
import type { Document } from 'mongodb';
import { MongoService } from '../../mongo/mongo.service';
import { OrgStore } from '../org-store';
import type { OrgContext } from '../org.service';
import type { AccountDoc } from './accounts.repo';
import type { ExpressAttemptDoc } from '../mt-onboarding/express-attempt.repo';

export const INTERACTIVE_METRIC_RETENTION_MS = 90 * 24 * 60 * 60_000;
export const INTERACTIVE_METRIC_ID = /^[0-9a-f]{48}$/;
type Actor = { orgId: string; userId: string; session: string };
export interface AzureInteractiveAttemptDoc extends Document {
  _id: string; orgId: string; metricVersion: 1; actorDigest: string;
  startedAt: Date; expiresAt: Date; firstVmInventoryAt?: Date;
}
export const interactiveMetricContext = (actor: Actor) => createHash('sha256').update(JSON.stringify([actor.orgId, actor.userId, actor.session])).digest('hex');
export const accountInventoryScope = (account: AccountDoc) => `/subscriptions/${account.subscriptionId}${account.scopeRg ? `/resourcegroups/${account.scopeRg}` : ''}`.toLowerCase();

/** Secretless product measurement. A metric ID never authorizes access to Azure or another actor's row. */
@Injectable()
export class AzureConnectionMetricsRepo {
  private readonly log = new Logger(AzureConnectionMetricsRepo.name);
  constructor(private readonly store: OrgStore, private readonly mongo: MongoService) {}
  private interactive(orgId: string) { return this.store.for(orgId).collection<AzureInteractiveAttemptDoc>('azure_interactive_attempts'); }

  async startInteractive(actor: Actor, id: string): Promise<void> {
    if (!INTERACTIVE_METRIC_ID.test(id)) throw new BadRequestException('Invalid connection attempt');
    await this.store.ensureProvisioned(actor.orgId);
    const now = new Date();
    const digest = interactiveMetricContext(actor);
    try {
      await this.interactive(actor.orgId).updateOne({ _id: id, orgId: actor.orgId, actorDigest: digest },
        { $setOnInsert: { _id: id, orgId: actor.orgId, actorDigest: digest, metricVersion: 1,
          startedAt: now, expiresAt: new Date(now.getTime() + INTERACTIVE_METRIC_RETENTION_MS) } }, { upsert: true, timeoutMS: 2000 });
    } catch (error) {
      if ((error as { code?: number }).code === 11000) throw new ForbiddenException('Start a new connection attempt for this browser session');
      throw error;
    }
    const current = await this.interactive(actor.orgId).findOne({ _id: id, orgId: actor.orgId, actorDigest: digest }, { timeoutMS: 2000 });
    if (!current || current.expiresAt <= now) throw new ForbiddenException('This connection attempt expired; start a new connection');
  }

  async recordInteractiveInventory(actor: Actor, id: string, completedAt: Date): Promise<void> {
    // $min is idempotent and preserves the earliest completion if concurrent requests finish out of order.
    const result = await this.interactive(actor.orgId).updateOne({ _id: id, orgId: actor.orgId,
      metricVersion: 1, actorDigest: interactiveMetricContext(actor), startedAt: { $lte: completedAt }, expiresAt: { $gt: completedAt } },
    { $min: { firstVmInventoryAt: completedAt } }, { timeoutMS: 2000 });
    if (result.matchedCount !== 1) throw new ForbiddenException('Start a new connection attempt for this browser session');
  }

  /** Awaited by full-list consumers. Measurement failure is observable but must not stop power reconciliation. */
  async recordExpressInventory(ctx: OrgContext, account: AccountDoc, completedAt = new Date()): Promise<boolean> {
    const binding = account.expressMetricBinding;
    if (account.orgId !== ctx.orgId || account.source !== 'express-app' || !binding || binding.metricVersion !== 1 || binding.firstInventoryAt ||
      binding.credentialGeneration !== account.credentialGeneration || binding.scope !== accountInventoryScope(account)) return false;
    try {
      return await this.mongo.withTransaction(async session => {
        // An actual guarded WRITE conflicts with concurrent reconnect/rotation/delete. A read alone would not.
        const locked = await this.store.for(ctx.orgId).collection<AccountDoc>('accounts').updateOne({
          _id: account._id, orgId: ctx.orgId, source: 'express-app', credentialGeneration: binding.credentialGeneration,
          subscriptionId: account.subscriptionId, scopeRg: account.scopeRg ?? null,
          'expressMetricBinding.metricVersion': 1,
          'expressMetricBinding.credentialGeneration': binding.credentialGeneration,
          'expressMetricBinding.attemptId': binding.attemptId,
          'expressMetricBinding.scope': binding.scope,
        } as never, { $inc: { inventoryMetricFence: 1 }, $min: { 'expressMetricBinding.firstInventoryAt': completedAt } }, { session });
        if (locked.matchedCount !== 1) return false;
        const marked = await this.store.for(ctx.orgId).collection<ExpressAttemptDoc>('express_attempts').updateOne({
          _id: binding.attemptId, orgId: ctx.orgId, metricVersion: 1, state: 'granted', accountId: account._id,
          startedAt: { $lte: completedAt },
          'runtimeMetricBinding.credentialGeneration': binding.credentialGeneration,
          'runtimeMetricBinding.scope': binding.scope,
        } as never, { $min: { firstRuntimeVmInventoryAt: completedAt } }, { session });
        if (marked.matchedCount !== 1) throw new Error('runtime metric binding changed');
        return true;
      }, { timeoutMS: 2000 });
    } catch {
      // Do not log tokens, provider diagnostics, raw session identifiers or human account names.
      this.log.warn('azure_runtime_inventory_metric_write_failed');
      return false;
    }
  }
}
