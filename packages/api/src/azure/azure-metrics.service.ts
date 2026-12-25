import { Injectable } from '@nestjs/common';
import { MonitorClient } from '@azure/arm-monitor';
import type { VmIdle } from '@idlezero/contracts';
import { AccountRef, credentialFor } from './azure-credential';
import { safeAzureMessage } from './azure-error';

/** Azure METRICS reads (idle detection, S-intent). Reads a VM's average CPU over a trailing window to FLAG
 *  "looks idle" — so an operator can decide to stop it. The auto-stop itself is a ⛔ mutation (owner-gated);
 *  this is read-only. A deallocated VM emits no CPU data → avgCpuPct null + idle false (honest, never a
 *  false "idle"). Live ARM; tests inject a mock. */
@Injectable()
export class AzureMetricsService {
  private clientFor(account: AccountRef): MonitorClient {
    return new MonitorClient(credentialFor(account), account.subscriptionId);
  }

  async getCpuIdle(account: AccountRef, resourceId: string, windowHours: number, thresholdPct: number): Promise<VmIdle> {
    try {
      const now = Date.now();
      const timespan = `${new Date(now - windowHours * 3_600_000).toISOString()}/${new Date(now).toISOString()}`;
      const res = await this.clientFor(account).metrics.list(resourceId, {
        timespan,
        interval: 'PT1H',
        metricnames: 'Percentage CPU',
        aggregation: 'Average',
      });
      const samples: number[] = [];
      for (const metric of res.value ?? []) {
        for (const ts of metric.timeseries ?? []) {
          for (const d of ts.data ?? []) {
            if (typeof d.average === 'number') samples.push(d.average);
          }
        }
      }
      // No data (deallocated / never reported) ⇒ avg null + NOT idle — never report a stopped VM as "idle".
      const avgCpuPct = samples.length ? Math.round((samples.reduce((a, b) => a + b, 0) / samples.length) * 10) / 10 : null;
      // peak hourly CPU — surfaced so a periodic-spike workload isn't hidden behind a low average (codex)
      const maxCpuPct = samples.length ? Math.round(Math.max(...samples) * 10) / 10 : null;
      return { windowHours, thresholdPct, samples: samples.length, avgCpuPct, maxCpuPct, idle: avgCpuPct != null && avgCpuPct < thresholdPct };
    } catch (err) {
      throw new Error(`read CPU metrics failed: ${safeAzureMessage(err)}`);
    }
  }
}
