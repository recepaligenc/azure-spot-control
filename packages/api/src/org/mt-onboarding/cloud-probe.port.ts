/**
 * The CLOUD-PROBE seam (design §4.5 / §8) — the narrow named boundary (§3.6) the onboarding service depends on for
 * every action that touches a customer cloud. In tests it is MOCKED (the SAFE slice); the LIVE implementation is
 * ⛔ GATE-D (owner-run, un-verifiable here — no `az`/`aws`/`gcloud` creds), so the default binding THROWS a clear
 * `not wired live (GATE-D)` contract error rather than silently pretending.
 *
 * What lives behind this seam (ALL of it GATE-D when live):
 *   - the permission dry-probe + effective-policy read (AWS DryRun/GetRolePolicy · Azure checkAccess/role-def read ·
 *     GCP testIamPermissions/roles.get) — the input to the pure `classifyPermissionCheck`;
 *   - the first identity exchange (AWS `sts:AssumeRole` with the ExternalId · GCP WIF token exchange · Azure SP
 *     token) used to confirm the role is assumable;
 *   - the Azure admin-consent SP provisioning/location after the consent callback.
 *
 * The service NEVER calls a live cloud in the SAFE build — it injects this port; the mock returns canned probe
 * results so the classifier + the bind FSM + the account write are all exercised with NO creds.
 */
import type { OnboardingProvider, OnboardingTier } from '../../../../contracts/src/m7-onboarding';
import type { ProbeResult } from './permission-check';

/** The non-secret identity descriptor the probe assumes/exchanges against (built from the completed bind). */
export interface ProbeIdentity {
  provider: OnboardingProvider;
  accountScopeId: string; // subscriptionId | aws account id | gcp project id
  assumeRoleArn?: string; // AWS
  externalId?: string; // AWS — the confused-deputy nonce (non-secret; never logged)
  wifProvider?: string; // GCP
  stsAudience?: string; // GCP
  oidcAudience?: string; // GCP
  saEmail?: string; // GCP
  gcpBillingExportRef?: { projectId: string; dataset: string; table: string } | null; // GCP — the validated billing-export ref (carried to wifConfig, never discarded)
  spClientId?: string; // Azure
  azureTenantId?: string; // Azure
}

export interface CloudProbePort {
  /**
   * Run the dry permission probe + (where readable) the effective-policy read for (provider, tier) against the
   * granted identity → the pure classifier's `ProbeResult`. Live = GATE-D; the mock returns a canned result.
   */
  probePermissions(identity: ProbeIdentity, tier: OnboardingTier): Promise<ProbeResult>;

  /**
   * Confirm the granted identity is ASSUMABLE (the first AssumeRole/WIF-exchange/SP-token) — proving the install's
   * trust policy + ExternalId/audience are correct. Resolves `{ assumable: true }` or throws an OnboardingError the
   * service maps (external_id_mismatch / audience_mismatch). Live = GATE-D; the mock returns a canned result.
   */
  confirmAssumable(identity: ProbeIdentity): Promise<{ assumable: boolean }>;

  /**
   * (Azure) Provision/locate the scoped SP after admin consent + assign the custom RBAC role on the managed RG.
   * Live = GATE-D (it mutates the customer tenant); the mock returns the SP's clientId.
   */
  provisionAzureScopedSp(azureTenantId: string, managedRg: string): Promise<{ spClientId: string }>;
}

export const CLOUD_PROBE = Symbol('CLOUD_PROBE');

/**
 * The DEFAULT (production) binding — every method THROWS `not wired live (GATE-D)`. This is the honest stub the
 * design §8 GATE-D row maps to: a live customer-cloud mutation / role grant / token exchange is owner-run and
 * un-verifiable here. The module binds this by default; an integration/owner deployment swaps in the real adapter,
 * and the unit tests inject a mock. NEVER returns a fabricated success.
 */
export class GateDCloudProbe implements CloudProbePort {
  // A REJECTED promise (not a synchronous throw): every method is typed `Promise<…>`, so a live caller that
  // `await`s it — and the onboarding service that catches it — must receive a rejection, never a sync throw before
  // the promise is even returned (the gateDDnsWriter/gateDCertProvider pattern in mt-domains/ports.ts).
  private fail<T>(op: string): Promise<T> {
    return Promise.reject(
      new Error(`cloud probe '${op}' is not wired live (GATE-D): a live customer-cloud probe/exchange is owner-run, un-verifiable in this environment`),
    );
  }
  probePermissions(): Promise<ProbeResult> {
    return this.fail('probePermissions');
  }
  confirmAssumable(): Promise<{ assumable: boolean }> {
    return this.fail('confirmAssumable');
  }
  provisionAzureScopedSp(): Promise<{ spClientId: string }> {
    return this.fail('provisionAzureScopedSp');
  }
}
