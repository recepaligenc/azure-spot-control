/**
 * The Azure provider adapter (the third cloud behind the shared `provider-seam`) — ADDITIVE only: each adapter
 * DELEGATES to the EXISTING Azure services (AzureComputeService · CostManagementService · MtAzureCredentialFactory ·
 * the mt-events AzureEventAdapter), which keep calling Azure directly and are UNCHANGED. NOT registered in app.module:
 * standalone until the rewire wave (no consumer yet), so it never participates in DI bootstrap. Re-exports the adapter
 * classes + the pure locator/account mappers so a future wiring imports from one place, mirroring providers/aws.
 */
export { AzurePowerControl, AzurePowerError, type AzureComputePort } from './azure-power-control';
export { AzureCostReader, type AzureCostPort } from './azure-cost-reader';
export {
  AzureIdentityModel,
  AzureIdentityError,
  type AzureCredentialFactoryPort,
  type AccountDocResolver,
} from './azure-identity';
export { AzureEventSource } from './azure-event-source';
export { AzureSeamFactory, type AzureSeamFactoryDeps } from './azure-seam-factory';

// pure mappers (the §3.6 edge) — usable + testable without any Azure SDK
export {
  armIdToLocator,
  accountRefV1ToAzureAccountRef,
  isWellFormedVmId,
  VM_RESOURCE_ID,
  type AzureVmLocator,
} from './azure-locator';
