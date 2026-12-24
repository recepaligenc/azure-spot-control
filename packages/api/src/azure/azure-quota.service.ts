import { Injectable, Logger } from '@nestjs/common';
import { armFetch } from './arm-fetch';
import { AccountRef } from './azure-credential';
import { AzureComputeService } from './azure-compute.service';

export type QuotaSubmitStatus = 'submitted' | 'forbidden' | 'unavailable';
export interface QuotaSubmitResult {
  status: QuotaSubmitStatus;
  requestId: string | null;
}

/**
 * Submit a SPOT vCPU quota-increase request via the Microsoft.Quota REST API (DOMAIN §4). The quota READ
 * already lives on the spot advisory (`getVcpuUsage`); this is the ACTION. Mirrors the placement/cost
 * pattern: a credential-token REST call that DEGRADES with a status — never fabricates a submission. The
 * exact api-version/path is owner-verified on real Azure; unit tests mock this seam.
 */
@Injectable()
export class AzureQuotaService {
  private readonly logger = new Logger(AzureQuotaService.name);
  private readonly apiVersion = process.env.QUOTA_API_VERSION ?? '2023-02-01';

  constructor(private readonly compute: AzureComputeService) {}

  async requestSpotVcpuIncrease(account: AccountRef, region: string, limitKey: string, newLimit: number): Promise<QuotaSubmitResult> {
    let token: string;
    try {
      token = await this.compute.getManagementToken(account, AbortSignal.timeout(10_000));
    } catch (err) {
      this.logger.warn(`quota token failed for sub ${account.subscriptionId}: ${String(err)}`);
      return { status: 'unavailable', requestId: null };
    }

    let res: Response;
    try {
      res = await armFetch(
        `https://management.azure.com/subscriptions/${account.subscriptionId}/providers/Microsoft.Compute/locations/${region}/providers/Microsoft.Quota/quotas/${encodeURIComponent(limitKey)}?api-version=${this.apiVersion}`,
        token,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ properties: { limit: { limitObjectType: 'LimitValue', value: newLimit }, name: { value: limitKey } } }),
          signal: AbortSignal.timeout(15_000),
        },
      );
    } catch (err) {
      this.logger.warn(`quota request fetch failed for sub ${account.subscriptionId}: ${String(err)}`);
      return { status: 'unavailable', requestId: null };
    }

    if (res.status === 403) return { status: 'forbidden', requestId: null };
    if (!res.ok) {
      this.logger.warn(`quota request HTTP ${res.status} for sub ${account.subscriptionId}`);
      return { status: 'unavailable', requestId: null };
    }
    const body = (await res.json().catch(() => ({}))) as { id?: string; name?: string };
    return { status: 'submitted', requestId: body.id ?? body.name ?? null };
  }
}
