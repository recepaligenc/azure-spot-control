// M7 — Secret-less onboarding & identity contracts (per cloud). The ONE definition of the onboarding shapes
// both the API and the mock layer agree on (global §4.0 — bidirectional isolation via this shared,
// dependency-light module). Type-only; owned by neither api nor web/mock.
//
// Build authority: design/track-b/m7-onboarding-DESIGN.md (Phase-1/GATE-B converged — codex "sufficient").
// Every shape carries an explicit `v` version field so an additive change is non-breaking and a shape change is
// a new version (design §3 / §3.8). The onboarding module is the PRODUCER of the secret-less runtime identity
// M4/M5/M6/M9 consume — it NEVER returns secret material (A9) and its published roles are DNS-free (A7).

/** The supported clouds (mirrors @idlezero/contracts EventProvider — one source). Azure real; aws/gcp mocked seams. */
export type OnboardingProvider = 'azure' | 'aws' | 'gcp';

/**
 * The graduated runtime tiers (design §4.0). A trust ramp, each a DISTINCT additive grant — an upgrade ADDS a
 * least-priv statement, never swaps to admin. `readonly` includes cost (advisory); `power` adds start/stop;
 * `activator` adds wake + the connector + read/consume on the install-created event channel.
 */
export type OnboardingTier = 'readonly' | 'power' | 'activator';
export const ONBOARDING_TIERS: readonly OnboardingTier[] = ['readonly', 'power', 'activator'] as const;

/** The enterprise deployment forms each cloud × tier is published in (design §4.4). Signed + versioned + immutable. */
export type IacForm = 'terraform' | 'cfn-stackset' | 'bicep' | 'gcp-tf';

/**
 * The onboarding-bind state machine (design §2 / §6). `needs-attention` = a partial install awaiting EXPLICIT
 * org-admin acceptance (NO silent auto-downgrade, §6 codex MED-7). Terminal: `verified`, `failed`, `expired`.
 */
export type BindState = 'pending' | 'installed' | 'verified' | 'needs-attention' | 'failed' | 'expired';
export const BIND_STATES: readonly BindState[] = [
  'pending', 'installed', 'verified', 'needs-attention', 'failed', 'expired',
] as const;

/**
 * Per-account capability flags (design §4 / §4.0). Derived from the GRANTED tier + the permission-check result —
 * the RBAC-style gate the UI reads to hide/disable controls AND every consumer re-checks server-side (A6: UI
 * hiding is not authorization). A tier the account was not granted (or not yet accepted) leaves its flag FALSE.
 */
export interface CapabilityFlagsV1 {
  canRead: boolean;
  canCost: boolean;
  canPower: boolean;
  canActivate: boolean;
  /**
   * May we run a command INSIDE this account's machines?
   *
   * Not part of the tier ladder, because it is not a degree of the same thing: reading, powering and activating
   * all manage a machine from outside, while this reaches into the guest operating system. The owner answered
   * `RUNCOMMAND=HAYIR` for the express route on 2026-09-10, so an account connected that way does not carry it.
   *
   * It exists as a FLAG rather than as an absence so the consequence is VISIBLE. A customer connected through
   * express will find this feature unavailable, and that must be something the screen can say in advance — not
   * something they discover when the button returns an Azure error they cannot interpret.
   *
   * Optional so existing accounts and older records keep working; absent reads as false everywhere it is checked,
   * which is the safe direction for a permission.
   */
  canRunCommand?: boolean;
}

/**
 * The permission-check result (design §4.5). TWO orthogonal axes because a presence-probe CANNOT prove absence
 * (codex HIGH-4): `sufficient` is provable by a dry probe; `excessive` is reported ONLY when the actual granted
 * policy document is readable and a statement falls OUTSIDE the pinned golden set, else `conformance-unverifiable`
 * (never a false `ok`). `unavailable` = a transient probe error (retry — NOT collapsed into "no permission").
 */
