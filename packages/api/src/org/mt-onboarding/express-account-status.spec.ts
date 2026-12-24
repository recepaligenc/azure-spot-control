import { expressAccountStatus } from './express-account-status';
import type { ExpressProviderResultV1 } from '../../../../contracts/src/m7-express-connect';

const SUB = 'aaaaaaaa-1111-2222-3333-444444444444';
const result = (namespace: string, over: Partial<ExpressProviderResultV1> = {}): ExpressProviderResultV1 => ({
  namespace, subscriptionId: SUB, observedState: 'Registered', outcome: 'registered', dispatch: 'none',
  observedAt: '2026-10-08T10:00:00.000Z', observedBy: 'administrator', ...over,
});
const base = { connectRoute: 'express' as const, credentialGeneration: 4, scopeRg: 'rg' };

describe('expressAccountStatus — the accounts-screen summary (GRANT-1 W4)', () => {
  it('is absent for any non-express account', () => {
    expect(expressAccountStatus({ ...base, connectRoute: undefined })).toBeUndefined();
  });

  it('an account connected before GRANT-1 needs a permissions update; provider action waits for it', () => {
    expect(expressAccountStatus(base)).toEqual({ installedManifestVersion: 1, currentManifestVersion: 2, permissionsNeedUpdate: true,
      updateRequiresNewConnection: false, providers: [], providerActionNeeded: false });
  });

  it('a whole-subscription account is told that updating needs a NEW resource-group connection (SCOPE=RG)', () => {
    expect(expressAccountStatus({ ...base, scopeRg: null })!.updateRequiresNewConnection).toBe(true);
  });

  it('a manifest recorded under another credential generation is not trusted', () => {
    const s = expressAccountStatus({ ...base, expressManifest: { version: 2, digest: 'd', installedAt: new Date(), principalId: 'p', scope: 's', credentialGeneration: 3 } });
    expect(s!.installedManifestVersion).toBe(1);
  });

  const v2 = { ...base, expressManifest: { version: 2, digest: 'd', installedAt: new Date(), principalId: 'p', scope: 's', credentialGeneration: 4 } };
  it('v2 with both providers registered: nothing to do', () => {
    const s = expressAccountStatus({ ...v2, providerReadiness: { 'Microsoft.Compute': result('Microsoft.Compute'), 'Microsoft.Network': result('Microsoft.Network') } });
    expect(s).toMatchObject({ permissionsNeedUpdate: false, providerActionNeeded: false });
    expect(s!.providers.map((p) => p.namespace)).toEqual(['Microsoft.Compute', 'Microsoft.Network']);
  });

  it('v2 still registering needs no action; a refusal or a never-observed provider does', () => {
    const registering = result('Microsoft.Network', { observedState: 'Registering', outcome: 'registering' });
    expect(expressAccountStatus({ ...v2, providerReadiness: { 'Microsoft.Compute': result('Microsoft.Compute'), 'Microsoft.Network': registering } })!.providerActionNeeded).toBe(false);
    const refused = result('Microsoft.Network', { observedState: 'unreadable', outcome: 'refused-forbidden', unresolvedRefusal: 'refused-forbidden' });
    expect(expressAccountStatus({ ...v2, providerReadiness: { 'Microsoft.Compute': result('Microsoft.Compute'), 'Microsoft.Network': refused } })!.providerActionNeeded).toBe(true);
    expect(expressAccountStatus({ ...v2, providerReadiness: { 'Microsoft.Compute': result('Microsoft.Compute') } })!.providerActionNeeded).toBe(true);
  });
});
