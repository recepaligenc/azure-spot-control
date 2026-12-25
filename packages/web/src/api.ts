import type { CompleteLandedAttemptResultV1 } from '@idlezero/contracts';
import type { RefundHoldReviewV1, RefundReviewRequestV1, RefundDecisionPreviewV1, RefundDecisionConfirmV1, RefundOutsideAttestationV1 } from '@idlezero/contracts';
import type { CloudConnectionInput, CloudConnectionV1, CloudInventoryV1, CloudReadinessV1, CloudSetupArtifactV1, GcpSigningKeyMetadataV1, GcpSigningKeyVerifyV1 } from '@idlezero/contracts';
import type { AzureInteractiveConnectionV1, AzureInteractiveVmV1, AzureInteractivePowerResultV1 } from '@idlezero/contracts';
import type { SizePriceListV1, EvictionHistory, QuotaIncreaseResult, SystemHealth, VmPlan } from '@idlezero/contracts';
import type {
  EventSourceView, EventDeliveryPageV1, EventSourcePrereqV1, CreateEventSourceRequestV1, EventSourceCreatedV1,
} from '@idlezero/contracts';
import type { ExpressConnectAttemptV1, DiscoveryResultV1, MtConnectorHealthV1 } from '@idlezero/contracts';
import type { OwnershipOperationViewV1, OwnershipReceiptV1, ReleaseResponseV1 } from '@idlezero/contracts';
import type { SshKeyListV1, SavedSshKeyV1, SaveSshKeyRequestV1, SshVerifyChallengeV1, BoxSshKeysV1 } from '@idlezero/contracts';
import type { DiscoveredVmV1, ObservationScopeV1, ObservedCostV1, ObservedVmListV1, ObservedVmV1 } from '@idlezero/contracts';
import type { VmSizeCatalogV1, SelectedSizePriceV1, RegionListV1 } from '@idlezero/contracts';
import type { ProjectBudgets, ScopedBudget } from '@idlezero/contracts';
import type { CapabilityStatusV1, ToggleableCapabilityKey } from '@idlezero/contracts';
import type {
  BoxOperationV1, ConfirmKeptDiskDeleteGoneResultV1, DeleteBoxInputV1, DeleteKeptDiskInputV1, DeleteKeptDiskResultV1, KeptDiskStatusV1, KeptDisksViewV1,
  ReleaseKeptDiskHoldResultV1,
} from '@idlezero/contracts';
import type {
  AssistantAskRequestV1, AssistantAskResponseV1, AssistantSettingsV1, AssistantStatusV1, AssistantThreadSummaryV1, AssistantThreadV1,
} from '@idlezero/contracts';
import type {
  BoxTemplateV1, CreateAttemptLeftoverV1, CreateAttemptStatusResolvedV1, CreateBoxTemplateRequestV1,
  MarkAttemptCheckedResultV1, RenameBoxTemplateRequestV1,
} from '@idlezero/contracts';
// Thin fetch wrapper. Same-origin (Caddy serves UI + proxies /api), so the
// session cookie rides along automatically. Handles the double-submit CSRF
// contract and 401 (session expiry) centrally so no call site can forget them.

/** The 402 PLAN_LIMIT payload the server attaches (billing/entitlement.service planLimitError) — drives upgrade prompts. */
export interface PlanLimitInfo {
  resource: 'servers' | 'users' | string;
  limit: number | null;
  current: number | null;
  upgradeTo: string | null; // the smallest tier that would fit — null when even the top tier wouldn't
}

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    public code?: string,
    public retryAfterSec?: number,
    public planLimit?: PlanLimitInfo,
    /**
     * The structured error body as the server sent it (REQ-BOX-TEMPLATE): the create journal reads `attempt: 'none'`
     * (a rejection before any reservation) and the attempt-state extras (`leftovers`, `boxId`) from it. Absent when the
     * response carried no JSON object. Never shown to the user as is.
     */
    public body?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

interface ErrorBody {
  message?: string | string[];
  error?: string;
  code?: string;
  retryAfterSec?: number;
  // PLAN_LIMIT extras (402) — see PlanLimitInfo
  resource?: string;
  limit?: number;
  current?: number;
  upgradeTo?: string | null;
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

let csrfToken: string | null = null;
let unauthorizedHandler: (() => void) | null = null;

/** Register a callback invoked whenever the API returns 401 (session expired). */
export function setUnauthorizedHandler(fn: () => void): void {
  unauthorizedHandler = fn;
}

/** For tests: reset the cached CSRF token. */
export function _resetCsrf(): void {
  csrfToken = null;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined; // non-JSON error page etc. — don't throw on parse
  }
}

function messageOf(body: ErrorBody | undefined, fallback: string): string {
  const m = body?.message ?? body?.error;
  if (Array.isArray(m)) return m.join(', ');
  return typeof m === 'string' && m ? m : fallback;
}

// Deployment auth mode: under a GATEWAY (Keycloak BFF), mutating /api calls must carry the GATEWAY's csrf
// token (/session/csrf, shape { token }) — the legacy /api/auth/csrf pair belongs to the in-api session.
// Split-domain deployments (owner rule 2026-07-07): the gateway lives on its OWN origin; every /api + /session
// call is prefixed with it and sent WITH credentials (the BFF cookie is same-SITE). Empty = same-origin (default).
const GATEWAY_ORIGIN: string = (import.meta.env?.VITE_GATEWAY_ORIGIN as string | undefined)?.replace(/\/$/, '') ?? '';
/**
 * True when this bundle was BUILT to sign in through a gateway (VITE_GATEWAY_ORIGIN set — docker-compose passes it to
 * the web image). Users then live in Keycloak only, so a failed gateway probe means "the sign-in service cannot be
 * reached from here", never "use the local form" (UI-F-004). A build without it is a no-gateway (dev/mock) build.
 */
export const GATEWAY_BUILD: boolean = GATEWAY_ORIGIN !== '';
export function notificationStreamUrl(cursor?: string): string {
  return `${GATEWAY_ORIGIN}/api/mt/notifications/stream${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`;
}

let gatewayMode = false;
export function setGatewayMode(on: boolean): void {
  gatewayMode = on;
  csrfToken = null; // the two modes use different cookie/token pairs — never reuse across modes
}

async function fetchCsrfToken(): Promise<string> {
  if (gatewayMode) {
    const res = await fetch(`${GATEWAY_ORIGIN}/session/csrf`, { credentials: 'include' });
    const body = (parseJson(await res.text()) ?? {}) as { token?: string };
    csrfToken = body.token ?? '';
    return csrfToken;
  }
  const res = await fetch(`${GATEWAY_ORIGIN}/api/auth/csrf`, { credentials: 'include' });
  const body = (parseJson(await res.text()) ?? {}) as { csrfToken?: string };
  csrfToken = body.csrfToken ?? '';
  return csrfToken;
}

/** ── Gateway BFF (/session/*) — design/ARCH-GATEWAY-KEYCLOAK.md §3.1 ─────────────────────────────────────
 * These endpoints live on the API GATEWAY (not under /api), exist only when the deployment runs the gateway
 * profile, and use the gateway's OWN csrf cookie/token pair. All failure-safe: a deployment without the
 * gateway simply 404s the probe and the SPA stays on local login. */
export interface GatewaySession {
  userId: string;
  email?: string;
  displayName?: string;
  /** Keycloak `preferred_username` — a human handle to show instead of the opaque userId (display-only). */
  username?: string;
  activeOrgId?: string;
  role?: string;
}

/** Is a gateway fronting this deployment? (/session/csrf answers even unauthenticated.) */
export async function gatewayAvailable(): Promise<boolean> {
  try {
    const res = await fetch(`${GATEWAY_ORIGIN}/session/csrf`, { credentials: 'include' });
    if (!res.ok) return false;
    const body: unknown = await res.json();
    // A SPA fallback can return index.html with 200 on an unknown /session path.
    // Only the actual gateway CSRF contract enables the gateway-only login screen.
    return !!body && typeof body === 'object' && typeof (body as { token?: unknown }).token === 'string' && (body as { token: string }).token.length > 0;
  } catch {
    return false;
  }
}

/** The gateway BFF session, or null when none (401) / no gateway (404/network). */
export async function gatewaySession(): Promise<GatewaySession | null> {
  try {
    const res = await fetch(`${GATEWAY_ORIGIN}/session/me`, { credentials: 'include' });
    if (!res.ok) return null;
    return (await res.json()) as GatewaySession;
  } catch {
    return null;
  }
}

/** Start the OIDC login — a full-page navigation to the gateway (Keycloak renders the login UI). */
export function gatewayLogin(): void {
  window.location.assign(`${GATEWAY_ORIGIN}/session/login`);
}

/**
 * End the BFF session; navigates to the IdP end-session URL when the gateway returns one.
 * THROWS when the server-side logout did not succeed (bad CSRF, 5xx, network) — the caller MUST NOT clear the
 * local "signed-in" state on a throw, because the auth COOKIE is still valid and a refresh would restore the
 * session (a false "signed out" on a shared device is a real risk). Only a 2xx here means the session is gone.
 */
export async function gatewayLogout(): Promise<void> {
  const csrfRes = await fetch(`${GATEWAY_ORIGIN}/session/csrf`, { credentials: 'include' });
  const token = ((await csrfRes.json().catch(() => ({}))) as { token?: string }).token ?? '';
  const res = await fetch(`${GATEWAY_ORIGIN}/session/logout`, {
    method: 'POST',
    credentials: 'include',
    headers: { 'x-csrf-token': token },
  });
  if (!res.ok) throw new Error(`logout failed: ${res.status}`);
  const body = (await res.json().catch(() => ({}))) as { endSessionUrl?: string | null };
  if (body.endSessionUrl) window.location.assign(body.endSessionUrl);
}

/**
 * The one place that talks to the server: headers, CSRF, the rotate-and-retry, and the 401 hand-off.
 *
 * It is split out from `request` so a NON-JSON response can share every one of those behaviours. The export
 * route sends CSV, and a second fetch path written beside this one would be the copy that quietly stops
 * rotating the CSRF token or stops signalling 401 the first time either is corrected (§1.1, §1.4).
 */
async function sendRequest(path: string, init: RequestInit = {}): Promise<Response> {
  const method = (init.method ?? 'GET').toUpperCase();
  const mutating = !SAFE_METHODS.has(method);

  const doFetch = async (): Promise<Response> => {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...(init.headers as Record<string, string>),
    };
    if (mutating) {
      if (!csrfToken) await fetchCsrfToken();
      headers['x-csrf-token'] = csrfToken ?? '';
    }
    return fetch(`${GATEWAY_ORIGIN}/api${path}`, { credentials: 'include', ...init, headers });
  };

  let res = await doFetch();

  // CSRF token rotates with the session; refresh once and retry on a 403.
  if (res.status === 403 && mutating) {
    await fetchCsrfToken();
    res = await doFetch();
  }

  if (res.status === 401) {
    unauthorizedHandler?.();
  }
  return res;
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await sendRequest(path, init);
  const text = await res.text();
  const body = text ? parseJson(text) : undefined;
  if (!res.ok) throwForStatus(res, body);
  return body as T;
}

/**
 * A response whose body is NOT json — today the observability export, which serves CSV.
 *
 * Failures still arrive as a json error envelope, so the error path is the SAME function `request` uses; only
 * the success path differs. `rowCount` comes from the server's own `X-Row-Count` header rather than being
 * counted here, so an empty export and a failed one can be told apart.
 */
async function requestText(path: string, init: RequestInit = {}): Promise<{ body: string; contentType: string; rowCount: number | null }> {
  const res = await sendRequest(path, init);
  const text = await res.text();
  if (!res.ok) throwForStatus(res, text ? parseJson(text) : undefined);
  const header = res.headers.get('X-Row-Count');
  const n = header == null ? NaN : Number(header);
  return {
    body: text,
    contentType: res.headers.get('Content-Type') ?? 'application/octet-stream',
    // A missing or unparseable header is `null` — "not stated", never 0, which would read as "nothing to export".
    rowCount: Number.isFinite(n) && n >= 0 ? n : null,
  };
}

function throwForStatus(res: Response, body: unknown): never {
  const eb = body as ErrorBody | undefined;
  // A 402 PLAN_LIMIT carries limit/current/upgradeTo — keep them so the UI can render an
  // upgrade affordance instead of a dead error (§9.2: a plan-forbidden action is never a dead button).
  // Boundary-validated (§5.1): the payload must ride an actual 402 and its fields must have the right
  // shapes — a proxy 500 echoing the code, or garbage field types, stays a generic error (no planLimit).
  const nonNegNum = (x: unknown): number | null => (typeof x === 'number' && Number.isFinite(x) && x >= 0 ? x : null);
  const planLimit: PlanLimitInfo | undefined = res.status === 402 && eb?.code === 'PLAN_LIMIT'
    ? {
        resource: typeof eb.resource === 'string' ? eb.resource : 'unknown',
        limit: nonNegNum(eb.limit),
        current: nonNegNum(eb.current),
        upgradeTo: typeof eb.upgradeTo === 'string' ? eb.upgradeTo : null,
      }
    : undefined;
  const structured = body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : undefined;
  throw new ApiError(res.status, messageOf(eb, res.statusText), eb?.code, eb?.retryAfterSec, planLimit, structured);
}