export type PermissionCheckStatus = 'ok' | 'insufficient' | 'excessive' | 'conformance-unverifiable' | 'unavailable';
export interface PermissionCheckResultV1 {
  status: PermissionCheckStatus;
  missing: string[]; // least-priv permissions the tier needs that the dry probe did NOT confirm (insufficient)
  excess: string[]; // statements OUTSIDE the golden set the policy-doc inspection proved present (excessive)
}

// ── Per-cloud non-secret runtime identity binds (design §4) — NEVER a credential, only authorization identifiers ──

/** AWS: the cross-account role + per-customer ExternalId + regions (design §4.1). All non-secret identifiers. */
export interface AwsWifConfigV1 {
  assumeRoleArn: string;
  externalId: string; // the per-customer confused-deputy nonce enforced in the trust policy (non-secret)
  regions: string[];
}
/** GCP: the dual-audience WIF bind + the impersonated SA + the (often separate) billing-export ref (design §4.2). */
export interface GcpWifConfigV1 {
  wifProvider: string; // the provider resource name = the STS exchange target
  saEmail: string; // the least-priv SA the vendor principal impersonates
  stsAudience: string; // where a token can be exchanged (the provider resource name)
  oidcAudience: string; // the tenant-specific `aud` the vendor mints (DISTINCT from stsAudience — A2)
  billingExportRef?: { projectId: string; dataset: string; table: string } | null;
}
/** Azure: the scoped-SP identity from admin consent (design §4.3). The secret-less form is federated/cert. */
export interface AzureWifConfigV1 {
  spClientId: string;
  azureTenantId: string;
  // ── W1 (AUTH-ARCHITECTURE §4.1) — the runtime WIF descriptor. ADDITIVE / v1-compatible: every field below is
  //    OPTIONAL so an existing `{ spClientId, azureTenantId }` bind stays valid. ALL fields are NON-SECRET
  //    authorization identifiers (still NO credential at rest — A9); they let the runtime mint the RIGHT identity
  //    in the RIGHT tenant/cloud without a partial/wrong-tenant mint (§4.1). ──
  wif?: {
    homeAppObjectId: string; // the app registration / UAMI object that OWNS the federated credential
    servicePrincipalObjectId: string; // the customer-tenant SP object the least-priv RBAC is assigned to
    rbacScope: string; // the managed-RG resource id the least-priv role is assigned on
    cloud: 'public' | 'usgov' | 'china'; // sovereign-cloud audience/endpoint variant
    // Selects the mint path (§4.2): 'azure-uami' = TOPOLOGY (b), a customer-hosted UAMI with DIRECT RBAC (no FIC,
    // no token exchange); 'k8s-oidc' | 'external-oidc' = TOPOLOGY (a), the FIC / client-assertion exchange.
    assertionSource: 'azure-uami' | 'k8s-oidc' | 'external-oidc';
    // The FIC block — PRESENT for the client-assertion branch (k8s-oidc / external-oidc — topology a);
    // ABSENT for assertionSource='azure-uami' (topology b needs no FIC / {issuer,subject,audience}).
    federatedCredential?: {
      credentialName: string; // the FIC name on homeAppObjectId (for offboard / revoke)
      issuer: string; // the OIDC issuer of the runtime workload (NOT hard-coded "customer Entra" — §3a)
      subject: string; // the federated subject the runtime presents
      audience: string; // 'api://AzureADTokenExchange'
    };
    validation: { status: 'verified' | 'needs-attention'; lastExchangeAt?: string };
  };
}
export type WifConfigV1 =
  | { provider: 'aws'; aws: AwsWifConfigV1 }
  | { provider: 'gcp'; gcp: GcpWifConfigV1 }
  | { provider: 'azure'; azure: AzureWifConfigV1 };

// ── API request/response shapes (versioned, /v1) ────────────────────────────────────────────────────────────────

