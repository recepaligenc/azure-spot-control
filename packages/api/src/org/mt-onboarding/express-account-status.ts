import type { AccountDoc } from '../repos/accounts.repo';
import type { MtAccountExpressStatusV1 } from '../../../../contracts/src/m7-express-connect';
import { EXPRESS_MANIFEST_VERSION, EXPRESS_PROVIDER_NAMESPACES } from '../../../../contracts/src/express-manifest';
import { installedExpressManifest } from './express-role-definition';
import { providerNeedsAction } from './express-provider-registration';

/**
 * PURE (§3.6) — GRANT-1 W4: the accounts-screen summary for an EXPRESS account; undefined for every other route.
 *
 * `permissionsNeedUpdate` compares the installed manifest with the current one and nothing else: it is a
 * declaration, and the per-capability truth (where a fresh denial or an action-level proof outranks it) stays with
 * `capability-status.ts`. Provider action is only asked for once the current manifest is installed — before that,
 * the permission update itself is the next step and also retries the registration.
 */
export function expressAccountStatus(a: Pick<AccountDoc, 'connectRoute' | 'expressManifest' | 'credentialGeneration' | 'scopeRg' | 'providerReadiness'>):
  MtAccountExpressStatusV1 | undefined {
  if (a.connectRoute !== 'express') return undefined;
  const installed = installedExpressManifest(a);
  const providers = EXPRESS_PROVIDER_NAMESPACES.flatMap((ns) => a.providerReadiness?.[ns] ? [a.providerReadiness[ns]] : []);
  return {
    installedManifestVersion: installed,
    currentManifestVersion: EXPRESS_MANIFEST_VERSION,
    permissionsNeedUpdate: installed < EXPRESS_MANIFEST_VERSION,
    updateRequiresNewConnection: !a.scopeRg,
    providers,
    providerActionNeeded: installed >= EXPRESS_MANIFEST_VERSION
      && EXPRESS_PROVIDER_NAMESPACES.some((ns) => providerNeedsAction(a.providerReadiness?.[ns])),
  };
}