// ---- types — the shared API contracts live in @idlezero/contracts and are re-exported
// here, so existing call sites keep importing them from '../api' (bidirectional
// isolation, §4.0: the mock layer imports the SAME contracts, never this app's code).
export type * from '@idlezero/contracts';
import { currentMtdRange } from './lib/mtdRange';
import type {
  Health,
  Me,
  CostTrend,
  CostHistory,
  CostForecast,
  PlacementAdvice,
  UnmanagedReportV1,
  AdoptVmInputV2,
  ProvisionPolicy,
  User,
  VmNetwork,
  VmSnapshot,
  VmDisk,
  AlertsView,
  CreateBindV1,
  OnboardingBindV1,
  DryRunPlanV1,
  CompleteBindV1,
  OnboardedAccountV1,
  GrantTierV1,
  PermissionCheckResultV1,
  OffboardResultV1,
  // M9 idle / workload (per-box detail)
  VmIdleStatus,
  VmIdlePolicyView,
  PutVmIdlePolicy,
  PutVmWorkload,
  KeepAwakeRequest,
  KeepAwakeResult,
  WorkloadType,
  // M10 access modes (per-box detail)
  AccessViewV1,
  SetAccessModeInputV1,
  // M12 create box
  CreateBoxRequestV1,
  CostEstimateRequestV1,
  CostEstimateResultV1,
  BoxEnvironmentV1,
  CreateBoxResponseExtrasV1,
} from '@idlezero/contracts';

export type PlanTier = 'free' | 'standard' | 'professional' | 'enterprise';
export interface BillingMe {
  planTier: PlanTier;
  status: string;
  // The domain uses Infinity for the enterprise tier's ceilings; JSON has no Infinity, so on the
  // WIRE an unlimited ceiling arrives as null — treat null as "no cap", never as 0.
  entitlement: { maxServers: number | null; maxUsers: number | null };
  canGrow: boolean;
  reason: string;
  usage: { users: number; servers: number };
}
export interface OrgMember {
  userId: string;
  role: string;
}
/** The org-scoped VM projection returned by the multi-tenant `mt-*` routes (SafeVm) — a subset of `Vm`,
 *  used during the rank-3 UI migration. Kept local (not in @idlezero/contracts) until the migration settles. */
/**
 * One row of a box's TIMELINE — the org's own audit rows for this VM, newest first.
 *
 * `actorName` is the display name where the id resolves to a user, and null otherwise. Null is a real answer:
 * the actor may be a removed user, or may never have been one — `system:reconcile` and `system:access-watch`
 * are the platform acting on its own. The screen shows the recorded id in that case rather than inventing a name.
 */
export interface MtVmAuditEntry { stopCause?: import('@idlezero/contracts').StopCauseProvenance;
  id: string;
  actorUserId: string;
  actorName: string | null;
  action: string;
  detail: string | null;
  createdAt: string; // ISO
}

export interface MtVm {
  stopCauseMarker?: import('@idlezero/contracts').StopCauseMarker;
  id: string;
  azureId: string;
  /** The org account this box is reached through (lets an account's removal say how many boxes it takes). */
  accountId: string;
  name: string;
  region: string;
  size: string;
  priority: string;
  powerState: string;
  desiredState: string | null;
  project: string | null;
  // Spot failure states kept DISTINCT (DOMAIN §4 — eviction ≠ capacity ≠ quota ≠ price-too-low ≠ sku-unavailable).
  // Now populated live by the backend SafeVm projection (mt-vms toSafe), in addition to the mock.
  capacityBlocked?: boolean;
  quotaBlocked?: boolean;
  evictedAt?: string | null;
  maxPrice?: number | null; // spot bid ceiling (-1 = up to on-demand)
  lastStartError?: string | null; // the DISTINCT block class: capacity | quota | spot_price_too_low | sku_region_unavailable
  startBlockReason?: string | null; // operator action for that class (raise quota / raise max-price / change SKU…)
  startAcceptedAt?: string | null; // Azure accepted a start and the box has not been observed running yet (absent otherwise)
  priorStartError?: string | null; // the failure class still on record while startAcceptedAt is set — a 'previous failure', not a current block
  spotStartFailures?: number;
  quarantinedAt?: string | null;
  quarantineReason?: string | null; // why the VM was quarantined (tag-drift, not-found, unknown)
  // M9 workload type (operator-set, authoritative) — surfaced on the list so the Boxes "Type" column has real data.
  workload?: WorkloadType;
  // UI-P1-003 wave 6: the purpose chosen in the create wizard (real toSafe projects it; absent on a box created without one).
  environment?: BoxEnvironmentV1;
  // Cost-honest per-box hourly rates (DOMAIN §3 — a down box is NEVER free):
  //  - computeRatePerHr: the spot compute $/hr while RUNNING; null = rate unknown → show "—", NEVER $0.
  //  - idleRatePerHr: the disk + public IP $/hr that keeps billing while the box is DOWN — never $0/free.
  computeRatePerHr?: number | null;
  idleRatePerHr?: number | null;
  rateCurrency?: string;
  // W3 (design 2026-07-19): per-assigned-SSH-key installed verdicts (advisory; comparison only, evidence-fresh).
  sshKeys?: BoxSshKeysV1;
  /** LIFE-1 W6: a delete of this box is in flight (the row carries the delete fence). Absent = no fence. */
  deleting?: true;
  /** LIFE-1 W6: zones the box is pinned to ([] = regional). Absent = not read yet — never assumed regional. */
  zones?: string[];
  // Backoff state (S6 safety, operator visibility): whether the VM is in exponential backoff and when to retry.
  backoffActive?: boolean; // true when inside the backoff window (start should be skipped this tick)
  nextRetryAt?: string | null; // ISO — when the backoff window expires; null when not in backoff
  retryCount?: number; // the number of consecutive failed starts (mirrors spotStartFailures for API clarity)
  // REQ-BOX-TEMPLATE (design §3.1, additive, all optional): the identity of the create that made this row.
  createRequestId?: string; // the journaled create id the box was made with
  fromTemplate?: { templateId: string; versionId: string }; // the template version the create was prefilled from
  /** A create that did not end cleanly: parts may be left in Azure (`compensation-unresolved`) or a requested part is not confirmed (`landed-incomplete`). */
  createState?: 'compensation-unresolved' | 'landed-incomplete';
  createLeftovers?: CreateAttemptLeftoverV1[]; // the exact parts, by id
  /**
   * OWNERSHIP OPERATION (design §13, AC12; additive, DETAIL read only): an unfinished adopt / release / re-adopt of THIS box.
   * Absent when none is unfinished — and absent on list rows, which never carry it.
   */
  ownershipOperation?: OwnershipOperationViewV1;
}
// ── Per-box detail view shapes (M9 idle / workload + M10 access + schedule). The idle/access shapes are the
// shared @idlezero/contracts DTOs (VmIdleStatus / VmIdlePolicyView / AccessViewV1 / KeepAwakeResult — re-exported
// above via `export type * from '@idlezero/contracts'`); the mock serves them FAITHFULLY so the seam-swap to the
// real /mt/idle/* + /v1/mt/vms/:id/access* routes is mechanical. Only the per-box schedule view (which the
// legacy single-tenant client carries as part of `Vm`) is declared locally for the mt projection. ──
export interface MtVmSchedule {
  enabled: boolean;
  openUk: string | null;
  closeUk: string | null;
  days: number[]; // ISO 1..7 (1=Mon..7=Sun) — canonical backend encoding
  tz: string; // the IANA/label tz the window is expressed in (UTC in the mock)
  /** The window's next open or close as an instant; null when the schedule is off (additive, 2026-09-22). */
  nextTransition?: { kind: 'open' | 'close'; atIso: string } | null;
}
export interface MtEvictionRow { sku: string; region: string; evictions: number; advisory: string }
/** Spot advisory summary — evictions, capacity-blocks and quota-blocks kept DISTINCT (DOMAIN §4). */
export interface MtEviction { evictions30d: number; capacityBlockedNow: number; quotaBlockedNow: number; perSku: MtEvictionRow[];
  causeCoverage?: import('@idlezero/contracts').StopCauseSummary | { provenance: 'legacy' } }
// `vmId`/`vmName` (UI-F-010, additive, optional): the machine a machine event is about, set by the server feed — the
// platform machine id while the machine is mirrored, and its name (the Azure name for one no longer mirrored). Absent on an
// organisation notice and on data from a server that predates the field.
export interface MtNotification { stopCause?: import('@idlezero/contracts').StopCauseProvenance; id: string; kind: 'eviction' | 'idle' | 'budget' | 'health' | 'cost'; text: string; at: string;
  vmId?: string; vmName?: string }