/** The cloud account the customer CLAIMS to onboard (cross-checked at completion against the applied install). */
export interface ExpectedAccountV1 {
  subscriptionId?: string; // Azure
  awsAccountId?: string; // AWS
  gcpProjectId?: string; // GCP
  region?: string;
  azureTenantId?: string; // REQUIRED for Azure — pinned into the bind → the A4 consent-callback tenant check
}

/** POST /v1/mt/onboarding/binds — START an onboarding (org-admin; CSRF; audited). */
export interface CreateBindV1 {
  provider: OnboardingProvider;
  requestedTier: OnboardingTier;
  expectedAccount: ExpectedAccountV1;
}

/** The per-cloud non-secret bind material returned to the customer to paste into the IaC (design §3.1). */
export type OnboardingBindMaterialV1 =
  | { provider: 'aws'; externalId: string } // the per-customer nonce for the StackSet trust-policy param (non-secret)
  | { provider: 'gcp'; stsAudience: string; oidcAudience: string } // the two distinct WIF audiences (§4.2)
  | { provider: 'azure'; entraConsentUrl: string; stateNonce: string }; // the admin-consent URL + anti-CSRF state

/** 201 — the started onboarding bind (design §3.1). NEVER carries a credential — binds are non-secret identifiers. */
export interface OnboardingBindV1 {
  v: 1;
  bindId: string;
  provider: OnboardingProvider;
  requestedTier: OnboardingTier;
  state: BindState;
  expiresAt: string; // ISO — a stale bind cannot complete (A3 replay-window close)
  bind: OnboardingBindMaterialV1;
}

/** A single resource the IaC will create — the dry-run preview line (design §3.1, read-only). */
export interface ResourcePreviewV1 {
  kind: string; // e.g. 'iam-role' | 'wif-pool' | 'scoped-sp' | 'custom-role' | 'event-channel-read'
  name: string;
  detail: string;
}

/** GET /v1/mt/onboarding/binds/:bindId/plan — the DRY-RUN preview, the security-reviewer artifact (read-only). */
export interface DryRunPlanV1 {
  v: 1;
  provider: OnboardingProvider;
  tier: OnboardingTier;
  form: IacForm;
  willCreate: ResourcePreviewV1[]; // NO mutation — a preview generated from the same template
  rolePolicyJson: unknown; // the least-priv role SHAPE — golden-pinned at build, string-confirmed GATE-B (§4, Q3)
  templateDownloadRef: string; // the signed IaC bundle to apply (design §4.4 — verify signature+digest before apply)
  guardrailNotes: string[]; // Azure Policy / AWS SCP / GCP org-policy caveats (§4.5)
}

/** POST …/complete — a DISCRIMINATED UNION on bind.provider; EXACTLY ONE arm matching bind.provider, else 422 (A13). */
export interface CompleteBindV1 {
  aws?: { assumeRoleArn: string }; // the role the StackSet created (vendor already holds the ExternalId)
  gcp?: { wifProvider: string; serviceAccountEmail: string; billingExportRef?: { projectId: string; dataset: string; table: string } | null };
  azure?: Record<string, never>; // azure completes via the consent callback (no body secret)
}

/** 200 — the registered, secret-less account (design §3.1). `source` is the credential family; NO secret returned. */
export interface OnboardedAccountV1 {
  v: 1;
  accountId: string;
  provider: OnboardingProvider;
  source: 'wif' | 'sp-cert' | 'sp-secret';
  grantedTier: OnboardingTier; // the tier ACTUALLY in effect (= requestedTier only when fully granted + accepted)
  accountState: 'verified' | 'needs-attention'; // 'needs-attention' = a partial install awaiting EXPLICIT acceptance
  capabilityFlags: CapabilityFlagsV1; // ungranted-tier flags stay FALSE until accepted
  permissionCheck: PermissionCheckResultV1;
  warnings: string[]; // e.g. the GCP shared-project isolation warning (A5d) — never discloses a counterparty org
}

