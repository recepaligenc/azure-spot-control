import type { CostEstimateRequestV1 } from '@idlezero/contracts';
import { costFactsFromCreateConfig, monthlyEstimateFromHourly } from './pre-create-estimate';
import type { PerVmHourlyProjection } from './per-vm-hourly-projection';

const NOW = new Date('2026-07-11T00:00:00.000Z');
const baseReq: CostEstimateRequestV1 = { region: 'eastus', size: 'Standard_D2as_v5', osDiskGb: 64, dataDiskGb: 0, publicIp: true };

const proj = (over: Partial<PerVmHourlyProjection>): PerVmHourlyProjection => ({
  computeRatePerHr: 0.04,
  idleRatePerHr: 0.01,
  rateCurrency: 'USD',
  rateStatus: 'ok',
  rateAsOf: NOW.toISOString(),
  ...over,
});

describe('costFactsFromCreateConfig', () => {
  it('maps the create config to spot, Premium_LRS OS disk, synced storage, and a billable IP', () => {
    const f = costFactsFromCreateConfig(baseReq, NOW);
    expect(f).toMatchObject({
      size: 'Standard_D2as_v5',
      region: 'eastus',
      priority: 'spot',
      storageSyncedAt: NOW,
      osDiskSku: 'Premium_LRS',
      osDiskGiB: 64,
      dataDiskSku: null, // dataDiskGb 0 → genuinely no data disk, not a gap
      dataDiskGiB: null,
      dataDiskMixedSku: false,
      hasStaticIp: true,
    });
  });

  it('includes a Premium_LRS data disk only when dataDiskGb > 0', () => {
    const f = costFactsFromCreateConfig({ ...baseReq, dataDiskGb: 256 }, NOW);
    expect(f.dataDiskSku).toBe('Premium_LRS');
    expect(f.dataDiskGiB).toBe(256);
  });

  it('marks a private box as having NO static IP (confirmed $0, never unknown)', () => {
    const f = costFactsFromCreateConfig({ ...baseReq, publicIp: false }, NOW);
    expect(f.hasStaticIp).toBe(false); // false = confirmed none; the projection treats it as genuine $0, not a gap
  });
});

describe('monthlyEstimateFromHourly', () => {
  it("computes running = (compute+idle)×730 and idle = idle×730 when everything priced ('ok')", () => {
    const r = monthlyEstimateFromHourly(proj({ computeRatePerHr: 0.04, idleRatePerHr: 0.01 }));
    expect(r.runningMonthly).toBe(36.5); // (0.04 + 0.01) × 730
    expect(r.idleMonthly).toBe(7.3); // 0.01 × 730
    expect(r.status).toBe('ok');
    expect(r.currency).toBe('USD');
    expect(r.asOf).toBe(NOW.toISOString());
  });

  it("shows the idle floor but NULL running when compute is unknown ('partial') — never $0/free", () => {
    const r = monthlyEstimateFromHourly(proj({ computeRatePerHr: null, idleRatePerHr: 0.01, rateStatus: 'partial' }));
    expect(r.runningMonthly).toBeNull(); // can't state a whole running bill without the compute rate
    expect(r.idleMonthly).toBe(7.3); // the idle floor is still whole → shown honestly
    expect(r.status).toBe('partial');
  });

  it('nulls BOTH figures when the idle floor is partial (a partial idle is never summed into running)', () => {
    const r = monthlyEstimateFromHourly(proj({ computeRatePerHr: 0.04, idleRatePerHr: null, rateStatus: 'partial' }));
    expect(r.runningMonthly).toBeNull();
    expect(r.idleMonthly).toBeNull(); // half a disk+IP figure must never present as a complete idle rate
    expect(r.status).toBe('partial');
  });

  it("nulls everything and reports 'unknown' when nothing could be priced", () => {
    const r = monthlyEstimateFromHourly(proj({ computeRatePerHr: null, idleRatePerHr: null, rateCurrency: null, rateStatus: 'unknown' }));
    expect(r.runningMonthly).toBeNull();
    expect(r.idleMonthly).toBeNull();
    expect(r.currency).toBeNull();
    expect(r.status).toBe('unknown');
  });
});
