import { AzureMonitoringReader } from './azure-monitoring-reader';
import type { AccountRefV1 } from '../provider-seam';

const REF: AccountRefV1 = {
  provider: 'azure', accountScopeId: 'sub-1', orgScopeId: 'org1', accountRecordId: 'acct-1',
} as AccountRefV1;

const err = (over: Record<string, unknown>) => Object.assign(new Error(String(over.message ?? 'x')), over);

describe('AzureMonitoringReader (A5) — the zero-VM-safe Activity-Log probe adapter', () => {
  it('a completed (even empty) read is ok — no events ≠ no access', async () => {
    const reader = new AzureMonitoringReader({ probeActivityRead: jest.fn().mockResolvedValue(undefined) });
    await expect(reader.probeActivityRead(REF)).resolves.toEqual({ status: 'ok' });
  });

  it('403 → forbidden (the "grant Monitoring Reader" state), deterministic via the ONE classifier', async () => {
    const reader = new AzureMonitoringReader({ probeActivityRead: jest.fn().mockRejectedValue(err({ statusCode: 403, message: 'AuthorizationFailed' })) });
    await expect(reader.probeActivityRead(REF)).resolves.toEqual({ status: 'forbidden' });
  });

  it('401/auth → unauthorized (credential rejected — NOT a role issue, never collapsed into forbidden)', async () => {
    const reader = new AzureMonitoringReader({ probeActivityRead: jest.fn().mockRejectedValue(err({ statusCode: 401, message: 'AADSTS700016' })) });
    await expect(reader.probeActivityRead(REF)).resolves.toEqual({ status: 'unauthorized' });
  });

  it('network/timeout/unknown → transient (retryable — never a fake forbidden)', async () => {
    const reader = new AzureMonitoringReader({ probeActivityRead: jest.fn().mockRejectedValue(err({ code: 'ETIMEDOUT', message: 'timeout' })) });
    await expect(reader.probeActivityRead(REF)).resolves.toEqual({ status: 'transient' });
    const reader2 = new AzureMonitoringReader({ probeActivityRead: jest.fn().mockRejectedValue(new Error('opaque')) });
    await expect(reader2.probeActivityRead(REF)).resolves.toEqual({ status: 'transient' });
  });

  it('unwired port throws loudly through to transient — never a silent fabricated ok', async () => {
    const reader = new AzureMonitoringReader(); // default throwing port
    await expect(reader.probeActivityRead(REF)).resolves.toEqual({ status: 'transient' });
  });
});
