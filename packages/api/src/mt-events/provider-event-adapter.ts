/**
 * The provider seam (design §3, M4 §3.6). The pipeline (auth, dedupe, reconcile, org-write) is provider-agnostic;
 * only the adapter that turns a raw provider batch into normalized events differs. The Azure adapter is REAL
 * (`azure-event-adapter.ts`); the AWS/GCP adapters are MOCKED seams — interface + a "not wired live" guard — per
 * `PLAN-SAAS M5.3`. They are present so the later wiring is mechanical, but they MUST NOT silently no-op (that would
 * hide a misroute); invoking one before it is wired throws loudly.
 */

/**
 * ONE provider event extracted + normalized from a delivery batch — the unit the classifier + reconciler consume.
 *
 * v2 CONTRACT (M5.3, design m4-aws §1 codex F1): the cloud-agnostic id fields are `boxResourceId`/`accountScopeId`
 * (the box the event concerns + the account/subscription it concerns). The Azure-named `vmAzureId`/`subscriptionId`
 * are the Azure REALIZATION, kept as back-compat aliases — EVERY adapter populates BOTH so an existing Azure consumer
 * that reads `vmAzureId` keeps working byte-for-byte. New/cross-cloud consumers read `boxResourceId`/`accountScopeId`
 * (or the `boxResourceIdOf`/`accountScopeIdOf` accessors below, which fall back to the v1 alias). This is the ADDITIVE,
 * Azure-back-compat step of the tracked v2 migration: introduce the generalized names + a compat shim now; the later
 * shim drop is a separate breaking wave (design §1 sequencing b/c).
 */
export interface NormalizedProviderEvent {
  providerEventId: string; // the provider's own event id (Event Grid `id` / Activity-Log eventDataId) — the dedupe seed
  /** v2 cloud-agnostic id of the box the event concerns (Azure ARM id | AWS instance ARN | GCP full-resource-name). */
  boxResourceId: string;
  /** v2 cloud-agnostic account/subscription the event concerns (Azure subscriptionId | AWS account | GCP project). */
  accountScopeId: string;
  /** @deprecated v1 Azure alias of `boxResourceId` — every adapter still populates it for back-compat (design F1). */
  vmAzureId: string; // the resource id the event concerns (Azure realization of boxResourceId)
  /** @deprecated v1 Azure alias of `accountScopeId` — every adapter still populates it for back-compat (design F1). */
  subscriptionId: string; // the subscription/account the event concerns (cross-checked vs the source binding)
  operation: string; // e.g. Microsoft.Compute/virtualMachines/deallocate/action
  status: string; // Succeeded | Failed | ...
  resourceHealthReason: string | null; // the Resource-Health / Scheduled-Events reason annotation, if any
  /** Separate bounded health fields for durable evidence; summary is descriptive text, never a cause reason. */
  resourceHealth?: { reason: string | null; reasonType: string | null; summary: string | null };
  /** Digest of the separate original health strings before bounding/sanitization; never a reason itself. */
  resourceHealthDigest?: string;
  callerAppId?: string | null; // the calling principal app id (resolved to callerKind later) — Azure-only, deprecated
  // Provider-NEUTRAL caller principal (design m4-gcp §3.1a — a DECIDED additive field, NOT an overload of callerAppId,
  // which would re-leak an Azure name into the cross-cloud contract). Azure fills it from appid/azp; GCP fills it from
  // the audit-log `principalEmail`. The classifier compares it to the bound account's tool identity (SP client id on
  // Azure, the least-priv SA email on GCP) to tell `tool-stopped` from `externally-stopped` without collapsing them.
  callerPrincipal?: string | null;
  eventTime: string; // ISO — the provider's event time (preserved for ordering, design §2.2 occurredAt)
  malformed?: boolean; // true = failed validation (missing id/subject) — recorded rejected, never processed
}

/**
 * Read the cloud-agnostic box id from a normalized event, falling back to the v1 Azure alias (`vmAzureId`) during the
 * compat-shim window so a consumer is correct whether the adapter populated the v2 field, the v1 alias, or both.
 */
export function boxResourceIdOf(ev: NormalizedProviderEvent): string {
  return ev.boxResourceId || ev.vmAzureId || '';
}

/** Read the cloud-agnostic account scope from a normalized event, falling back to the v1 alias (`subscriptionId`). */
export function accountScopeIdOf(ev: NormalizedProviderEvent): string {
  return ev.accountScopeId || ev.subscriptionId || '';
}

export interface ProviderEventAdapter {
  /** Normalize a raw provider batch body into N independent events (never throws on a hostile body). */
  normalizeBatch(rawBatch: unknown): NormalizedProviderEvent[];
  /** Return the endpoint-ownership validation code to echo if the batch is a subscription-validation handshake,
   *  else null (the provider-native validation, e.g. Event-Grid `SubscriptionValidationEvent`). Never fetches a URL. */
  extractValidationCode(rawBatch: unknown): string | null;
}

/** AWS EventBridge adapter — MOCKED seam (EC2 state-change + spot-interruption + rebalance). NOT wired live: both
 *  entry points throw loudly so a misrouted delivery can never be silently no-op'd or run through another provider. */
export class AwsEventAdapter implements ProviderEventAdapter {
  normalizeBatch(_rawBatch: unknown): NormalizedProviderEvent[] {
    throw new Error('AwsEventAdapter is not wired live (mocked seam — PLAN-SAAS M5.3, GATE-D)');
  }
  extractValidationCode(_rawBatch: unknown): string | null {
    throw new Error('AwsEventAdapter is not wired live (mocked seam — PLAN-SAAS M5.3, GATE-D)');
  }
}

/** GCP Audit-Logs→Pub/Sub adapter — MOCKED seam (compute.instances.preempted). NOT wired live (throws loudly). */
export class GcpEventAdapter implements ProviderEventAdapter {
  normalizeBatch(_rawBatch: unknown): NormalizedProviderEvent[] {
    throw new Error('GcpEventAdapter is not wired live (mocked seam — PLAN-SAAS M5.3, GATE-D)');
  }
  extractValidationCode(_rawBatch: unknown): string | null {
    throw new Error('GcpEventAdapter is not wired live (mocked seam — PLAN-SAAS M5.3, GATE-D)');
  }
}