/** POST …/grant — CHANGE the granted tier (graduated upgrade/downgrade OR accept a partial). org-admin; audited. */
export interface GrantTierV1 {
  tier: OnboardingTier;
}

/** POST …/offboard — de-register vendor-side + emit the uninstall plan (design §3.1, §4.5). */
export interface OffboardResultV1 {
  v: 1;
  uninstallTemplateRef: string;
  state: 'revoked';
}

// ── Versioned async events (in-process bus today; broker later — a deployment change, design §3.2 / §3.8) ─────────

export interface OnboardingBindCreatedEventV1 {
  v: 1;
  orgId: string;
  bindId: string;
  provider: OnboardingProvider;
  requestedTier: OnboardingTier;
  correlationId: string;
  at: string;
}
export interface OnboardingInstalledEventV1 {
  v: 1;
  orgId: string;
  bindId: string;
  provider: OnboardingProvider;
  accountId: string;
  correlationId: string;
  at: string;
}
export interface OnboardingVerifiedEventV1 {
  v: 1;
  orgId: string;
  accountId: string;
  grantedTier: OnboardingTier;
  permissionStatus: PermissionCheckStatus;
  correlationId: string;
  at: string;
}
export interface OnboardingGrantChangedEventV1 {
  v: 1;
  orgId: string;
  accountId: string;
  fromTier: OnboardingTier;
  toTier: OnboardingTier;
  correlationId: string;
  at: string;
}
export interface OnboardingRevokedEventV1 {
  v: 1;
  orgId: string;
  accountId: string;
  correlationId: string;
  at: string;
}
export type OnboardingEventV1 =
  | { type: 'onboarding.bind-created.v1'; payload: OnboardingBindCreatedEventV1 }
  | { type: 'onboarding.installed.v1'; payload: OnboardingInstalledEventV1 }
  | { type: 'onboarding.verified.v1'; payload: OnboardingVerifiedEventV1 }
  | { type: 'onboarding.grant-changed.v1'; payload: OnboardingGrantChangedEventV1 }
  | { type: 'onboarding.revoked.v1'; payload: OnboardingRevokedEventV1 };

// ── Cross-context provisioning seams (design §2.2) — M7 REQUESTS, M5/M6 OWN their stores ──────────────────────────
// These are the NARROW, versioned interfaces M7 calls so it NEVER reaches into another bounded context's store
// shape (§3.6). The Mongo/real impls live in M5/M6; M7's tests inject a mock. The integration stage binds the
// real M5/M6 adapters to these seam tokens.

/** M5-owned: register the per-account ingest endpoint for the activator tier (M5 owns the event_sources shape). */
export interface ProvisionEventSourceRequestV1 {
  orgId: string;
  accountId: string;
  provider: OnboardingProvider;
  authMode: string; // M5 owns the authMode material; M7 supplies the binding, never the secret format
}
export interface ProvisionEventSourceResultV1 {
  endpointId: string;
  ingestUrl: string;
}
export interface ProvisionEventSourcePort {
  provisionEventSource(req: ProvisionEventSourceRequestV1): Promise<ProvisionEventSourceResultV1>;
  /** Offboard: M5 disables its own event_sources row (M7 invokes; M5 mutates its store, §4.5). */
  disableEventSource(orgId: string, accountId: string): Promise<void>;
}

/** M6-owned: register the connector's signing key for the activator tier (M6 owns activator_keys). */
export interface RegisterActivatorKeyRequestV1 {
  orgId: string;
  accountId: string;
  publicKey: string;
}
export interface RegisterActivatorKeyResultV1 {
  kid: string;
  revocationEpoch: number;
}
export interface RegisterActivatorKeyPort {
  registerActivatorKey(req: RegisterActivatorKeyRequestV1): Promise<RegisterActivatorKeyResultV1>;
  /** Offboard: M6 bumps the activator_keys revocationEpoch (M7 invokes; M6 mutates its store, §4.5). */
  revokeActivatorKey(orgId: string, accountId: string): Promise<void>;
}
