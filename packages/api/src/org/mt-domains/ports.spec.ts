import {
  gateDDnsWriter,
  gateDCertProvider,
  gateDConnectorRouting,
  GateDNotWiredError,
  GATE_D_MESSAGE,
} from './ports';

// The GATE-D stub ports represent LIVE customer-DNS / cert / data-plane mutations (owner/customer-run, money/
// irreversible). The safe slice builds + tests against the CONTRACT; the default binding THROWS so no live mutation
// can happen here (design §8 SAFE/GATE-D split; global §1.7 phase-independent stop).

describe('GATE-D stub ports — every live-mutation operation throws "not wired live (GATE-D)"', () => {
  it.each([
    ['DnsWriter.upsertAcmeChallengeTxt', () => gateDDnsWriter.upsertAcmeChallengeTxt('acme.dev', 'v')],
    ['DnsWriter.upsertReverifyTxt', () => gateDDnsWriter.upsertReverifyTxt('acme.dev', 'v')],
    ['DnsWriter.upsertRoutingRecord', () => gateDDnsWriter.upsertRoutingRecord('acme.dev', 'CNAME', 't')],
    ['CertProvider.requestCert', () => gateDCertProvider.requestCert('acme.dev', ['*.acme.dev'])],
    ['CertProvider.renew', () => gateDCertProvider.renew('order-url')],
    ['CertProvider.status', () => gateDCertProvider.status('order-url')],
    ['ConnectorRouting.applyRouting', () => gateDConnectorRouting.applyRouting('o', 'a')],
  ])('%s rejects with GateDNotWiredError carrying the marker', async (_name, call) => {
    await expect(call()).rejects.toBeInstanceOf(GateDNotWiredError);
    await expect(call()).rejects.toThrow(GATE_D_MESSAGE);
  });

  it('the error names the specific operation (a clear contract for the live-wiring integration stage)', async () => {
    await expect(gateDCertProvider.requestCert('acme.dev', [])).rejects.toThrow('CertProvider.requestCert');
  });
});
