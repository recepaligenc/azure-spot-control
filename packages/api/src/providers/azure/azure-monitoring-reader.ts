/**
 * The Azure MonitoringReader adapter (A5, GAP-CONN 2026-07-19) — the Azure realization of the OPTIONAL
 * `MonitoringReaderV1` seam. ADDITIVE & thin: it delegates to the EXISTING `AzureActivityService.probeActivityRead`
 * (a bounded, subscription-scope, zero-VM-safe Activity-Log read) and maps the RAW error through the ONE
 * `classifyAzureError` taxonomy into the probe statuses — mirroring the cost probe's category semantics:
 * forbidden = the "Monitoring Reader" grant is missing · unauthorized = the credential itself was rejected ·
 * transient = retry later. An EMPTY activity log is SUCCESS (no events ≠ no access).
 *
 * CREDENTIAL CONTRACT (same as AzureCostReader): the seam's `AccountRefV1` is SECRETLESS — the credential is
 * minted adapter-side via the ctx-bound source and attached before the live service sees the ref (§5.3).
 */
import { Injectable, Optional } from '@nestjs/common';
import type { AccountRefV1, MonitoringProbeStatusV1, MonitoringReaderV1, ProviderCredentialV1 } from '../provider-seam';
import type { AccountRef } from '../../azure/azure-credential';
import { classifyAzureError } from '../../azure/azure-error';
import { accountRefV1ToAzureAccountRef, toAzureAccountRefWithCred } from './azure-locator';

export type AzureCredentialSource = (acct: AccountRefV1) => Promise<ProviderCredentialV1>;

/** The narrow surface of the existing AzureActivityService this adapter delegates to (§3.6 named seam). */
export interface AzureActivityProbePort {
  probeActivityRead(account: AccountRef): Promise<void>;
}

@Injectable()
export class AzureMonitoringReader implements MonitoringReaderV1 {
  constructor(
    @Optional()
    private readonly activity: AzureActivityProbePort = {
      probeActivityRead: () => {
        throw new Error('AzureMonitoringReader: AzureActivityService not wired (inject the port; live = GATE-D)');
      },
    },
    @Optional() private readonly credentialSource?: AzureCredentialSource,
  ) {}

  private async accountFor(acct: AccountRefV1): Promise<AccountRef> {
    const account = accountRefV1ToAzureAccountRef(acct);
    const cred = this.credentialSource ? await this.credentialSource(acct) : null;
    return cred ? toAzureAccountRefWithCred(account, cred) : account;
  }

  async probeActivityRead(acct: AccountRefV1): Promise<{ status: MonitoringProbeStatusV1 }> {
    try {
      await this.activity.probeActivityRead(await this.accountFor(acct));
      return { status: 'ok' };
    } catch (err) {
      // ONE taxonomy, deterministic — never message-text guessing (the same anti-collapse rule as the cost probe).
      switch (classifyAzureError(err)) {
        case 'forbidden':
          return { status: 'forbidden' };
        case 'auth_failed':
          return { status: 'unauthorized' };
        default:
          return { status: 'transient' };
      }
    }
  }
}
