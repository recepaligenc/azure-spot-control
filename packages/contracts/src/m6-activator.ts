// M6 — Wake-on-request activator (data-plane) contracts. The ONE definition of the wake shapes both the API
// and the mock layer agree on (global §4.0 — bidirectional isolation via this shared, dependency-light module).
// Authority: design/track-b/m6-activator-DESIGN.md. Type-only; owned by neither api nor web/mock.
//
// §2.2 — the spot-failure classes are a SINGLE shared type defined ONCE here and reused verbatim by the store,
// the API, the events, the audit rows, and the UI — so a class can never silently degrade to generic `failed`.

/**
 * The ONE canonical spot-failure enum (design §2.2 / DOMAIN §4). Never collapsed: capacity ≠ quota ≠
 * price-too-low ≠ sku-region-unavailable — each needs a DIFFERENT operator action. Maps straight from
 * `azure-error.ts` `classifyAzureError` (identical strings). `failed` is reserved for a genuinely
 * unclassified ARM error (auth/network/not_found) — it is NOT a SpotBlockClass.
 */
export type SpotBlockClass = 'capacity' | 'quota' | 'spot_price_too_low' | 'sku_region_unavailable';

/**
 * Wake lifecycle state (design §2.2/§4.1). Orthogonal to `blockClass` — the class is NEVER folded into the
 * state (no `price_blocked`/`sku_blocked` variants). Active (in the §4.1 unique-active index, one open wake
 * per box): requested · pending_override · override_written · starting · blocked. Terminal (leave the active
 * set): ready · failed · expired · cleared.
 */
export type WakeState =
  | 'requested'
  | 'pending_override'
  | 'override_written'
  | 'starting'
  | 'ready'
  | 'blocked'
  | 'failed'
  | 'expired'
  | 'cleared';

/** The wake states that keep the wake OPEN (in the §4.1 unique-active index). `blocked` is OPEN (still retrying). */
export const ACTIVE_WAKE_STATES: readonly WakeState[] = [
  'requested',
  'pending_override',
  'override_written',
  'starting',
  'blocked',
];

/** The terminal wake states that leave the active set. */
export const TERMINAL_WAKE_STATES: readonly WakeState[] = ['ready', 'failed', 'expired', 'cleared'];

/**
 * The ingress / override-tag provenance enum (design §2.1) — used EVERYWHERE: the value of both
 * `wake_intents.source` and the override-meta `source` stamped on the box's Azure tag. There is no separate
 * `'wake'`/`'connector-local'` literal. `activator-local` = a wake the connector performed while the control
 * plane was unreachable (§4.2 offline local wake).
 */
export type WakeSource = 'activator' | 'activator-local' | 'ui' | 'api';

/** The class-specific operator action surfaced with a `blocked` wake (never a generic "start manually"). */
export const WAKE_OPERATOR_ACTION: Record<SpotBlockClass, string> = {
  capacity: 'wait/retry, or try another SKU or zone',
  quota: 'raise the vCPU/cores quota',
  spot_price_too_low: 'raise the max-price bid',
  sku_region_unavailable: 'change the SKU or region',
};

/**
 * The audit action string for a blocked wake — ONE row per canonical class (design §2/§2.2): never a single
 * `wake-capacity-blocked`. `wake-blocked:capacity` · `wake-blocked:quota` · `wake-blocked:spot_price_too_low`
 * · `wake-blocked:sku_region_unavailable`.
 */
export function wakeBlockedAuditAction(cls: SpotBlockClass): string {
  return `wake-blocked:${cls}`;
}

/** §3.1 — activator → control-plane wake ingress request body (the authenticated hot path). */
export interface WakeRequestV1 {
  host: string; // the canonical host the request arrived for — validated against the signed registry
  boxAzureIdHint?: string; // OPTIONAL + advisory only — host→box is resolved server-side from the binding
  registryVersion: number; // the signed-registry snapshot the activator used (staleness check)
  probe: { backendUp: boolean; lastProbeMs: number }; // the activator's own health-gate observation
}

/** §3.1 — wake ingress result (returned to the activator AND polled by the org UI status endpoint). */
export interface WakeResultV1 {
  state: WakeState;
  blockClass?: SpotBlockClass; // present iff state === 'blocked' (DISTINCT, never collapsed)
  operatorAction?: string; // the class-specific action (WAKE_OPERATOR_ACTION) when blocked
  box: { azureId: string; powerState: string }; // matches the contracts-index SafeVm.powerState (string)
  retryAfterSec: number; // interstitial auto-refresh hint
  correlationId: string;
  reason: string; // human-safe, sanitized (safeAzureMessage) — never raw Azure/credential detail
  joinedRequestCount?: number; // when this request joined an in-flight wake (dedupe)
}

/** §3.3 — versioned async events (in-process bus today; broker later — a deployment change, not a rewrite). */
export interface WakeRequestedEventV1 {
  orgId: string;
  accountId: string;
  boxAzureId: string;
  host: string;
  dedupeKey: string;
  source: WakeSource;
  correlationId: string;
  at: string;
}
export interface WakeDedupedEventV1 {
  orgId: string;
  boxAzureId: string;
  dedupeKey: string;
  joinedRequestCount: number;
  correlationId: string;
  at: string;
}
export interface WakeStartedEventV1 {
  orgId: string;
  boxAzureId: string;
  correlationId: string;
  at: string;
}
export interface WakeReadyEventV1 {
  orgId: string;
  boxAzureId: string;
  correlationId: string;
  at: string;
}
export interface WakeBlockedEventV1 {
  orgId: string;
  boxAzureId: string;
  class: SpotBlockClass; // identical string to WakeResultV1.blockClass (one source)
  correlationId: string;
  at: string;
}
export interface WakeExpiredEventV1 {
  orgId: string;
  boxAzureId: string;
  reason: 'idle' | 'ttl';
  correlationId: string;
  at: string;
}

/**
 * §7 — the `/mt/connector` trust panel view. Honest labels (§7 / §1.8): a not-yet-deployed appliance shows a
 * candid `not deployed`/`awaiting connector`, NEVER a fabricated "healthy". The credential/account + reconcile
 * worker rows are real now.
 */
// §7.1 rows. `role` = credential/account health (secret-expiry — NOT a least-priv role proof, codex §11.1);
// `worker` = the reconcile worker's live progress (mt-reconcile getStatus, §3.7 "which component, why").
export type ConnectorComponentKind = 'connector' | 'activator' | 'agent' | 'event-pipeline' | 'role' | 'worker';
export type ConnectorComponentStatus = 'healthy' | 'degraded' | 'down' | 'not-deployed' | 'unknown';
export interface ConnectorComponentHealthV1 {
  kind: ConnectorComponentKind;
  status: ConnectorComponentStatus;
  detail: string; // honest, human-safe summary (sanitized — no secrets, no cross-org names)
}
export interface MtConnectorHealthV1 {
  components: ConnectorComponentHealthV1[];
  asOf: string;
}