// Matches the REAL org activity feed (GET /mt/activity, MtSaasFeedModule → audit rows adapted to actor/action/target).
export interface MtActivityEntry { id: string; at: string; actor: string; action: string; target: string }
// `tier` is the human display label ('power + wake'); `currentTier` is the STRUCTURED grant the manage UI compares
// against to offer only strictly-higher upgrades (no accidental downgrade — codex F2). Optional: an older row omits it.
export interface MtAccount { id: string; cloud: 'azure' | 'aws' | 'gcp'; name: string; identity: string; health: 'healthy' | 'degraded' | 'down'; healthDetail: string; tier: string; currentTier?: 'readonly' | 'power' | 'activator';
  // The CREDENTIAL MODEL (which mechanism authenticates this account). Drives the Identity-column label + the
  // source-aware Manage panel (SP → recheck/remove; WIF → grant/offboard). Optional for backward-compat with rows
  // that predate the reshape; the mock + the SP-create path always set it. See design/CONNECT-WIZARD-CREDENTIAL-MODELS.md.
  source?: 'sp-secret' | 'sp-cert' | 'wif' | 'express-app';
  // The account's subscription id (real API rows carry it) — shown/pre-filled by the Manage → Edit form.
  subscriptionId?: string;
  /** Which name set this connection writes on the cloud side; absent or null = not known. */
  nameGeneration?: import('@idlezero/contracts').NameGeneration | null;
  /** Directory routing hint only; Microsoft must authorize the current user's access separately. */
  azureTenantId?: string | null;
  // The SP application (client) id — non-secret; pre-fills the verify panel's cost-grant az command. Null for WIF.
  clientId?: string | null;
  // "cost unavailable on this subscription type" acknowledged (unauthorized only — PERMISSIONS-AT-CONNECT §4).
  costAcknowledgedAt?: string | null;
  /** Operator-declared (not live-provable) grants — D5R/D6R; rendered as "declared", never a verified ✓. */
  declaredGrants?: { networkContributor?: string | null; monitoringReader?: string | null };
  // The TYPED health category (the real API's MtAccountHealthStatus) — drives the Fix wizard's Diagnose step
  // (which failing state maps to which wizard entry step). Display `health`/`healthDetail` stay presentation-only.
  healthStatus?: 'ok' | 'token-error' | 'role-blocked' | 'cost-blocked' | 'secret-expired' | 'secret-expiring' | 'unchecked';
  // The wizard Step-5 scope choice (stored server-side): the granted RG, or null = subscription-wide.
  scopeRg?: string | null;
  // Probe markers (verify checks 1+2 — "signs in but 403" surfaced distinctly; wizard-v2 Round-3).
  lastTokenOkAt?: string | null;
  lastRoleOkAt?: string | null;
  lastRoleError?: string | null;
  lastRoleBoxCount?: number | null;
  // Cost-access markers (verify check 3 — OPTIONAL: absence degrades cost to a disclosed reason).
  lastCostOkAt?: string | null;
  lastCostError?: string | null;
  /** Provider retry deadline; retained until a real cost probe replaces this evidence. */
  lastCostRetryAt?: string | null;
  // STRUCTURED cost-failure category (re-audit F1): the hint gates on this, never on the wording.
  lastCostErrorCategory?: 'forbidden' | 'unauthorized' | 'transient' | null;
  // Monitoring-access markers (verify check 4, A5 — a zero-VM-safe Activity-Log probe). A live ok upgrades the
  // Monitoring grant badge from "declared" to proven; failure categories mirror cost.
  lastMonitoringOkAt?: string | null;
  lastMonitoringError?: string | null;
  lastMonitoringErrorCategory?: 'forbidden' | 'unauthorized' | 'transient' | null;
  /** GRANT-1 W4: present ONLY on express accounts — which permission manifest it holds and its provider readiness. */
  express?: import('@idlezero/contracts').MtAccountExpressStatusV1;
}
// The REAL /mt/accounts row (the API's SafeMtAccount): STRUCTURED health + no display fields. The mock returns the
// display row (MtAccount) directly, so the projection below normalizes BOTH shapes — before it existed the Manage
// screen rendered `cloud: undefined` and an empty healthDetail on real accounts (the disclosed bucket-C projection).
interface SafeMtAccountRow {
  id: string; name: string; subscriptionId: string; source: 'wif' | 'sp-cert' | 'sp-secret' | 'express-app'; isDefault: boolean;
  createdAt: string; lastTokenOkAt: string | null; lastError: string | null;
  nameGeneration?: import('@idlezero/contracts').NameGeneration | null;
  azureTenantId?: string | null;
  scopeRg?: string | null; lastRoleOkAt?: string | null; lastRoleError?: string | null; lastRoleBoxCount?: number | null;
  lastCostOkAt?: string | null; lastCostError?: string | null; lastCostErrorCategory?: 'forbidden' | 'unauthorized' | 'transient' | null;
  lastCostRetryAt?: string | null;
  lastMonitoringOkAt?: string | null; lastMonitoringError?: string | null; lastMonitoringErrorCategory?: 'forbidden' | 'unauthorized' | 'transient' | null;
  costAcknowledgedAt?: string | null;
  declaredGrants?: { networkContributor?: string | null; monitoringReader?: string | null };
  clientId?: string | null;
  express?: import('@idlezero/contracts').MtAccountExpressStatusV1;
  health: { status: 'ok' | 'token-error' | 'role-blocked' | 'cost-blocked' | 'secret-expired' | 'secret-expiring' | 'unchecked'; detail: string; secretDaysLeft: number | null };
}
const ACCOUNT_IDENTITY: Record<SafeMtAccountRow['source'], string> = {
  'sp-cert': 'SP · certificate (vaulted)', 'sp-secret': 'SP · client secret (vaulted)', wif: 'Federated (secret-less)', 'express-app': 'Express application',
};
// unchecked/expiring → degraded (yellow, actionable "Fix"); token-error/expired/role-blocked → down (the account
// cannot do its job — role-blocked signs in but cannot see/manage a single VM, the exact worker-403 incident).
const ACCOUNT_HEALTH_DISPLAY: Record<SafeMtAccountRow['health']['status'], MtAccount['health']> = {
  ok: 'healthy', unchecked: 'degraded', 'secret-expiring': 'degraded', 'token-error': 'down', 'secret-expired': 'down',
  'role-blocked': 'down',
  // D4: untracked spend = ATTENTION (degraded) — the account still manages VMs, never 'down'.
  'cost-blocked': 'degraded',
};
function toAccountRow(row: MtAccount | SafeMtAccountRow): MtAccount {
  if (typeof row.health !== 'object' || row.health === null) return row as MtAccount; // already the display shape (mock)
  const r = row as SafeMtAccountRow;
  return {
    id: r.id, cloud: 'azure', name: r.name, subscriptionId: r.subscriptionId,
    azureTenantId: r.azureTenantId ?? null,
    nameGeneration: r.nameGeneration ?? null,
    identity: ACCOUNT_IDENTITY[r.source] ?? r.source,
    health: ACCOUNT_HEALTH_DISPLAY[r.health.status] ?? 'degraded',
    healthStatus: r.health.status,
    healthDetail: r.health.detail,
    scopeRg: r.scopeRg ?? null,
    lastTokenOkAt: r.lastTokenOkAt ?? null,
    lastRoleOkAt: r.lastRoleOkAt ?? null, lastRoleError: r.lastRoleError ?? null, lastRoleBoxCount: r.lastRoleBoxCount ?? null,
    lastCostOkAt: r.lastCostOkAt ?? null, lastCostError: r.lastCostError ?? null,
    lastCostErrorCategory: r.lastCostErrorCategory ?? null,
    lastCostRetryAt: r.lastCostRetryAt ?? null,
    lastMonitoringOkAt: r.lastMonitoringOkAt ?? null, lastMonitoringError: r.lastMonitoringError ?? null,
    lastMonitoringErrorCategory: r.lastMonitoringErrorCategory ?? null,
    costAcknowledgedAt: r.costAcknowledgedAt ?? null,
    declaredGrants: r.declaredGrants ?? { networkContributor: null, monitoringReader: null },
    clientId: r.clientId ?? null,
    // An SP registration has NO verified access tier (tier is the WIF/onboarding grant concept) — show an honest
    // "—" rather than fabricating "read-only"; `currentTier` stays undefined so the upgrade panel fails closed.
    tier: '—',
    source: r.source,
    ...(r.express ? { express: r.express } : {}),
  };
}
/** Cost summary — billed lags, recent days are a GAP not $0; idle = disk + public IP (compute off) — never "free" (DOMAIN §3). */
// `MtCost` is imported from @idlezero/contracts — it used to be re-declared here and had already drifted from the
// API's copy (see the contracts declaration). One shape, one home.
import type { MtCost } from '@idlezero/contracts';
export type { MtCost };
export type { EventSourceView, EventDeliveryPageV1, EventDeliveryRowV1, EventSourcePrereqV1, CreateEventSourceRequestV1, EventSourceCreatedV1 } from '@idlezero/contracts';
// `comparable=false` (estimate undercount or cross-currency) ⇒ the UI must NOT show a confident over/under verdict
// (cost gate). `unbudgeted` marks a spend row with no target (untagged 'Unallocated' or an un-budgeted project) so it
// renders as spend-without-verdict, never "0% · OK".
export interface MtBudgetRow { scope: string; budgetUsd: number; spentUsd: number; thresholdPct: number; currency: string; spentBasis?: 'estimate' | 'billed'; comparable?: boolean; currencyMismatch?: boolean; unbudgeted?: boolean }
/**
 * GET /mt/budget — the ORGANISATION-WIDE budget and this month's spend against it (MtBudgetService.get; the API's
 * `BudgetView`, which lives outside @idlezero/contracts). `target` 0 = no org budget set. `spent` is billed when
 * `spentBasis` is 'billed', otherwise the compute + disk + IP estimate that leaves network out. `comparable` is true only
 * for a complete billed spend in the budget's currency — anything else gets no over/under verdict (DOMAIN §3).
 */
export interface MtOrgBudget {
  target: number; spent: number; currency: string; spentCurrency: string; thresholdPct: number;
  spentBasis: 'billed' | 'estimate'; currencyMismatch: boolean; comparable: boolean; over: boolean; nearLimit: boolean;
}
// `currency` is per-row so the UI never sums/mislabels across currencies (DOMAIN §3); cross-currency grouping/refusal is a follow-up.
// NOTE: in multi-tenant mode `wholeSubMtdUsd` is the ORG-isolated total (spotOrg-scoped), NOT the whole subscription — the
// whole-sub figure is withheld on shared subscriptions (see mt-finance sharedSubscriptionNote). The UI labels it "Org total".
export interface MtFinanceRow { account: string; cloud: 'azure' | 'aws' | 'gcp'; wholeSubMtdUsd: number | null; managedSliceUsd: number | null; currency: string; access: 'ok' | 'forbidden' | 'unauthorized' | 'unavailable' }
export interface MtMember { id: string; name: string; scope: string; role: string; status: 'active' | 'invited' }
export interface MtOrgSummary { id: string; name: string; boxes: number; spend: number | null /* null = cost aggregation not wired: renders "—", never $0 */; currency: string; state: 'active' | 'suspended' | 'review' }
// One row of GET /v1/mt/domains — exactly the server's MtDomainV1 (UI-F-014: the web copy had drifted to a string `tls` and a
// short ownership union, so the real list crashed the Domains screen while the mock, which faked the same drift, stayed green).
// `boxes` (UI-F-009): the hosts mapped under the domain with whether each one routes — the box page's only source of a
// box's address. Absent from an older server, so a reader treats "absent" as "unknown", never as a host.
// `accountId` (UI-F-008): the account the domain is bound to — the create wizard offers a domain only for its account.
export type MtDomain = MtDomainV1;
import type { MtDomainV1, DomainChallengeV1, DomainCapabilitiesV1 } from '@idlezero/contracts';
export interface MtSettings { idleDev: boolean; idleServing: boolean; defaultSchedule: string; defaultAccess: 'public' | 'private'; resourceCap: number; retentionDays: number; theme: string; scheduleTzDefault: string /* org-default IANA tz for box schedules (TZ-4); a per-box scheduleTz overrides it */;
  /* C1 §5.5 on-demand spend guardrails (USD/month, compute-only). null = that guard is OFF. Enforced server-side on create. */
  onDemandConfirmThresholdUsd?: number | null; onDemandMonthlyCapUsd?: number | null }
// Least-privilege REQUIREMENTS (Azure) for the security reviewer — the roles we REQUEST + what we never request.
// No fabricated live granted-status (that needs an RBAC probe — disclosed follow-up). status: required | denied.
export interface MtPermissionRow { capability: string; requiredRole: string; status: 'required' | 'optional-default-on' | 'optional-contextual' | 'covered' | 'requested-ahead' | 'denied'; scope?: 'rg' | 'subscription' | 'user-choice'; requestedAt?: 'connect-step-6' | 'contextual' | null; evidence?: { kind: 'live-probed' | 'disclosed-not-provable' | 'none'; state?: 'ok' | 'blocked' | 'unauthorized' | 'unknowable'; at?: string } }
// Per-seat PRICE is owned by Stripe (not modelled server-side), so it is intentionally absent — no fabricated
// currency/amount (DOMAIN §3 honesty). seatsTotal null = unlimited (Enterprise); renews null = Free/no sub.
export type { BillingInterval } from '@idlezero/contracts'; // ONE declaration (see contracts/billing-interval.ts)
import type { BillingInterval } from '@idlezero/contracts';
export interface PlatformSubRow {
  rootOrgId: string; orgName: string; planTier: string; planLabel: string; status: string;
  billingInterval: BillingInterval | null; currentPeriodEnd: string | null; pendingDowngradeTier: string | null;
  stripeSubscriptionId: string | null; lastStripeEventAt: string | null; needsReconcile: boolean; updatedAt: string;
  /**
   * Refund records this org still needs a Retry for, counted by the SERVER. The Retry control is derived from
   * this rather than remembered by the component, so an outstanding refund survives a remount, a reload, and a
   * second org's flow — see the Retry action on the row.
   */
  refundsNeedingAction?: number;
  /**
   * Refunds HELD for a decision (owner decision D1 = BYTYPE-HOLD): an earlier refund on the customer's payment has
   * no service/goodwill label. Each carries the two amounts the decision chooses between (minor units).
   */
  refundHolds?: PlatformRefundHold[];
}
/**
 * A refund held for a person, in one of three shapes (mirrors the server's `RefundHold`):
 *  · `unlabelled-prior-refund` (D1) — an earlier refund carries no label; the person picks between two amounts.
 *  · `unclassified-invoice-line` (F02) — an invoice (or a line on it) cannot be read at face value, so no amount can
 *    honestly be offered; what could not be read is named and a person settles it in Stripe.
 *  · `changed-during-refund` — the customer's payment history changed after part of this refund was paid, so the rest
 *    cannot be recomputed without misreading that part; a person settles the remainder in Stripe.
 * The last two are closed by `resolveRefundOutside` once the person has done so.
 */
export type PlatformRefundHold = { subscriptionId: string; currency: string | null; review?: RefundHoldReviewV1 } & (
  | { reason: 'unlabelled-prior-refund'; unlabelledAmount: number; unlabelledCount: number; ifService: number; ifGoodwill: number }
  | { reason: 'unclassified-invoice-line'; lines: Array<{ invoiceId: string; amount: number; description: string | null }> }
  | { reason: 'changed-during-refund'; refundedSoFar: number; plannedTotal: number; what: string; live?: { settled: number; pending: number; failed: number }; refundSourcesChanged?: true;
      // The change as numbers (minor units), so it is shown as money; `what` is the log sentence.
      refundsOutside?: { from: number; to: number }; creditNotes?: { from: number; to: number }; invoicesChanged?: true }
);
export interface ReconcileJob {
  status: 'running' | 'completed' | 'failed';
  startedAt: string; finishedAt?: string | null; failReason?: string | null;
  total: number; processed: number; synced: number; skipped: number;
  failed: Array<{ rootOrgId: string; reason: string }>;
}
export interface PlatformInvoice {
  id: string; number: string | null; created: string; amountDue: number; amountPaid: number; currency: string;
  status: string | null; hostedInvoiceUrl: string | null; invoicePdf: string | null;
}
export type PriceCatalog = Partial<Record<string, Partial<Record<BillingInterval, { amount: number | null; currency: string }>>>>;
export interface MtBilling { plan: string; planTier: string; seatsUsed: number; seatsTotal: number | null; managedBoxes: number; boxesTotal: number | null; canGrow: boolean; renews: string | null; pendingDowngradeTier: string | null; changeEffectiveAt: string | null; billingInterval?: BillingInterval | null }

