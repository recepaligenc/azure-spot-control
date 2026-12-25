import {
  EXPRESS_MACHINE_BUNDLES, EXPRESS_PROVIDER_NAMESPACES, EXPRESS_SUBSCRIPTION_BUNDLES, expressRoleActions, type ExpressGrantPreviewV3,
} from '@idlezero/contracts';

/**
 * Test fixture: a manifest-v2 (`v: 3`) grant preview in the shape the API sends (GRANT-1), built from the contract's
 * own manifest constants so a fixture can never describe a different permission set than the code under test.
 */
export function previewV3(over: Partial<ExpressGrantPreviewV3> & { scope: string }): ExpressGrantPreviewV3 {
  const subscriptionId = over.subscriptionId ?? /^\/subscriptions\/([^/]+)/i.exec(over.scope)?.[1] ?? 'subscription';
  const subscriptionScope = `/subscriptions/${subscriptionId}`;
  return {
    v: 3, manifestVersion: 2, tenantId: 'tenant1', clientId: 'app1', subscriptionId,
    machineRole: { name: 'Spot Gatekeeper v2 (fixture) 00000000', definitionId: `${over.scope}/providers/Microsoft.Authorization/roleDefinitions/fixture-machine` },
    subscriptionRole: { name: 'Spot Gatekeeper reader v3 00000000', definitionId: `${subscriptionScope}/providers/Microsoft.Authorization/roleDefinitions/fixture-reader` },
    machineBundles: [...EXPRESS_MACHINE_BUNDLES], subscriptionBundles: [...EXPRESS_SUBSCRIPTION_BUNDLES],
    machineActions: expressRoleActions(EXPRESS_MACHINE_BUNDLES), costActions: expressRoleActions(EXPRESS_SUBSCRIPTION_BUNDLES),
    costScope: subscriptionScope, providers: [...EXPRESS_PROVIDER_NAMESPACES], retainedBeyondCurrent: [], digest: 'f'.repeat(64),
    ...over,
  };
}
