import { Injectable } from '@nestjs/common';
import { MonitorClient } from '@azure/arm-monitor';
import type { VmActivityEvent } from '@idlezero/contracts';
import { AccountRef, credentialFor } from './azure-credential';
import { safeAzureMessage } from './azure-error';

const MAX_EVENTS = 50; // bound the payload (the activity log can be large)

/** Azure ACTIVITY-LOG reads (S7) — the authoritative record of operations on a resource, INCLUDING actions
 *  taken OUTSIDE this tool (portal/CLI/another actor), with the caller identity. Complements the cache-based
 *  external-resize detection with the full who/what/when. Read-only; live ARM, tests inject a mock. */
@Injectable()
export class AzureActivityService {
  private clientFor(account: AccountRef): MonitorClient {
    return new MonitorClient(credentialFor(account), account.subscriptionId);
  }

  /**
   * A5 (GAP-CONN): BOUNDED Monitoring-access probe at the SUBSCRIPTION scope — a trailing-1h Activity-Log
   * read with no resource filter, so it works on an account with ZERO VMs. Completing the first page (even
   * empty) proves read access; errors are re-thrown RAW so the caller's classifier keeps the status code
   * (wrapping with safeAzureMessage here would erase the 401/403 distinction the probe needs).
   */
  async probeActivityRead(account: AccountRef): Promise<void> {
    const since = new Date(Date.now() - 3_600_000).toISOString();
    // byPage(maxPageSize:1): the bound is requested SERVER-side (one item max), not just client-side iteration.
    const pages = this.clientFor(account).activityLogs.list(`eventTimestamp ge '${since}'`).byPage({ maxPageSize: 1 });
    for await (const _ of pages) break; // first page (even empty) proves read access
  }

  /** Recent activity-log events for one resource over the trailing `sinceDays`, newest-first, capped. */
  async getRecentActivity(account: AccountRef, resourceId: string, sinceDays: number): Promise<VmActivityEvent[]> {
    try {
      const since = new Date(Date.now() - sinceDays * 86_400_000).toISOString();
      // OData filter: time window + this exact resource (resourceUri). resourceId is server-controlled (a VM
      // azureId), but a DB value is NOT a parser boundary → escape the OData quote defensively (' → '') (§5.1, codex).
      const safeId = resourceId.replace(/'/g, "''");
      const filter = `eventTimestamp ge '${since}' and resourceUri eq '${safeId}'`;
      const out: VmActivityEvent[] = [];
      for await (const e of this.clientFor(account).activityLogs.list(filter)) {
        out.push({
          operation: e.operationName?.localizedValue || e.operationName?.value || 'unknown',
          caller: e.caller ?? null,
          status: e.status?.localizedValue || e.status?.value || null,
          at: (e.eventTimestamp ?? new Date(0)).toISOString(),
        });
        if (out.length >= MAX_EVENTS) break;
      }
      // the API returns newest-first already, but sort defensively so the UI never shows them out of order
      return out.sort((a, b) => b.at.localeCompare(a.at));
    } catch (err) {
      throw new Error(`read activity log failed: ${safeAzureMessage(err)}`);
    }
  }
}
