import { GateDCloudProbe } from './cloud-probe.port';

describe('GateDCloudProbe — the default GATE-D stub (design §8) THROWS, never fabricates a success', () => {
  const probe = new GateDCloudProbe();

  it('probePermissions throws a clear not-wired-live (GATE-D) contract error', async () => {
    await expect(probe.probePermissions()).rejects.toThrow(/not wired live \(GATE-D\)/);
  });

  it('confirmAssumable throws a clear not-wired-live (GATE-D) contract error', async () => {
    await expect(probe.confirmAssumable()).rejects.toThrow(/not wired live \(GATE-D\)/);
  });

  it('provisionAzureScopedSp throws a clear not-wired-live (GATE-D) contract error', async () => {
    await expect(probe.provisionAzureScopedSp()).rejects.toThrow(/not wired live \(GATE-D\)/);
  });
});
