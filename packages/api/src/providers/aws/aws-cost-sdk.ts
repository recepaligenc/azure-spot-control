import { ForbiddenException, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { CostExplorerClient, GetCostAndUsageCommand } from '@aws-sdk/client-cost-explorer';
import type { CloudConnectionDoc } from '../../org/mt-cloud-connections/cloud-connections.repo';
import type { CloudCostBudget } from '../../org/mt-cloud-connections/cloud-cost-budget.repo';
import { awsBillingPolicy } from './aws-billing-policy';
import { AwsLiveSdk } from './aws-live-sdk';
import { awsManagedCostQuery, awsManagedCostSnapshot, type AwsCostWindow, type AwsCostSnapshot } from './aws-cost-snapshot';
import { AwsDispatchNotSent } from './aws-adapter-client';
import { costPrepared, verified } from './aws-adapter-control';
import type { AwsRoute } from './aws-control-sdk';
import type { AwsAdapterCostRequestV1 } from '../../../../contracts/src/aws-adapter';
import { isAwsRoleArn } from '../../azure/ownership-names';

const costForbidden = () => new ForbiddenException({ code: 'cost-forbidden', message: 'AWS refused cost access. No cost amount is available; the query allowance remains consumed.' });
const costUnknown = () => new ServiceUnavailableException({ code: 'cost-query-outcome-unknown', message: 'The paid AWS query failed or its response was lost. Its allowance remains consumed; it will not retry automatically.' });

@Injectable()
export class AwsCostSdk extends AwsLiveSdk {
  enabled(): boolean { return process.env.AWS_COST_ENABLED === 'true'; }
  private controlled(connection: CloudConnectionDoc, verifying: boolean): CloudConnectionDoc {
    const billing = connection.aws?.billing;
    if (connection.provider !== 'aws' || connection.status !== 'connected' || !billing
      || billing.status !== (verifying ? 'prepared' : 'trust-verified')
      || !isAwsRoleArn('billing', billing.ownershipNonce, connection.scopeId, connection._id, billing.roleArn)
      || !/^cc[a-f0-9]{24}$/.test(connection._id) || !/^\d{12}$/.test(connection.scopeId)
      || !/^[a-f0-9]{64}$/.test(billing.externalId)
      || connection.aws?.ownershipNonce !== billing.ownershipNonce
      || (!verifying && (!(billing.trustVerifiedAt instanceof Date) || !Number.isFinite(billing.trustVerifiedAt.getTime())))) {
      throw new ForbiddenException({ code: 'billing-trust-unverified', message: 'A separate active AWS billing trust binding is required.' });
    }
    return { ...connection, aws: { ...connection.aws!, roleArn: billing.roleArn, externalId: billing.externalId } };
  }
  /** The path a new cost reservation is pinned to (plan §4): the C# adapter when `cost` is switched on. */
  path(): 'node' | 'csharp' { return this.adapter.costPath(); }
  async verifyTrust(connection: CloudConnectionDoc): Promise<void> {
    // Verifies identity and enforced ExternalId only. It cannot prove CE permission without a billed query.
    if (this.path() === 'csharp') {
      const controlled = this.controlled(connection, true);
      verified(await this.adapter.post<unknown>('/v1/cost/trust/verify', { binding: this.adapterBinding(controlled), nonce: connection.aws!.billing!.ownershipNonce }), 'billing trust verification');
      return;
    }
    await this.withCredentials(this.controlled(connection, true), true, async () => undefined, JSON.stringify(awsBillingPolicy(connection)));
  }
  async query(connection: CloudConnectionDoc, budget: CloudCostBudget, window: AwsCostWindow,
    beforeSend: () => Promise<void>, route?: AwsRoute): Promise<AwsCostSnapshot> {
    if (!this.enabled()) throw new ServiceUnavailableException({ code: 'cost-disabled', message: 'AWS billed queries are disabled in this deployment.' });
    const controlled = this.controlled(connection, false), binding = connection.aws!.billing!;
    if (budget.orgId !== connection.orgId || budget.connectionId !== connection._id || budget.generation !== connection.generation
      || budget.accountId !== connection.scopeId || budget.ownershipNonce !== binding.ownershipNonce || budget.status !== 'active'
      || budget.pricingScope !== 'primary-billing-view' || budget.requestPriceUsd !== '0.01'
      || !(budget.expiresAt instanceof Date) || !Number.isFinite(budget.expiresAt.getTime()) || budget.expiresAt.getTime() <= Date.now()) throw new ForbiddenException('A current bounded paid-query authorization is required');
    const input = { ...awsManagedCostQuery({ accountId: connection.scopeId, ownershipNonce: binding.ownershipNonce }, window), BillingViewArn: `arn:aws:billing::${connection.scopeId}:billingview/primary` };
    if (window.endExclusive > new Date().toISOString().slice(0, 10)) throw new ForbiddenException('Only elapsed billing periods can be queried');
    if (route?.path === 'csharp') return this.adapterQuery(connection, controlled, window, beforeSend, route);
    return this.withCredentials(controlled, false, async (credentials, signal) => {
      // The exact primary-view ARN is server-derived, never a caller-supplied custom view, page token, resource/hourly opt-in or retries.
      const client = new CostExplorerClient({ region: 'us-east-1', credentials, maxAttempts: 1 });
      try {
        signal.throwIfAborted();
        if (!this.enabled()) throw new ServiceUnavailableException('AWS billed queries were disabled before dispatch');
        await beforeSend();
        try {
          const response = await client.send(new GetCostAndUsageCommand(input), { abortSignal: signal });
          return awsManagedCostSnapshot({ accountId: connection.scopeId, ownershipNonce: binding.ownershipNonce }, window, new Date(), response);
        } catch (error) {
          const e = error as { name?: string; $metadata?: { httpStatusCode?: number } };
          if (e.$metadata?.httpStatusCode && e.$metadata.httpStatusCode >= 400 && e.$metadata.httpStatusCode < 500 && ['AccessDenied', 'AccessDeniedException', 'UnauthorizedException'].includes(e.name ?? '')) throw costForbidden();
          throw costUnknown();
        }
      } finally { client.destroy(); }
    }, JSON.stringify(awsBillingPolicy(connection)));
  }
  /**
   * Plan §3 on the C# adapter, after every check above has passed: prepare (identity chain and binding, no billed query) →
   * the switch re-check and the caller's fence → one dispatch, the very next action, which re-runs the checks and sends at
   * most one billed request. The response is judged here by the unchanged awsManagedCostSnapshot rule. Only an explicit
   * `not-sent` answer means nothing was billed.
   */
  private async adapterQuery(connection: CloudConnectionDoc, controlled: CloudConnectionDoc, window: AwsCostWindow,
    beforeSend: () => Promise<void>, route: AwsRoute): Promise<AwsCostSnapshot> {
    const scope = { accountId: connection.scopeId, ownershipNonce: connection.aws!.billing!.ownershipNonce };
    const request: AwsAdapterCostRequestV1 = { binding: this.adapterBinding(controlled), nonce: scope.ownershipNonce,
      window: { start: window.start, endExclusive: window.endExclusive }, dispatch: { orgId: route.orgId, recordId: route.recordId, phase: 'cost' },
      generation: String(connection.generation) };
    const prepared = costPrepared(await this.adapter.post('/v1/cost/query/prepare', request));
    if (!this.enabled()) throw new ServiceUnavailableException('AWS billed queries were disabled before dispatch');
    await beforeSend(); // Durable dispatch fence + current actor checks; the dispatch request is the very next action.
    const answer = await this.adapter.costDispatch({ ...request, token: prepared.token });
    if (answer.outcome === 'accepted') return awsManagedCostSnapshot(scope, window, new Date(), answer.response);
    if (answer.outcome === 'rejected') throw costForbidden();
    if (answer.outcome === 'not-sent') throw new AwsDispatchNotSent(answer.reason ?? 'not-sent');
    throw costUnknown();
  }
}
