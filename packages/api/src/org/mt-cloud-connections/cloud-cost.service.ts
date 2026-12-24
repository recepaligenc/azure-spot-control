import { BadRequestException, ConflictException, ForbiddenException, HttpException, Injectable, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { OrgService, type OrgContext } from '../org.service';
import { AwsCostSdk } from '../../providers/aws/aws-cost-sdk';
import { AwsDispatchNotSent, isAdapterUnavailable } from '../../providers/aws/aws-adapter-client';
import { awsElapsedMonthWindow } from '../../providers/aws/aws-cost-snapshot';
import { CloudConnectionsRepo, type CloudConnectionDoc } from './cloud-connections.repo';
import { CloudCostBudgetRepo, type CloudCostQueryReservation } from './cloud-cost-budget.repo';
import { knownAwsOwnershipNonce } from './cloud-ownership-scope';

@Injectable()
export class CloudCostService {
  private readonly logger = new Logger(CloudCostService.name);
  constructor(private readonly connections: CloudConnectionsRepo, private readonly costs: CloudCostBudgetRepo,
    private readonly sdk: AwsCostSdk, private readonly orgs: OrgService) {}
  private async member(ctx: OrgContext, write: boolean, userId = ctx.userId) {
    const fresh = await this.orgs.resolveContext(userId, ctx.orgId);
    if (fresh.orgId !== ctx.orgId || !(write ? ['org-admin', 'finops'] : ['org-admin', 'finops', 'auditor']).includes(fresh.role)) throw new ForbiddenException('Current financial workspace access is required');
  }
  private async doc(ctx: OrgContext, id: string, write: boolean, generation?: number): Promise<CloudConnectionDoc> {
    await this.member(ctx, write);
    if (!/^cc[a-f0-9]{24}$/.test(id)) throw new NotFoundException('Connection not found');
    const doc = await this.connections.get(ctx, id);
    if (!doc || doc.orgId !== ctx.orgId) throw new NotFoundException('Connection not found');
    if (doc.provider !== 'aws' || doc.status !== 'connected') throw new ConflictException('A connected AWS inventory binding is required');
    if (generation !== undefined && (!Number.isSafeInteger(generation) || generation !== doc.generation)) throw new ConflictException('Connection generation changed');
    knownAwsOwnershipNonce(doc); return doc;
  }
  private receipt(r: CloudCostQueryReservation | null) {
    return r ? { requestId: r.requestId, generation: r.generation, state: r.state, at: r.at.toISOString(),
      completedAt: r.completedAt?.toISOString() ?? null, code: r.code ?? null } : null;
  }
  async cached(ctx: OrgContext, id: string) {
    const doc = await this.doc(ctx, id, false), cache = await this.costs.cached(ctx, doc);
    return { connectionId: id, generation: doc.generation, queryEnabled: this.sdk.enabled(),
      latest: this.receipt(cache.latest), snapshot: cache.result?.snapshot ?? null, source: 'persisted-only' as const };
  }
  async approve(ctx: OrgContext, id: string, input: { expectedGeneration: number; approvalId: string; maxRequests: number; acknowledgePaidQueries: boolean }) {
    if (input.acknowledgePaidQueries !== true) throw new BadRequestException('Explicit paid-query consent is required');
    const doc = await this.doc(ctx, id, true, input.expectedGeneration);
    if (!this.sdk.enabled()) throw new ServiceUnavailableException('AWS billed queries are disabled');
    if (doc.aws?.billing?.status !== 'trust-verified') throw new ConflictException('Verify separate billing trust first');
    const nonce = knownAwsOwnershipNonce(doc);
    if (!nonce) throw new ConflictException('Managed cost ownership scope is missing');
    const budget = await this.costs.authorize(ctx, doc, nonce, input.maxRequests, new Date(Date.now() + 3_600_000), input.approvalId);
    // Integer cents only; never perform financial arithmetic with binary fractions.
    const cents = budget.maxRequests;
    return { budgetId: budget._id, generation: budget.generation, maxRequests: budget.maxRequests, consumed: budget.consumed,
      status: budget.status, expiresAt: budget.expiresAt.toISOString(), estimatedMaximumQueryChargesUsd: `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, '0')}`,
      requestPriceUsd: budget.requestPriceUsd, pricingScope: budget.pricingScope };
  }
  async revoke(ctx: OrgContext, id: string, input: { expectedGeneration: number; budgetId: string }) {
    const doc = await this.doc(ctx, id, true, input.expectedGeneration);
    if (!await this.costs.revoke(ctx, doc._id, input.budgetId)) throw new NotFoundException('Paid-query allowance not found');
    return { revoked: true };
  }
  async query(ctx: OrgContext, id: string, input: { expectedGeneration: number; budgetId: string; requestId: string; acknowledgePaidQuery: boolean }) {
    if (input.acknowledgePaidQuery !== true) throw new BadRequestException('Confirm this paid query explicitly');
    const doc = await this.doc(ctx, id, true, input.expectedGeneration);
    if (!this.sdk.enabled()) throw new ServiceUnavailableException('AWS billed queries are disabled');
    if (doc.aws?.billing?.status !== 'trust-verified') throw new ConflictException('Verify separate billing trust first');
    const window = awsElapsedMonthWindow(new Date());
    if (!window) throw new ConflictException('No elapsed day exists in this UTC billing month');
    const budget = await this.costs.budget(ctx, doc, input.budgetId);
    if (!budget) throw new NotFoundException('Paid-query allowance not found');
    await this.member(ctx, true, budget.approvedBy);
    const hash = createHash('sha256').update(JSON.stringify([doc.scopeId, knownAwsOwnershipNonce(doc), window, 'MONTHLY', 'UnblendedCost'])).digest('hex');
    const saved = await this.costs.reserve(ctx, doc, budget._id, input.requestId, hash, this.sdk.path());
    if (!saved.fresh) return { replay: true, request: this.receipt(saved.reservation) };
    // Plan §4: the path pinned on the reservation, whatever the switch says now; the dispatch identity is (org, request id, cost).
    const route = { path: saved.reservation.adapterPath ?? 'node' as const, orgId: ctx.orgId, recordId: saved.reservation.requestId };
    let fenced = false;
    try {
      const snapshot = await this.sdk.query(doc, budget, window, async () => {
        await this.member(ctx, true); await this.member(ctx, true, budget.approvedBy);
        await this.costs.fence(ctx, doc, saved.reservation); fenced = true;
      }, route);
      await this.costs.finish(ctx, saved.reservation, { state: 'finished', snapshot });
    } catch (error) {
      const response = error instanceof HttpException ? error.getResponse() : null;
      const denied = fenced && typeof response === 'object' && response !== null && 'code' in response && response.code === 'cost-forbidden';
      // Plan §3.3: an explicit adapter `not-sent` after the fence proves nothing was billed; the allowance stays consumed.
      const notSent = fenced && error instanceof AwsDispatchNotSent;
      await this.costs.finish(ctx, saved.reservation, { state: denied || notSent || !fenced ? 'failed' : 'outcome-unknown',
        code: denied ? 'cost-forbidden' : notSent ? 'cost-not-sent' : fenced ? 'cost-query-outcome-unknown'
          : isAdapterUnavailable(error) ? 'aws-adapter-unavailable' : 'cost-preflight-failed', dispatched: fenced });
      // Diagnosability: the adapter's not-sent reason (a checked [a-z-] word) is the only record of WHY nothing was sent.
      if (notSent) this.logger.warn(`aws dispatch not-sent request=${input.requestId} phase=cost reason=${error.reason}`);
    }
    return { replay: false, ...(await this.cached(ctx, id)) };
  }
}