/** Immediate-cancel refund outcome — amounts come from the PERSISTED plan (retry never recomputes). */
export interface PlatformRefundOutcome {
  amount: number;
  currency: string | null;
  refunds: Array<{ paymentIntent: string; amount: number; refundId: string; status: string }>;
  reason?: string;
  /**
   * Records still needing action after this attempt. One press covers every subscription the org still owes on
   * and is capped, so "incomplete" is a real third outcome beside success and failure — see doRefundRetry.
   */
  deferred?: number;
  /** Present when the refund is HELD — not settled, not failed. Any hold shape; on a retry, the FIRST of `heldCount`. */
  held?: Omit<Extract<PlatformRefundHold, { reason: 'unlabelled-prior-refund' }>, 'subscriptionId' | 'currency'>
    | Omit<Extract<PlatformRefundHold, { reason: 'unclassified-invoice-line' }>, 'subscriptionId' | 'currency'>
    | Omit<Extract<PlatformRefundHold, { reason: 'changed-during-refund' }>, 'subscriptionId' | 'currency'>;
  /** How many of the records a retry covered are held — a hold must never be summarised as "nothing refundable". */
  heldCount?: number;
  error: string | null;
}

export const api = {
  cloudConnections: {
    cost: (id: string) => request<import('@idlezero/contracts').CloudCostCacheV1>(`/mt/cloud-connections/${id}/cost`),
    approveCost: (id: string, input: { expectedGeneration: number; approvalId: string; maxRequests: number; acknowledgePaidQueries: boolean }) => request<import('@idlezero/contracts').CloudCostAllowanceV1>(`/mt/cloud-connections/${id}/cost/approve`, { method: 'POST', body: JSON.stringify(input) }),
    queryCost: (id: string, input: { expectedGeneration: number; budgetId: string; requestId: string; acknowledgePaidQuery: boolean }) => request<unknown>(`/mt/cloud-connections/${id}/cost/query`, { method: 'POST', body: JSON.stringify(input) }),
    revokeCost: (id: string, input: { expectedGeneration: number; budgetId: string }) => request<{ revoked: boolean }>(`/mt/cloud-connections/${id}/cost/revoke`, { method: 'POST', body: JSON.stringify(input) }),
    prepareBilling: (id: string, input: import('@idlezero/contracts').AwsBillingPrepareV1) => request<{ connectionId: string; generation: number; artifact: CloudSetupArtifactV1 }>(`/mt/cloud-connections/${id}/billing/prepare`, { method: 'POST', body: JSON.stringify(input) }),
    verifyBilling: (id: string, input: import('@idlezero/contracts').AwsBillingVerifyV1) => request<{ generation: number; trustVerified: boolean; costPermissionChecked: false; billedQueries: 0 }>(`/mt/cloud-connections/${id}/billing/verify`, { method: 'POST', body: JSON.stringify(input) }),
    revokeBilling: (id: string, input: import('@idlezero/contracts').AwsBillingPrepareV1) => request<{ revoked: boolean; generation: number }>(`/mt/cloud-connections/${id}/billing/revoke`, { method: 'POST', body: JSON.stringify(input) }),
    readiness: () => request<CloudReadinessV1>('/mt/cloud-connections/readiness'),
    list: () => request<CloudConnectionV1[]>('/mt/cloud-connections'),
    create: (input: CloudConnectionInput) => request<CloudConnectionV1>('/mt/cloud-connections', { method: 'POST', body: JSON.stringify(input) }),
    setup: (id: string) => request<CloudSetupArtifactV1>(`/mt/cloud-connections/${id}/setup`),
    signingKey: (id: string) => request<GcpSigningKeyMetadataV1>(`/mt/cloud-connections/${id}/signing-key`),
    verifySigningKey: (id: string, input: GcpSigningKeyVerifyV1) => request<{ connection: CloudConnectionV1; inventory: CloudInventoryV1 }>(`/mt/cloud-connections/${id}/signing-key/verify`, { method: 'POST', body: JSON.stringify(input) }),
    verify: (id: string) => request<{ connection: CloudConnectionV1; inventory: CloudInventoryV1 }>(`/mt/cloud-connections/${id}/verify`, { method: 'POST', body: '{}' }),
    inventory: (id: string) => request<CloudInventoryV1>(`/mt/cloud-connections/${id}/inventory`),
    vm: (id: string, resourceId: string) => request<import('@idlezero/contracts').CloudVmDetailsV1>(`/mt/cloud-connections/${id}/vm?resourceId=${encodeURIComponent(resourceId)}`),
    prepareControl: (id: string, input: import('@idlezero/contracts').AwsControlPrepareV1) => request<{ connectionId: string; generation: number; artifact: CloudSetupArtifactV1 }>(`/mt/cloud-connections/${id}/control/prepare`, { method: 'POST', body: JSON.stringify(input) }),
    controlSetup: (id: string) => request<CloudSetupArtifactV1>(`/mt/cloud-connections/${id}/control/setup`),
    verifyControl: (id: string, input: import('@idlezero/contracts').AwsControlVerifyV1) => request<{ connectionId: string; generation: number; verified: boolean }>(`/mt/cloud-connections/${id}/control/verify`, { method: 'POST', body: JSON.stringify(input) }),
    revokeControl: (id: string, input: import('@idlezero/contracts').AwsControlPrepareV1) => request<{ revoked: boolean; generation: number }>(`/mt/cloud-connections/${id}/control/revoke`, { method: 'POST', body: JSON.stringify(input) }),
    power: (id: string, input: import('@idlezero/contracts').CloudPowerInputV1) => request<import('@idlezero/contracts').CloudPowerResultV1>(`/mt/cloud-connections/${id}/power`, { method: 'POST', body: JSON.stringify(input) }),
    powerResult: (id: string, requestId: string) => request<import('@idlezero/contracts').CloudPowerResultV1>(`/mt/cloud-connections/${id}/power/${requestId}`),
    pendingPower: (id: string, resourceId: string) => request<import('@idlezero/contracts').CloudPowerPendingV1>(`/mt/cloud-connections/${id}/power-pending?resourceId=${encodeURIComponent(resourceId)}`),
    powerRequests: (id: string) => request<import('@idlezero/contracts').CloudPowerResultV1[]>(`/mt/cloud-connections/${id}/power-requests`),
    resolvePower: (id: string, requestId: string, input: import('@idlezero/contracts').CloudPowerResolveV1) => request<import('@idlezero/contracts').CloudPowerResultV1>(`/mt/cloud-connections/${id}/power/${requestId}/resolve`, { method: 'POST', body: JSON.stringify(input) }),
    prepareSchedule: (id: string, input: import('@idlezero/contracts').AwsSchedulePrepareV1) => request<{ connectionId: string; generation: number; artifact: CloudSetupArtifactV1 }>(`/mt/cloud-connections/${id}/schedule-access/prepare`, { method: 'POST', body: JSON.stringify(input) }),
    scheduleSetup: (id: string) => request<CloudSetupArtifactV1>(`/mt/cloud-connections/${id}/schedule-access/setup`),
    verifySchedule: (id: string, input: import('@idlezero/contracts').AwsScheduleVerifyV1) => request<{ connectionId: string; generation: number; verified: boolean }>(`/mt/cloud-connections/${id}/schedule-access/verify`, { method: 'POST', body: JSON.stringify(input) }),
    revokeSchedule: (id: string, input: import('@idlezero/contracts').AwsSchedulePrepareV1) => request<{ revoked: boolean; generation: number }>(`/mt/cloud-connections/${id}/schedule-access/revoke`, { method: 'POST', body: JSON.stringify(input) }),
    schedule: (id: string, resourceId: string) => request<import('@idlezero/contracts').CloudScheduleViewV1>(`/mt/cloud-connections/${id}/schedule?resourceId=${encodeURIComponent(resourceId)}`),
    saveSchedule: (id: string, input: import('@idlezero/contracts').CloudScheduleInputV1) => request<import('@idlezero/contracts').CloudIntentResultV1>(`/mt/cloud-connections/${id}/schedule`, { method: 'POST', body: JSON.stringify(input) }),
    scheduleOverride: (id: string, input: import('@idlezero/contracts').CloudOverrideInputV1) => request<import('@idlezero/contracts').CloudIntentResultV1>(`/mt/cloud-connections/${id}/schedule/override`, { method: 'POST', body: JSON.stringify(input) }),
    scheduleResult: (id: string, requestId: string) => request<import('@idlezero/contracts').CloudIntentResultV1>(`/mt/cloud-connections/${id}/schedule/requests/${requestId}`),
    resolveSchedule: (id: string, requestId: string, input: import('@idlezero/contracts').CloudPowerResolveV1) => request<import('@idlezero/contracts').CloudIntentResultV1>(`/mt/cloud-connections/${id}/schedule/requests/${requestId}/resolve`, { method: 'POST', body: JSON.stringify(input) }),
    disconnect: (id: string) => request<{ disconnected: true }>(`/mt/cloud-connections/${id}/disconnect`, { method: 'POST', body: '{}' }),
  },
  azureInteractive: {
    status: () => request<{ enabled: boolean; connections: AzureInteractiveConnectionV1[]; metricContext?: string; directoryHistory?: import('@idlezero/contracts').AzureDirectoryHistoryV1; discovery?: { configured: boolean; pending: import('@idlezero/contracts').AzureInteractiveDiscoveryV1[] } }>('/mt/azure-interactive/status'),
    selectDirectory: (discovery: string, tenantId: string) => request<{ authorizeUrl: string; metricAttemptId: string }>('/mt/azure-interactive/select-directory', { method: 'POST', body: JSON.stringify({ discovery, tenantId }) }),
    cancelDiscovery: (discovery: string) => request<{ cancelled: true }>('/mt/azure-interactive/cancel-discovery', { method: 'POST', body: JSON.stringify({ discovery }) }),
    forgetDirectory: (tenantId: string) => request<{ forgotten: true }>('/mt/azure-interactive/forget-directory', { method: 'POST', body: JSON.stringify({ tenantId }) }),
    start: (connection?: string, tenantId?: string, metricAttemptId?: string) => request<{ authorizeUrl: string; metricAttemptId: string }>('/mt/azure-interactive/start', { method: 'POST', body: JSON.stringify({ connection, tenantId, metricAttemptId }) }),
    disconnectSession: () => request('/mt/azure-interactive/disconnect-session', { method: 'POST' }),
    disconnect: (connection?: string) => request('/mt/azure-interactive/disconnect', { method: 'POST', body: JSON.stringify({ connection }) }),
    configure: (input: import('@idlezero/contracts').AzureInteractiveConfigureV1) => request<AzureInteractiveConnectionV1>('/mt/azure-interactive/configure', { method: 'POST', body: JSON.stringify(input) }),
    renew: (connection: string) => request<AzureInteractiveConnectionV1>('/mt/azure-interactive/renew', { method: 'POST', body: JSON.stringify({ connection }) }),
    reauthorize: (connection: string) => request<{ authorizeUrl: string; metricAttemptId: string }>('/mt/azure-interactive/reauthorize', { method: 'POST', body: JSON.stringify({ connection }) }),
    groups: (connection: string, subscription: string) => request<Array<{ name: string }>>(`/mt/azure-interactive/resource-groups?${new URLSearchParams({ connection, subscription })}`),
    vms: (connection: string, subscription: string, resourceGroup?: string) => request<AzureInteractiveVmV1[]>(`/mt/azure-interactive/vms?${new URLSearchParams({ connection, subscription, ...(resourceGroup ? { resourceGroup } : {}) })}`),
    vm: (connection: string, resourceId: string) => request<AzureInteractiveVmV1>(`/mt/azure-interactive/vm?${new URLSearchParams({ connection, resourceId })}`),
    enroll: (connection: string, resourceId: string) => request('/mt/azure-interactive/enroll', { method: 'POST', body: JSON.stringify({ connection, resourceId }) }),
    power: (connection: string, resourceId: string, action: 'start' | 'stop') => request<AzureInteractivePowerResultV1>('/mt/azure-interactive/power', { method: 'POST', body: JSON.stringify({ connection, resourceId, action }) }),
  },
  health: () => request<Health>('/health'),
  // `systemHealth` ('/health/system') and `status` ('/status') were REMOVED on 2026-09-19: neither route exists on
  // the server (platform health is `GET /mt/health/system`), and their only caller, StatusPill, was rendered by no
  // screen. Same shape as the legacy clients removed above — a call that could never succeed, kept alive by a test.

  csrf: () => request<{ csrfToken: string }>('/auth/csrf'),
  me: () => request<Me>('/auth/me'),
  // the caller's egress IP as the SERVER saw it — the create-box "SSH allowed from" autofill (owner-requested)
  myIp: () => request<{ ip: string | null; private: boolean }>('/auth/my-ip'),

  platformBilling: {
    subscriptions: () => request<{ subscriptions: PlatformSubRow[]; summary: Record<string, { month: number; year: number; unknown: number }>; orphanedRefunds?: number }>('/platform/billing/subscriptions'),
    invoices: (rootOrgId: string) => request<{ invoices: PlatformInvoice[] }>(`/platform/billing/invoices/${rootOrgId}`),
    // `expectedSubscriptionId` is the subscription the ROW was showing. The server refuses if the org's current
    // subscription is a different one, so a screen that has gone stale cannot cancel — and refund — a
    // subscription the operator never saw.
    cancel: (rootOrgId: string, immediate: boolean, expectedSubscriptionId?: string | null) =>
      request<{ canceled: boolean; immediate: boolean; refund: PlatformRefundOutcome | null }>(`/platform/billing/subscriptions/${rootOrgId}/cancel`, { method: 'POST', body: JSON.stringify({ immediate, ...(expectedSubscriptionId ? { expectedSubscriptionId } : {}) }) }),
    // D18 — ending an ABUSIVE or FRAUDULENT account: immediate, and nothing is refunded. A SEPARATE call from
    // `cancel` on purpose: a flag on the same request would sit one keystroke from the refunding path.
    terminate: (rootOrgId: string, reason: string, expectedSubscriptionId?: string | null) =>
      request<{ terminated: boolean; refunded: boolean; reason: string }>(`/platform/billing/subscriptions/${rootOrgId}/terminate`, { method: 'POST', body: JSON.stringify({ reason, ...(expectedSubscriptionId ? { expectedSubscriptionId } : {}) }) }),
    refundRetry: (rootOrgId: string) =>
      request<{ refund: PlatformRefundOutcome }>(`/platform/billing/subscriptions/${rootOrgId}/refund-retry`, { method: 'POST', body: '{}' }),
    refreshRefundHold: (rootOrgId: string, subscriptionId: string) =>
      request<{ review: RefundHoldReviewV1 }>(`/platform/billing/subscriptions/${rootOrgId}/refund-hold-refresh`, { method: 'POST', body: JSON.stringify({ subscriptionId }) }),
    previewRefundHold: (rootOrgId: string, review: RefundReviewRequestV1) =>
      request<{ preview: RefundDecisionPreviewV1 }>(`/platform/billing/subscriptions/${rootOrgId}/refund-hold-preview`, { method: 'POST', body: JSON.stringify(review) }),
    decideRefundHold: (rootOrgId: string, review: RefundDecisionConfirmV1) =>
      request<{ refund: PlatformRefundOutcome }>(`/platform/billing/subscriptions/${rootOrgId}/refund-hold`, { method: 'POST', body: JSON.stringify(review) }),
    resolveRefundOutside: (rootOrgId: string, subscriptionId: string, review: { revision: number; snapshotDigest: string }, attestation?: RefundOutsideAttestationV1) =>
      request<{ refund: PlatformRefundOutcome }>(`/platform/billing/subscriptions/${rootOrgId}/refund-resolved-outside`, { method: 'POST', body: JSON.stringify({ subscriptionId, ...review, ...attestation }) }),
    // ASYNC sweep: start returns immediately; poll status while job.status === 'running'
    reconcile: () => request<{ started: boolean; job: ReconcileJob }>('/platform/billing/reconcile', { method: 'POST', body: '{}' }),
    reconcileStatus: () => request<{ job: ReconcileJob | null }>('/platform/billing/reconcile/status'),
  },
  billing: {
    me: () => request<BillingMe>('/billing/me'),
    checkout: (tier: Exclude<PlanTier, 'free'>, interval: BillingInterval = 'month') =>
      request<{ url: string }>('/billing/checkout', { method: 'POST', body: JSON.stringify({ tier, interval }) }),
    // §4b: applies at PERIOD END (free = cancel at period end; lower paid tier = a Stripe schedule)
    downgrade: (tier: Exclude<PlanTier, 'enterprise'>, interval: BillingInterval = 'month') =>
      request<{ scheduled: boolean; tier: string; effectiveAt: string | null }>('/billing/downgrade', { method: 'POST', body: JSON.stringify({ tier, interval }) }),
    // undo a scheduled downgrade — the subscription continues on the current plan
    cancelDowngrade: () => request<{ reverted: boolean }>('/billing/cancel-downgrade', { method: 'POST', body: '{}' }),
    // real Stripe amounts per tier × interval (minor units; null = no fixed amount → render "—", never 0);
    // testMode=true lets the UI hint Stripe's test card in dev
    prices: () => request<{ prices: PriceCatalog; testMode: boolean }>('/billing/prices'),
    // the PRORATED amount an in-place upgrade would charge right now (unused time already credited);
    // prorationDate binds this amount to the eventual charge — pass it back on upgrade()
    upgradePreview: (tier: Exclude<PlanTier, 'free'>, interval: BillingInterval = 'month') =>
      request<{ amountDue: number; currency: string; prorationDate: number }>(`/billing/upgrade-preview?tier=${tier}&interval=${interval}`),
    // in-place prorated upgrade of the EXISTING subscription (entitlement still changes via the webhook)
    upgrade: (tier: Exclude<PlanTier, 'free'>, interval: BillingInterval = 'month', prorationDate?: number) =>
      request<{ accepted: boolean; tier: string }>('/billing/upgrade', { method: 'POST', body: JSON.stringify({ tier, interval, prorationDate }) }),
  },
  members: {
    list: () => request<OrgMember[]>('/orgs/members'),
    add: (username: string, role: string) =>
      request<OrgMember>('/orgs/members', { method: 'POST', body: JSON.stringify({ username, role }) }),
  },
  orgContext: () => request<{ orgId: string; role: string }>('/orgs/context'),
  // M13 saved SSH keys (owner GATE-B 2026-07-10): reuse a key across Create Box runs (personal + org-shared).
  sshKeys: {
    list: () => request<SshKeyListV1>('/mt/ssh-keys'),
    save: (body: SaveSshKeyRequestV1) => request<SavedSshKeyV1>('/mt/ssh-keys', { method: 'POST', body: JSON.stringify(body) }),
    remove: (id: string, scope: 'user' | 'org') => request<{ ok: true }>(`/mt/ssh-keys/${encodeURIComponent(id)}?scope=${scope}`, { method: 'DELETE' }),
    // W2 possession verification (design 2026-07-19): advisory badge, never a gate.
    verifyChallenge: (id: string, scope: 'user' | 'org') =>
      request<SshVerifyChallengeV1>(`/mt/ssh-keys/${encodeURIComponent(id)}/verify-challenge?scope=${scope}`, { method: 'POST' }),
    verify: (id: string, scope: 'user' | 'org', body: { challengeId: string; signature: string }) =>
      request<SavedSshKeyV1>(`/mt/ssh-keys/${encodeURIComponent(id)}/verify?scope=${scope}`, { method: 'POST', body: JSON.stringify(body) }),
    clearVerification: (id: string, scope: 'user' | 'org') =>
      request<SavedSshKeyV1>(`/mt/ssh-keys/${encodeURIComponent(id)}/verification?scope=${scope}`, { method: 'DELETE' }),
  },
  orgSecurity: {
    ipAllowlist: () => request<{ cidrs: string[] }>('/orgs/security/ip-allowlist'),
    setIpAllowlist: (cidrs: string[]) =>
      request<{ cidrs: string[] }>('/orgs/security/ip-allowlist', { method: 'PUT', body: JSON.stringify({ cidrs }) }),
  },
  login: (username: string, password: string) =>
    request<{ username: string; role: string } | { twoFactorRequired: true }>('/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username, password }),
    }),
  logout: () => request<void>('/auth/logout', { method: 'POST' }),
  register: (username: string, password: string) =>
    request<{ username: string }>('/auth/register', { method: 'POST', body: JSON.stringify({ username, password }) }),
  loginTwoFactor: (code: string) =>
    request<{ username: string; role: string }>('/auth/login/2fa', { method: 'POST', body: JSON.stringify({ code }) }),

  users: {
    list: () => request<User[]>('/users'),
    setRole: (id: string, role: string) =>
      request<User>(`/users/${id}/role`, { method: 'PUT', body: JSON.stringify({ role }) }),
    remove: (id: string) => request<void>(`/users/${id}`, { method: 'DELETE' }),
  },

  provision: {
    policy: () => request<ProvisionPolicy>('/provision/policy'),
  },

  // (legacy /governance/* client removed — zero consumers, the route family lives at /mt/governance now; see api.mt.governance)

  // ---- multi-tenant (mt-*) client — org-scoped routes.
  // The single-tenant `vms` · `cost` · `budget` · `accounts` · `finance` · `settings` clients (plus the lone
  // `audit`/`alerts`/`metrics`/`evictionHistory` calls) were REMOVED on 2026-09-19. They were kept "until each page is
  // migrated"; the migration finished, the legacy pages were retired, and the server no longer serves ANY of their
  // routes — so they had zero consumers and pointed at addresses that would 404. The one consequence worth knowing:
  // the VM operations they carried (resize, snapshots, network, …) never reached the SaaS client, which is finding
  // `vm-ops-built-in-api-unreachable-from-ui`. mt VM reads return the org-scoped SafeVm projection (MtVm);
  // the worker writes the mirror, manual power writes the override TAG (intent) — never an intent write by us.
  mt: {
    /**
     * Observability (`/v1/mt/observability/*`) — a whole module that has existed, guarded and tested, with NO
     * web consumer at all (finding `api-capabilities-unreachable-from-ui`). Decision D13 brought ONE of its
     * routes to a screen: the audited cost export. The rest (SLO, drift, quota headroom, metrics) stays
     * deliberately unbuilt for now — the owner chose SONRA for the operator surface they belong to.
     */
    observability: {
      /**
       * Download the org's attributed cost for the CURRENT month-to-date window. POST because it is audited
       * bulk egress with a real side effect; money-viewers only (org-admin / finops / auditor), re-checked
       * on the server. The range is not a parameter: the server accepts only the MTD window, and asking for
       * anything else earns a refusal rather than mislabelled numbers.
       */
      exportCost: (format: 'csv' | 'json') =>
        requestText('/v1/mt/observability/export', {
          method: 'POST',
          body: JSON.stringify({ kind: 'cost', format, ...currentMtdRange() }),
        }),
    },
    // Box templates (REQ-BOX-TEMPLATE, routes `mt/box-templates`): settings saved when a box is deleted, started again
    // from the Templates screen. Members read; org-admin saves, renames and deletes. Changing a template changes
    // nothing in Azure.
    boxTemplates: {
      list: () => request<BoxTemplateV1[]>('/mt/box-templates'),
      get: (id: string) => request<BoxTemplateV1>(`/mt/box-templates/${encodeURIComponent(id)}`),
      // Saved from the delete dialog BEFORE the delete is sent; `requestId` makes a retried save find the first one.
      create: (input: CreateBoxTemplateRequestV1) => request<BoxTemplateV1>('/mt/box-templates', { method: 'POST', body: JSON.stringify(input) }),
      rename: (id: string, input: RenameBoxTemplateRequestV1) =>
        request<BoxTemplateV1>(`/mt/box-templates/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(input) }),
      remove: (id: string) => request<void>(`/mt/box-templates/${encodeURIComponent(id)}`, { method: 'DELETE' }),
    },
    // Journaled box deletes (LIFE-1 Part 2, routes `mt/box-operations`, org-admin): every open one plus the newest
    // finished results not yet seen. Actions return the operation as it now stands; `seen` dismisses a finished one.
    boxOperations: {
      list: () => request<BoxOperationV1[]>('/mt/box-operations'),
      get: (opId: string) => request<BoxOperationV1>(`/mt/box-operations/${encodeURIComponent(opId)}`),
      resume: (opId: string) => request<BoxOperationV1>(`/mt/box-operations/${encodeURIComponent(opId)}/resume`, { method: 'POST' }),
      cancel: (opId: string) => request<BoxOperationV1>(`/mt/box-operations/${encodeURIComponent(opId)}/cancel`, { method: 'POST' }),
      acknowledge: (opId: string) => request<BoxOperationV1>(`/mt/box-operations/${encodeURIComponent(opId)}/acknowledge`, { method: 'POST' }),
      seen: (opId: string) => request<void>(`/mt/box-operations/${encodeURIComponent(opId)}/seen`, { method: 'POST' }),
    },
    // Kept disks (LIFE-1 Part D, org-admin): app-created data disks left unattached. `status` is Azure's word on the
    // exact instance a person deleted (gone / deleting / present) — never inferred from the list.
    disks: {
      kept: () => request<KeptDisksViewV1>('/mt/disks?state=kept'),
      status: (diskId: string, instanceId: string) =>
        request<KeptDiskStatusV1>(`/mt/disks/status?id=${encodeURIComponent(diskId)}&instanceId=${encodeURIComponent(instanceId)}`),
      remove: (diskId: string, input: DeleteKeptDiskInputV1) =>
        request<DeleteKeptDiskResultV1>(`/mt/disks/${encodeURIComponent(diskId)}`, { method: 'DELETE', body: JSON.stringify(input) }),
      // REQ-BOX-TEMPLATE T6/T7 (org-admin): the two ways out of a stuck hold. The card offers one only when `heldBy.operatorAction` says so;
      // the server re-reads the disk at the press and answers 409 with its reason when the offer no longer holds.
      releaseHold: (diskId: string, input: { instanceId: string }) =>
        request<ReleaseKeptDiskHoldResultV1>(`/mt/disks/${encodeURIComponent(diskId)}/holds/release`, { method: 'POST', body: JSON.stringify(input) }),
      confirmDeleteGone: (diskId: string, input: { instanceId: string }) =>
        request<ConfirmKeptDiskDeleteGoneResultV1>(`/mt/disks/${encodeURIComponent(diskId)}/holds/confirm-gone`, { method: 'POST', body: JSON.stringify(input) }),
    },
    vms: {
      list: () => request<MtVm[]>('/mt/vms'),
      get: (id: string) => request<MtVm>(`/mt/vms/${id}`),
      // DEV: whether the server can run a live create — BOTH IDLEZERO_ALLOW_LIVE_CREATE and ALLOW_LIVE_VM_CREATE on — drives the create wizard's
      // per-box "live" toggle (live is offered only when this is true; the server also enforces it).
      // spendEnabled: the money switch for box actions that create or enlarge a billed resource (LIFE-1 Part G)
      provisionConfig: () => request<{ liveCreateEnabled: boolean; spendEnabled?: boolean }>('/mt/vms/provision-config'),
      // PRE-CREATE capacity advice (decision D13, group C): for one size, how likely is spot capacity in each
      // candidate region? The ranking existed in the API with no HTTP route at all until 2026-09-19. It is a
      // free management-plane read, and it DEGRADES with a reason rather than inventing a score — so the form
      // shows "—" when Azure will not say, never a confident number nobody measured. CAPACITY ONLY: quota,
      // max-price and an unavailable size are three other blocks with three other remedies (DOMAIN §4).
      placement: (accountId: string, size: string, regions: string[]) =>
        request<PlacementAdvice>(
          `/mt/vms/placement?accountId=${encodeURIComponent(accountId)}&size=${encodeURIComponent(size)}&regions=${encodeURIComponent(regions.join(','))}`,
        ),
      // Create box (M12, design/CREATE-BOX-LIVE-DESIGN.md): org-admin + CSRF on the server. SAFE by default —
      // the server provisions a MOCK unless IDLEZERO_ALLOW_LIVE_CREATE and ALLOW_LIVE_VM_CREATE are both on (GATE-D); a mock creation is
      // recognizable by its azureId prefix '/subscriptions/mock/'.
      create: (input: CreateBoxRequestV1) => request<MtVm & CreateBoxResponseExtrasV1>('/mt/vms', { method: 'POST', body: JSON.stringify(input) }), // UI-P1-003 W6: + workloadNotApplied
      // The readable state of one journaled create (REQ-BOX-TEMPLATE, org-admin). A 404 means "not reserved yet" — the
      // caller retries the SAME submission with the SAME id; it never ends a journal.
      attempt: (requestId: string) => request<CreateAttemptStatusResolvedV1>(`/mt/vms/attempts/${encodeURIComponent(requestId)}`),
      attempts: {
        verifyComplete: (requestId: string, expectedRevision: string) => request<CompleteLandedAttemptResultV1>(`/mt/vms/attempts/${encodeURIComponent(requestId)}/verify-complete`, { method: 'POST', body: JSON.stringify({ expectedRevision }) }),
        attestComplete: (requestId: string, expectedRevision: string, reason: string) => request<CompleteLandedAttemptResultV1>(`/mt/vms/attempts/${encodeURIComponent(requestId)}/attest-complete`, { method: 'POST', body: JSON.stringify({ expectedRevision, reason }) }),
        // "Mark as checked in Azure" (REQ-BOX-TEMPLATE T8, org-admin + CSRF): the owner looked in Azure and closes a create that was given up
        // before it was confirmed. Audited; nothing in Azure changes. 404 = unknown to this org, 409 = not an attempt waiting for a check.
        markChecked: (requestId: string) =>
          request<MarkAttemptCheckedResultV1>(`/mt/vms/attempts/${encodeURIComponent(requestId)}/checked`, { method: 'POST', body: JSON.stringify({}) }),
      },
      // Delete a box (DELETE /mt/vms/:id, org-admin + CSRF; LIFE-1). A MOCK box answers 204 (only the record goes) →
      // undefined. A REAL box answers 200 with the journaled operation, whose result stays readable under
      // `boxOperations` after a refresh. `dataDisks` is required when the box has data disks the app created.
      // Irreversible → the UI gates it behind a type-the-name confirm (§4.0 canon).
      remove: (id: string, input: DeleteBoxInputV1 = {}) =>
        request<BoxOperationV1 | undefined>(`/mt/vms/${encodeURIComponent(id)}`, { method: 'DELETE', body: JSON.stringify(input) }),
      // Attach a KEPT disk (from `disks.kept()`) to this box (LIFE-1 Part D4). org-admin; creates nothing → not money-gated.
      attachExistingDisk: (id: string, diskId: string) =>
        request<void>(`/mt/vms/${encodeURIComponent(id)}/disks/attach-existing`, { method: 'POST', body: JSON.stringify({ diskId }) }),
      start: (id: string) => request<MtVm>(`/mt/vms/${id}/start`, { method: 'POST' }),
      stop: (id: string) => request<MtVm>(`/mt/vms/${id}/stop`, { method: 'POST' }),
      clearOverride: (id: string) => request<MtVm>(`/mt/vms/${id}/clear-override`, { method: 'POST' }),
      // Re-adopt a quarantined VM (org-admin only): the server runs the conditional adoption path — it claims the VM
      // only if Azure shows it unmanaged, repairs it if still ours, and refuses one another org holds or that is gone.
      readopt: (id: string) => request<MtVm>(`/mt/vms/${encodeURIComponent(id)}/re-adopt`, { method: 'POST' }),
      readoptReceipt: (id: string, operationId: string) => request<OwnershipReceiptV1>(`/mt/vms/${encodeURIComponent(id)}/re-adopt`, { method: 'POST', body: JSON.stringify({ operationId }) }),
      // ---- the two reads that answer "what happened here?" and "what happens next?".
      // Both routes were built, guarded and tested long before anything called them (finding
      // api-capabilities-unreachable-from-ui, 2026-09-19); these clients are what make them reachable.
      // Neither touches Azure: both read the org's own mirror, so they cost nothing and cannot mutate.
      audit: (id: string) => request<MtVmAuditEntry[]>(`/mt/vms/${encodeURIComponent(id)}/audit`),
      // DRY-RUN: what the reconcile worker would do for this box on its next tick, and why. `asOf` is the
      // mirror's timestamp — the live next tick can differ, which the screen discloses rather than implying
      // the plan is a promise.
      plan: (id: string) => request<VmPlan>(`/mt/vms/${encodeURIComponent(id)}/plan`),
      network: (id: string) => request<VmNetwork>(`/mt/vms/${id}/network`),
      disks: (id: string) => request<VmDisk[]>(`/mt/vms/${id}/disks`),
      snapshots: (id: string) => request<VmSnapshot[]>(`/mt/vms/${id}/snapshots`),
      // ---- the org-scoped VM OPERATIONS (mt-vmops.controller.ts). Built and tested in the API long before any screen
      // could reach them (finding vm-ops-built-in-api-unreachable-from-ui, 2026-09-19). Operators may run most;
      // run-command, clone, release and quota requests are org-admin — the server re-checks every one. Each acts on
      // a REAL Azure VM for a real box, and a mock-provisioned box has none, so the server refuses those with 404.
      growDisk: (id: string, diskId: string, newSizeGiB: number) =>
        request<void>(`/mt/vms/${id}/disks/grow`, { method: 'POST', body: JSON.stringify({ diskId, newSizeGiB }) }),
      attachDisk: (id: string, sizeGiB: number, sku: 'Standard_LRS' | 'StandardSSD_LRS' | 'Premium_LRS') =>
        request<void>(`/mt/vms/${id}/disks`, { method: 'POST', body: JSON.stringify({ sizeGiB, sku }) }),
      // `deleted:false` with a reason when the disk was detached but not deleted: the app deletes only disks it
      // created (owner rule, LIFE-1 Part P); a kept disk keeps billing.
      detachDisk: (id: string, diskId: string, deleteDisk: boolean) =>
        request<{ deleted: boolean; reason?: string }>(`/mt/vms/${id}/disks/detach`, { method: 'POST', body: JSON.stringify({ diskId, deleteDisk }) }),
      createSnapshot: (id: string, source: 'os' | 'data', label?: string) =>
        request<void>(`/mt/vms/${id}/snapshots`, { method: 'POST', body: JSON.stringify({ source, ...(label ? { label } : {}) }) }),
      restoreSnapshot: (id: string, snapshotId: string) =>
        request<{ newDiskId: string }>(`/mt/vms/${id}/snapshots/restore`, { method: 'POST', body: JSON.stringify({ snapshotId }) }),
      deleteSnapshot: (id: string, snapshotId: string) =>
        request<void>(`/mt/vms/${id}/snapshots/delete`, { method: 'POST', body: JSON.stringify({ snapshotId }) }),
      redeploy: (id: string) => request<void>(`/mt/vms/${id}/redeploy`, { method: 'POST' }),
      reimage: (id: string) => request<void>(`/mt/vms/${id}/reimage`, { method: 'POST' }),
      resize: (id: string, size: string) => request<void>(`/mt/vms/${id}/resize`, { method: 'POST', body: JSON.stringify({ size }) }),
      setMaxPrice: (id: string, maxPrice: number) =>
        request<void>(`/mt/vms/${id}/max-price`, { method: 'POST', body: JSON.stringify({ maxPrice }) }),
      runCommand: (id: string, script: string) =>
        request<{ output: string; exitCode: number | null }>(`/mt/vms/${id}/run-command`, { method: 'POST', body: JSON.stringify({ script }) }),
      restrictNsg: (id: string, ruleName: string, source: string) =>
        request<VmNetwork>(`/mt/vms/${id}/network/nsg`, { method: 'POST', body: JSON.stringify({ ruleName, source }) }),
      attachIp: (id: string) => request<VmNetwork>(`/mt/vms/${id}/network/attach-ip`, { method: 'POST' }),
      detachIp: (id: string) => request<VmNetwork>(`/mt/vms/${id}/network/detach-ip`, { method: 'POST' }),
      provisionBastion: (id: string) =>
        request<{ bastionId: string; name: string }>(`/mt/vms/${id}/network/bastion`, { method: 'POST' }),
      clone: (id: string, name: string) => request<MtVm>(`/mt/vms/${id}/clone`, { method: 'POST', body: JSON.stringify({ name }) }),
      release: (id: string) => request<ReleaseResponseV1>(`/mt/vms/${id}/release`, { method: 'POST' }),
      setProject: (id: string, project: string) =>
        request<MtVm>(`/mt/vms/${id}/project`, { method: 'POST', body: JSON.stringify({ project }) }),
      quotaIncrease: (id: string, newLimit: number) =>
        request<QuotaIncreaseResult>(`/mt/vms/${id}/quota-increase`, { method: 'POST', body: JSON.stringify({ newLimit }) }),
      // ---- M9 idle / workload (per-box detail). Reads = any member; policy/workload writes = org-admin;
      // keep-awake = operator+ (re-checked server-side, §5.2). These are POLICY/FACT writes — no cloud mutation,
      // no money (SAFE); the LIVE deallocate a stop implies is the worker's ⛔ GATE-D action, mocked here.
      idleStatus: (id: string) => request<VmIdleStatus>(`/mt/idle/vms/${id}`),
      setIdlePolicy: (id: string, input: PutVmIdlePolicy) =>
        request<VmIdlePolicyView>(`/mt/idle/vms/${id}/policy`, { method: 'PUT', body: JSON.stringify(input) }),
      setWorkload: (id: string, input: PutVmWorkload) =>
        request<void>(`/mt/idle/vms/${id}/workload`, { method: 'PUT', body: JSON.stringify(input) }),
      keepAwake: (id: string, input: KeepAwakeRequest) =>
        request<KeepAwakeResult>(`/mt/idle/vms/${id}/keep-awake`, { method: 'POST', body: JSON.stringify(input) }),
      // ---- M10 access mode (per-box detail). The REAL routes live under /v1. Reads = any member; set-mode =
      // operator+. The LIVE NSG lockdown a mode flip implies is ⛔ GATE-D owner-run — SIMULATED in mock mode.
      access: (id: string) => request<AccessViewV1>(`/v1/mt/vms/${id}/access`),
      setAccessMode: (id: string, input: SetAccessModeInputV1) =>
        request<AccessViewV1>(`/v1/mt/vms/${id}/access-mode`, { method: 'PUT', body: JSON.stringify(input) }),
      // ---- per-box schedule (the power-window the worker reads). Editing = a POLICY/tag write (operator+);
      // the live power transition it drives is the worker's GATE-D action.
      schedule: (id: string) => request<MtVmSchedule>(`/mt/vms/${id}/schedule`),
      setSchedule: (id: string, input: { enabled: boolean; openUk?: string; closeUk?: string; days?: number[]; tz?: string }) =>
        request<MtVmSchedule>(`/mt/vms/${id}/schedule`, { method: 'PUT', body: JSON.stringify(input) }),
      // Force-retry: org-admin only. Clears backoff state so the next reconcile tick attempts a start immediately.
    },
    // The connector trust panel (MtActivatorController, any member; detail coarsened for auditor/finops). The REAL route
    // lives under /v1.
    connector: () => request<MtConnectorHealthV1>('/v1/mt/connector'),
    eviction: () => request<MtEviction>('/mt/eviction'),
    stopSummary: (id: string) => request<import('@idlezero/contracts').StopCauseSummary | { provenance: 'legacy' }>(`/mt/stop-causes/vm/${encodeURIComponent(id)}`),
    // The org's recent eviction/recovery/capacity rows (newest-first, at most 200) — read per box by the Spot health
    // card, which used to show a made-up count instead (2026-09-19).
    evictionHistory: () => request<EvictionHistory>('/mt/eviction-history'),
    notifications: () => request<MtNotification[]>('/mt/notifications'),
    activity: () => request<MtActivityEntry[]>('/mt/activity'), // real org activity feed (MtSaasFeedModule; oversight)
    // Callable (list) + the SP-credential-model methods (Object.assign, same pattern as `cost`). The WIF path uses the
    // `onboarding.*` routes below; SP accounts use these `/mt/accounts` routes (source-aware Manage, design §3/§4).
    accounts: Object.assign(
      () => request<Array<MtAccount | SafeMtAccountRow>>('/mt/accounts').then((rows) => rows.map(toAccountRow)),
      {
      // Register an existing Azure SERVICE PRINCIPAL — secret OR certificate (exactly one). The server INFERS the
      // `source` (sp-secret / sp-cert) from which credential field is present; NO `source` field is sent (the DTO has
      // none). The secret/cert lands ORG+USER-scoped in Vault (R3.4); it is NEVER returned. `secretExpiresAt` is
      // REQUIRED with a clientSecret (the backend rejects a never-expiring credential — false-healthy guard).
      // Every response is normalized via toAccountRow (mock: already MtAccount; real: SafeMtAccount → projected).
      createSp: (input: {
        name: string;
        subscriptionId: string;
        azureTenantId: string;
        clientId: string;
        clientSecret?: string;
        clientCertificatePem?: string;
        secretExpiresAt?: string;
        scopeRg?: string; // the wizard Step-5 RG scope; omitted = subscription-wide grant
      }) => request<MtAccount | SafeMtAccountRow>('/mt/accounts', { method: 'POST', body: JSON.stringify(input) }).then(toAccountRow),
      // In-place EDIT / credential ROTATION (PATCH — org-admin): only the provided fields change; a new secret/cert
      // replaces the vaulted credential and resets health to "not checked yet" (re-verify sign-in after fixing).
      update: (id: string, input: {
        name?: string;
        subscriptionId?: string;
        azureTenantId?: string;
        clientId?: string;
        clientSecret?: string;
        clientCertificatePem?: string;
        secretExpiresAt?: string;
        scopeRg?: string | null; // set a new RG scope; null clears back to subscription-wide
      }) => request<MtAccount | SafeMtAccountRow>(`/mt/accounts/${id}`, { method: 'PATCH', body: JSON.stringify(input) }).then(toAccountRow),
      // Live ARM token probe — proves the credential AUTHENTICATES (owner-verify in this env; honest failure without az).
      recheck: (id: string) => request<MtAccount | SafeMtAccountRow>(`/mt/accounts/${id}/recheck`, { method: 'POST' }).then(toAccountRow),
      // The Manage-screen RG picker's auto-populated source — the resource groups (with box counts) the account's managed
      // boxes live in, derived POST-grant from the vaulted SP's own inventory. `reason` (forbidden/unavailable) explains
      // an empty list instead of a fake "no RGs" (the SP can't list until it has the role — that's the grant's whole job).
      resourceGroups: (id: string) => request<{ resourceGroups: Array<{ resourceGroup: string; boxCount: number }>; reason: string | null }>(`/mt/accounts/${id}/resource-groups`),
      // Remove the account + destroy its Vault secret (cascade, R3.4). Idempotent server-side.
      remove: (id: string) => request<void>(`/mt/accounts/${id}`, { method: 'DELETE' }),
    }),
    // Proactive org alerts — DERIVED live from current ground state by the backend (the SAME evaluateAlerts
    // categories/severities as the single-tenant /alerts), org-scoped. Any member may read (their own org's
    // operational health, no role gate). notCovered discloses what is not yet covered (no stored history;
    // external delivery deferred). Polled by the SaaS shell banner (refetchInterval 30s), like the legacy banner.
    alerts: () => request<AlertsView>('/mt/alerts'),
    // ---- M7 onboarding (secret-less, graduated tiers) — the Connect/manage-account wizard client.
    // The actual cloud APPLY (running the IaC that grants real RBAC) is ⛔ GATE-D owner-run and is NOT a
    // wired call here — `complete` SIMULATES registration on the mock store; the real apply happens out-of-band
    // in the customer's cloud (m7-onboarding-DESIGN §8; no-azure-vm-mutations memory).
    /**
     * M7 EXPRESS CONNECT — the OAuth admin-consent path (design/OAUTH-EXPRESS-CONNECT-DESIGN.md).
     *
     * One call per thing that can HAPPEN to an attempt; the attempt's own `state` is what the wizard renders. The
     * client deliberately derives no step of its own — the server's state machine is total, so any step the UI
     * invented here would be a second source of truth waiting to disagree with it.
     */
    express: {
      /**
       * Start against an EXISTING account, or against a subscription not added yet.
       *
       * The "new subscription" form carries only non-secret identifiers — express exists so no client secret or
       * certificate has to change hands, and the account row is created server-side only once the grant lands.
       */
      availability: () => request<import('@idlezero/contracts').ExpressAvailabilityV1>('/mt/express/availability'),
      start: (target: (({ accountId: string } | { name: string }) & { tenantId?: string }) | { interactiveConnection: string }) =>
        request<ExpressConnectAttemptV1 & { consentUrl?: string; authorizationUrl?: string }>('/mt/express/start', { method: 'POST', body: JSON.stringify(target) }),
      /** Entra POSTs the identity token here; the server reads the directory from it and returns the consent URL. */
      signinCallback: (attemptId: string, params: Record<string, string>) =>
        request<ExpressConnectAttemptV1 & { consentUrl?: string }>(`/mt/express/${attemptId}/signin-callback`, { method: 'POST', body: JSON.stringify(params) }),
      /** The Entra redirect comes back here; the server verifies state + approval + tenant before believing it. */
      consentCallback: (attemptId: string, params: Record<string, string>) =>
        request<ExpressConnectAttemptV1>(`/mt/express/${attemptId}/consent-callback`, { method: 'POST', body: JSON.stringify(params) }),
      get: (attemptId: string) => request<ExpressConnectAttemptV1>(`/mt/express/${attemptId}`),
      list: () => request<ExpressConnectAttemptV1[]>('/mt/express'),
      /** Directories already approved for this org — adding a subscription in one needs no sign-in and no approval. */
      // `verified` is part of the shape on purpose: an OBSERVED approval is not a verified one, and a surface
      // that cannot tell them apart will claim the stronger of the two (U01).
      directories: () => request<Array<{ tenantId: string; grantedAt: string; verified: boolean }>>('/mt/express/directories'),
      /** The one-time handoff token rides THIS response only — it is never stored and cannot be fetched again. */
      consentReturn: (attemptId: string, outcome: 'granted' | 'declined', signerCanAssignRoles = false, tenantId?: string) =>
        request<ExpressConnectAttemptV1 & { handoffToken?: string }>(`/mt/express/${attemptId}/consent-return`, {
          method: 'POST', body: JSON.stringify({ outcome, signerCanAssignRoles, ...(tenantId ? { tenantId } : {}) }),
        }),
      discover: (attemptId: string, subscriptionId?: string) =>
        request<DiscoveryResultV1>(`/mt/express/${attemptId}/discover`, { method: 'POST', body: JSON.stringify({ subscriptionId }) }),
      chooseScope: (attemptId: string, scope: string) =>
        request<ExpressConnectAttemptV1>(`/mt/express/${attemptId}/scope`, { method: 'POST', body: JSON.stringify({ scope }) }),
      resume: (attemptId: string, token: string) =>
        request<ExpressConnectAttemptV1>(`/mt/express/${attemptId}/resume`, { method: 'POST', body: JSON.stringify({ token }) }),
      handoff: (attemptId: string) =>
        request<{ attempt: ExpressConnectAttemptV1; handoffToken: string }>(`/mt/express/${attemptId}/handoff`, { method: 'POST', body: '{}' }),
      grant: (attemptId: string, previewDigest: string) =>
        request<ExpressConnectAttemptV1>(`/mt/express/${attemptId}/grant`, { method: 'POST', body: JSON.stringify({ previewDigest }) }),
      /** W4: finish a `partial` / `recovery-required` setup through ONE new linked setup (one Microsoft sign-in). */
      resumeSetup: (attemptId: string) =>
        request<ExpressConnectAttemptV1 & { authorizationUrl?: string }>(`/mt/express/${attemptId}/resume-setup`, { method: 'POST', body: '{}' }),
      /** W2: re-issue the SAME setup's Microsoft link after it was lost (reload, closed tab). */
      reauthorize: (attemptId: string) =>
        request<ExpressConnectAttemptV1 & { authorizationUrl?: string; consentUrl?: string }>(`/mt/express/${attemptId}/reauthorize`, { method: 'POST', body: '{}' }),
      abandon: (attemptId: string, reason: 'expired' | 'user-abandoned') =>
        request<ExpressConnectAttemptV1>(`/mt/express/${attemptId}/abandon`, { method: 'POST', body: JSON.stringify({ reason }) }),
    },

    onboarding: {
      createBind: (input: CreateBindV1) =>
        request<OnboardingBindV1>('/mt/onboarding/binds', { method: 'POST', body: JSON.stringify(input) }),
      plan: (bindId: string) => request<DryRunPlanV1>(`/mt/onboarding/binds/${bindId}/plan`),
      // SIMULATED apply: registers the (already-applied-by-the-customer) install into the mock store. NOT a live grant.
      complete: (bindId: string, input: CompleteBindV1) =>
        request<OnboardedAccountV1>(`/mt/onboarding/binds/${bindId}/complete`, { method: 'POST', body: JSON.stringify(input) }),
    },
    // CHANGE the granted tier (graduated upgrade / accept-a-partial) — the cloud re-grant is the customer re-applying IaC (GATE-D).
    // NOTE the route prefix: these live UNDER /mt/onboarding/accounts/:id/* (the MtOnboardingController), NOT /mt/accounts.
    accountGrant: (id: string, input: GrantTierV1) =>
      request<OnboardedAccountV1>(`/mt/onboarding/accounts/${id}/grant`, { method: 'POST', body: JSON.stringify(input) }),
    accountPermissionCheck: (id: string) =>
      request<PermissionCheckResultV1>(`/mt/onboarding/accounts/${id}/permission-check`, { method: 'POST' }),
    accountOffboard: (id: string) =>
      request<OffboardResultV1>(`/mt/onboarding/accounts/${id}/offboard`, { method: 'POST' }),
    // `cost` is a CALLABLE with a `.trend` method (Object.assign): `api.mt.cost()` returns the MTD summary,
    // `api.mt.cost.trend()` returns the 90-day CostTrend (billed lags ~2d → recent days are null, a GAP not $0).
    cost: Object.assign(() => request<MtCost>('/mt/cost'), {
      // The rich per-box month-to-date breakdown (compute · disk · public IP estimates, per box, with its basis and
      // gaps) — `GET /mt/cost/detail`, the same org-admin / finops / auditor roles as the summary. Read by the machines list.
      detail: () => request<import('@idlezero/contracts').CostSummary>('/mt/cost/detail'),
      // ONE box's month-to-date estimate (`GET /mt/cost/:vmId`, the same roles) — what the box detail's "This month" reads.
      vm: (vmId: string) => request<import('@idlezero/contracts').VmCostEstimate>(`/mt/cost/${encodeURIComponent(vmId)}`),
      trend: () => request<CostTrend>('/mt/cost/trend'),
      history: () => request<CostHistory>('/mt/cost/history'), // per-month final spend (retrospective)
      // Schedule-aware month-end projection. BUILT since the multi-tenant cut-over with no caller (finding
      // `api-capabilities-unreachable-from-ui`; decision D13 group A). It carries its own `assumptions[]` and
      // `basis` — the screen renders those rather than writing its own wording, so a disclosure the server adds
      // reaches every consumer instead of only the one that happened to hard-code it.
      forecast: () => request<CostForecast>('/mt/cost/forecast'),
      // Pre-create monthly estimate for a box still being configured (no vmId). running (compute+disk+IP, 730h) vs
      // idle (disk+IP floor while asleep) — each null-not-$0 when a rate is unknown (DOMAIN §3, cost-honesty).
      estimate: (input: CostEstimateRequestV1) =>
        request<CostEstimateResultV1>('/mt/cost/estimate', { method: 'POST', body: JSON.stringify(input) }),
      // M15 (BEYOND-SPOT wave C3): per-size spot + on-demand hourly + 24/7 monthly for a region (PAYG list,
      // compute-only). Rates null-not-$0 when unknown. Drives the Create Box size-picker price display.
      sizes: (region: string) => request<SizePriceListV1>(`/mt/cost/sizes?region=${encodeURIComponent(region)}`),
      // M16 — the region's LIVE VM-size catalog (Azure Resource SKUs, cached 1 day) for the create picker + the price
      // of the SELECTED size (specs come from the catalog; pricing hundreds of rows would be hundreds of Retail calls).
      vmSizes: (accountId: string, region: string) =>
        request<VmSizeCatalogV1>(`/mt/cost/vm-sizes?accountId=${encodeURIComponent(accountId)}&region=${encodeURIComponent(region)}`),
      sizePrice: (region: string, size: string) =>
        request<SelectedSizePriceV1>(`/mt/cost/size-price?region=${encodeURIComponent(region)}&size=${encodeURIComponent(size)}`),
      // M17 — the subscription's LIVE deployable Azure regions (management locations REST, cached 1 day) for the pickers.
      regions: (accountId: string) => request<RegionListV1>(`/mt/cost/regions?accountId=${encodeURIComponent(accountId)}`),
    }),
    // /mt/budgets + /mt/financials are the SaaS dashboard PRESENTATION adapter (mt-dashboard): the backend flattens
    // the rich /mt/budget/* + /mt/finance/accounts into these per-row MtBudgetRow[]/MtFinanceRow[] (single source of
    // truth, one round-trip, cost-honesty carried server-side). Consume them directly — never re-flatten client-side.
    budgets: () => request<MtBudgetRow[]>('/mt/budgets'),
    // The rich budget routes (MtBudgetController): the org-wide budget read (org-admin|finops|auditor) and the three
    // budget writes (org-admin|finops — the server re-checks the role; CSRF rides on `request` for every write).
    budget: Object.assign(() => request<MtOrgBudget>('/mt/budget'), {
      setOrg: (input: { target: number; thresholdPct?: number }) =>
        request<MtOrgBudget>('/mt/budget', { method: 'PUT', body: JSON.stringify(input) }),
      setProject: (input: { project: string; target: number; thresholdPct?: number }) =>
        request<ScopedBudget>('/mt/budget/projects', { method: 'POST', body: JSON.stringify(input) }),
      setTag: (input: { tagKey: string; tagValue: string; target: number; thresholdPct?: number }) =>
        request<ScopedBudget>('/mt/budget/tag', { method: 'POST', body: JSON.stringify(input) }),
      // The budgets on ONE tag key (org-admin|finops|auditor). The key is required — the server answers 400 without it.
      byTag: (key: string) => request<ProjectBudgets>(`/mt/budget/by-tag?key=${encodeURIComponent(key)}`),
      // Every SAVED tag budget on every key (org-admin|finops|auditor) — the Budgets table's tag rows.
      tags: () => request<ScopedBudget[]>('/mt/budget/tags'),
    }),
    financials: () => request<MtFinanceRow[]>('/mt/financials'),
    members: () => request<MtMember[]>('/mt/members'),
    platformOrgs: () => request<MtOrgSummary[]>('/mt/platform/orgs'),
    // The platform's own health — reconcile worker, event drain, fleet, delivery backstop. PLATFORM ADMIN only (the route
    // enforces it). Read by the Platform console's Health section (2026-09-19); nothing showed it before.
    systemHealth: () => request<SystemHealth>('/mt/health/system'),
    // Callable (the list, any org member) + the UI-F-015 ownership flow (Object.assign, same pattern as `accounts`). Every
    // mutation is org-admin, re-checked on the server. `bind` and `dns-credential` are not wired here (UI-F-015 "Not done").
    domains: Object.assign(() => request<MtDomain[]>('/v1/mt/domains'), {
      // Whether this installation can verify a domain at all (a live DNS resolver is bound). Any org member.
      capabilities: () => request<DomainCapabilitiesV1>('/v1/mt/domains/capabilities'),
      // Register → a `verifying` row. Repeating it for a live domain of this org answers that same row.
      register: (input: { domain: string; accountId: string }) =>
        request<MtDomainV1>('/v1/mt/domains', { method: 'POST', body: JSON.stringify(input) }),
      // The TXT record to place. The value is sent once; asking again replaces the earlier one on the server.
      challenge: (id: string) => request<DomainChallengeV1>(`/v1/mt/domains/${encodeURIComponent(id)}/challenge`, { method: 'POST' }),
      // One lookup. Still `verifying` (200) = the record was not found yet; 422 verify_failed = expired or no record asked for.
      verify: (id: string) => request<MtDomainV1>(`/v1/mt/domains/${encodeURIComponent(id)}/verify`, { method: 'POST' }),
      // Release the domain; the server releases the wake addresses its machines held under it too. 204.
      remove: (id: string) => request<void>(`/v1/mt/domains/${encodeURIComponent(id)}`, { method: 'DELETE' }),
    }),
    settings: () => request<MtSettings>('/mt/settings'),
    // Save the org settings (org-admin only, re-checked server-side). Returns the persisted settings (the merge result).
    settingsSet: (s: MtSettings) => request<MtSettings>('/mt/settings', { method: 'PUT', body: JSON.stringify(s) }),
    permissions: (accountId?: string) => request<MtPermissionRow[]>(`/mt/permissions${accountId ? `?accountId=${encodeURIComponent(accountId)}` : ''}`),
    // Per-account capability status (intent ∧ real grant) + the org-admin intent toggle (design/CAPABILITY-MANAGEMENT-DESIGN.md).
    capabilities: (accountId: string) => request<CapabilityStatusV1[]>(`/mt/accounts/${encodeURIComponent(accountId)}/capabilities`),
    setCapabilityIntent: (accountId: string, key: ToggleableCapabilityKey, intent: boolean) =>
      request<CapabilityStatusV1[]>(`/mt/accounts/${encodeURIComponent(accountId)}/capabilities/${encodeURIComponent(key)}`, { method: 'PATCH', body: JSON.stringify({ intent }) }),
    // Acknowledge/clear "cost unavailable on this subscription type" (unauthorized only — design D4).
    ackCost: (id: string) => request<MtAccount | SafeMtAccountRow>(`/mt/accounts/${encodeURIComponent(id)}/cost-ack`, { method: 'POST' }).then(toAccountRow),
    clearCostAck: (id: string) => request<MtAccount | SafeMtAccountRow>(`/mt/accounts/${encodeURIComponent(id)}/cost-ack`, { method: 'DELETE' }).then(toAccountRow),
    // Operator-declared grants (D5R/D6R) — recorded, never live-verified.
    declareGrant: (id: string, roleKey: 'network-contributor' | 'monitoring-reader') =>
      request<MtAccount | SafeMtAccountRow>(`/mt/accounts/${encodeURIComponent(id)}/declared-grant/${roleKey}`, { method: 'POST' }).then(toAccountRow),
    clearDeclaredGrant: (id: string, roleKey: 'network-contributor' | 'monitoring-reader') =>
      request<MtAccount | SafeMtAccountRow>(`/mt/accounts/${encodeURIComponent(id)}/declared-grant/${roleKey}`, { method: 'DELETE' }).then(toAccountRow),
    billing: () => request<MtBilling>('/mt/billing'),
    // BEYOND-SPOT wave C2 — observe an EXISTING VM for READ-ONLY cost tracking (never powers/tags/mutates it). Cost
    // is money data → org-admin/finops/auditor read, org-admin write. `setScope` DECLARES an account exclusive
    // (trust-sensitive) which unlocks observation. Live inventory/cost are owner-gated (GATE-D) — mock-driven here.
    observe: Object.assign(() => request<ObservedVmListV1>('/mt/observe'), {
      discover: (accountId: string, pageToken?: string) =>
        request<{ candidates: DiscoveredVmV1[]; nextPageToken?: string }>(
          `/mt/observe/discover?accountId=${encodeURIComponent(accountId)}${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`,
        ),
      setScope: (accountId: string, scope: ObservationScopeV1) =>
        request<{ ok: true; scope: ObservationScopeV1 }>('/mt/observe/scope', { method: 'POST', body: JSON.stringify({ accountId, scope }) }),
      start: (accountId: string, azureVmId: string) =>
        request<ObservedVmV1>('/mt/observe', { method: 'POST', body: JSON.stringify({ accountId, azureVmId }) }),
      release: (id: string) => request<{ ok: true }>(`/mt/observe/${encodeURIComponent(id)}`, { method: 'DELETE' }),
      cost: (id: string) => request<ObservedCostV1>(`/mt/observe/${encodeURIComponent(id)}/cost`),
    }),
    /**
     * The read-only Assistant (UI-P1-003 wave 8, `/mt/assistant/*`). Status is any member's; settings are org-admin.
     * Threads are private to the person who started them (the server checks organisation AND owner on every route).
     * `ask` is the only paid route: it answers 403 when the assistant is off, 429 at the monthly limit or the per-user
     * rate limit, 404 for a chat or machine that is not the caller's, 400 for bad input — all through ApiError.
     */
    assistant: {
      status: () => request<AssistantStatusV1>('/mt/assistant/status'),
      settings: () => request<AssistantSettingsV1>('/mt/assistant/settings'),
      saveSettings: (s: AssistantSettingsV1) => request<AssistantSettingsV1>('/mt/assistant/settings', { method: 'PUT', body: JSON.stringify(s) }),
      threads: () => request<AssistantThreadSummaryV1[]>('/mt/assistant/threads'),
      thread: (id: string) => request<AssistantThreadV1>(`/mt/assistant/threads/${encodeURIComponent(id)}`),
      rename: (id: string, title: string) =>
        request<AssistantThreadSummaryV1>(`/mt/assistant/threads/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify({ title }) }),
      remove: (id: string) => request<void>(`/mt/assistant/threads/${encodeURIComponent(id)}`, { method: 'DELETE' }),
      ask: (input: AssistantAskRequestV1) => request<AssistantAskResponseV1>('/mt/assistant/ask', { method: 'POST', body: JSON.stringify(input) }),
    },
    // GAP-CONN A2 — account-honest unmanaged discovery + account-bound adopt. Report read = org-admin/finops/
    // auditor; adopt = org-admin (live tag write stays GATE-D behind ALLOW_LIVE_TAG_WRITES; mock-driven in dev).
    governance: {
      report: () => request<UnmanagedReportV1>('/mt/governance/unmanaged-report'),
      adopt: (input: AdoptVmInputV2) => request<void>('/mt/governance/adopt', { method: 'POST', body: JSON.stringify(input) }),
      adoptReceipt: (input: AdoptVmInputV2 & { operationId: string }) => request<OwnershipReceiptV1>('/mt/governance/adopt', { method: 'POST', body: JSON.stringify(input) }),
    },
    /**
     * Event sources — where a customer's cloud sends us lifecycle events.
     *
     * The two levels sit at DIFFERENT permissions on purpose, and the screen is built around that split (owner
     * decision D4 = concept `B`, 2026-09-09): the source LIST is member-visible, while `deliveries` is org-admin
     * only (`event-sources.controller.ts`) because its rows carry request headers and body previews. A client that
     * fetched both together would 403 for a member and lose the list with it.
     */
    eventSources: {
      list: () => request<EventSourceView[]>('/mt/event-sources'),
      /**
       * `endpointId` is REQUIRED here rather than optional. Filtering the newest org-wide rows client-side
       * reported "nothing arrived" for a quiet source, which is a confident falsehood rather than a gap — the
       * absence of a row in the newest 50 says nothing about that source.
       */
      deliveries: (endpointId: string, cursor?: { before: string; beforeId: string }) =>
        request<EventDeliveryPageV1>(`/mt/event-sources/deliveries?${new URLSearchParams({
          endpointId,
          // BOTH halves of the keyset cursor or neither — the server refuses one alone (a time alone steps over
          // rows sharing that millisecond). The type makes a half-cursor unwritable.
          ...(cursor ? { before: cursor.before, beforeId: cursor.beforeId } : {}),
        })}`),
      prerequisites: (accountId: string) =>
        request<EventSourcePrereqV1>(`/mt/event-sources/prerequisites/${encodeURIComponent(accountId)}`),
      create: (input: CreateEventSourceRequestV1) =>
        request<EventSourceCreatedV1>('/mt/event-sources', { method: 'POST', body: JSON.stringify(input) }),
      rotateKey: (endpointId: string) =>
        request<EventSourceCreatedV1>(`/mt/event-sources/${encodeURIComponent(endpointId)}/rotate-key`, { method: 'POST' }),
      disable: (endpointId: string) =>
        request<void>(`/mt/event-sources/${encodeURIComponent(endpointId)}/disable`, { method: 'POST' }),
    },
  },
};
