import { isStartOperatorAction, START_OPERATOR_ACTIONS } from '../../../contracts/src/start-operator-action';
/** Faults where the attempt never reached Azure's verdict — DNS, socket, timeout, transport. */
const CONNECTIVITY = /timeout|etimedout|enotfound|econnrefused|econnreset|epipe|ehostunreach|enetunreach|socket hang up|network|network_error|getaddrinfo|failed to fetch/;

/**
 * Map raw Azure SDK / MSAL / az-CLI errors to a small set of SAFE categories.
 *
 * Raw SDK/MSAL messages and AADSTS responses can echo request parameters and
 * credential fragments; az-CLI stderr can leak local environment detail. Never
 * surface those to the client or persist them — log the full error server-side
 * and store/return only the category below.
 */
export type AzureErrorCode =
  | 'auth_failed' // bad/expired credentials, MFA/conditional access, login required
  | 'forbidden' // authenticated but not authorized (RBAC)
  | 'not_found' // subscription/resource not found
  | 'quota' // subscription vCPU/cores quota exceeded — OPERATOR raises quota (distinct from capacity)
  | 'capacity' // spot capacity / allocation failure — Azure has no capacity NOW; WAIT/retry or another SKU/zone
  | 'spot_price_too_low' // spot market price exceeds the VM's max-price bid — OPERATOR raises max-price (a retry won't help)
  | 'sku_region_unavailable' // the SKU isn't offered in this region/zone — OPERATOR changes SKU/region (retrying forever is wrong)
  | 'network' // timeout / DNS / connectivity — and a TEMPORARY refusal by the service (throttling, "try again")
  | 'cli_unavailable' // az not installed / not on PATH
  // The subscription has not switched on ("registered") a resource provider this operation needs, e.g. Microsoft.Network
  // or Microsoft.Compute. A configuration fault only a subscription owner can fix — never "retry shortly".
  | 'provider_not_registered'
  // WIF (secretless workload identity) mint failures — kept DISTINCT (§3.7 / DOMAIN "don't collapse failure modes")
  // so the 24/7 operator can tell, at 03:00 with no user present, WHICH of these broke autonomy. These are PRE-EXCHANGE
  // config failures the mint raises before any live Entra call (the live-exchange failure taxonomy — FIC propagation /
  // audience / assertion-source-down / RBAC-not-assigned — is W1-live, still unmodeled by design).
  | 'wif_disabled' // AUTH_WIF_ENABLED off (global/per-account) — an operator toggled the flag; expected reversible state
  | 'wif_config' // the stored wif descriptor is missing/partial/inconsistent — an onboarding/data problem to fix
  | 'wif_source_unavailable' // the client-assertion branch has no runtime OIDC assertion source wired (e.g. token volume)
  | 'wif_uami_disabled' // azure-uami (host managed identity, topology b) is disabled in this deployment (vendor-SaaS default)
  | 'unknown';

const SAFE_MESSAGE: Record<AzureErrorCode, string> = {
  auth_failed: 'Azure credentials are invalid or expired — re-check the account\'s service-principal credential or WIF setup',
  forbidden: 'The account lacks permission for this operation',
  not_found: 'Subscription or resource not found',
  // quota ≠ capacity: the operator must ACT (raise the quota), not just wait.
  quota: 'Subscription quota exceeded — raise the vCPU/cores quota in the Azure portal',
  capacity: 'Azure could not allocate spot capacity — wait/retry, or try another SKU or zone',
  // distinct spot failure modes that need a DIFFERENT action than "wait for capacity" (DOMAIN: don't collapse).
  spot_price_too_low: 'The spot price is above your max-price bid — raise the max-price (retrying will not help)',
  sku_region_unavailable: 'This VM size is not offered in the selected region/zone — choose another size or region',
  network: 'Could not reach Azure, or Azure is temporarily unavailable (network, timeout or throttling) — retry shortly',
  cli_unavailable: 'Azure CLI is not available',
  provider_not_registered:
    'The Azure subscription has not switched on a service this needs (resource provider not registered) — a subscription owner registers it under Subscriptions → Resource providers',
  wif_disabled: 'WIF mint is disabled for this account (feature flag off) — this account has no secret to fall back to',
  wif_config: 'The account\'s workload-identity (WIF) descriptor is missing or invalid — re-check onboarding',
  wif_source_unavailable: 'No runtime assertion source is available to mint this workload identity',
  wif_uami_disabled: 'Host managed-identity (azure-uami) auth is disabled in this deployment — use a service-principal or FIC/client-assertion WIF',
  unknown: 'Azure operation failed',
};

/**
 * A resource provider the subscription has not registered. Azure answers 409 `MissingSubscriptionRegistration` with
 * "The subscription is not registered to use namespace 'Microsoft.Network'" — checked FIRST, because that sentence names
 * the network and would otherwise read as a connectivity fault (test-box readiness F3, 2026-10-07).
 */
const PROVIDER_NOT_REGISTERED = /missingsubscriptionregistration|not registered to use namespace/;

/** The namespace an unregistered-provider answer names — ONLY in the allow-listed `Microsoft.<Name>` shape, so no
 *  other text from the raw message can reach a client. */
const REGISTRATION_NAMESPACE = /namespace '(Microsoft\.[A-Za-z]{2,40})'/;

export function classifyAzureError(err: unknown): AzureErrorCode {
  const e = err as { code?: string; statusCode?: number; message?: string };
  const msg = (e?.message ?? '').toLowerCase();
  const status = e?.statusCode;
  /**
   * Did Azure ANSWER? An HTTP status means the request reached a verdict, so the text describes that verdict and is
   * never evidence of a connectivity fault. The bare `network` in CONNECTIVITY otherwise matched Azure's own resource
   * types — "does not have authorization to perform action 'Microsoft.Network/networkInterfaces/write'" — and told an
   * operator to retry a refusal that only a role grant fixes (test-box readiness F3, 2026-10-07). The statuses that ARE
   * temporary (429, 503, and the gateway/timeout family) are named explicitly below.
   */
  const unanswered = status === undefined;

  if (e?.code === 'ENOENT' || /not installed|not on path/.test(msg)) return 'cli_unavailable';
  if (e?.code === 'MissingSubscriptionRegistration' || PROVIDER_NOT_REGISTERED.test(msg)) return 'provider_not_registered';
  /**
   * CONNECTIVITY, in one place and read FIRST (independent pass S-F1, 2026-09-24). @azure/identity wraps a DNS or socket
   * failure inside "<Credential>: Authentication failed …", and this test used to sit BELOW the credential branch — so a
   * host that could not resolve login.microsoftonline.com was reported to the customer as a refused sign-in. The
   * 2026-09-22 fix hoisted the throttling half and left this one behind; both are the same rule: an attempt that never
   * reached a verdict is inconclusive, never a refusal.
   */
  /**
   * A TEMPORARY refusal is not a refusal of the credential (same-model falsification S1, 2026-09-22). Entra reports
   * throttling and transient faults with AADSTS codes — AADSTS90033 "a transient error has occurred", AADSTS90055
   * tenant throttling — and @azure/identity passes them through inside an authentication error, so the broad
   * `aadsts|authentication` test below read them as bad credentials. The access watch then told a customer their
   * sign-in was "no longer permitted" because Azure was briefly busy. Checked BEFORE the credential branch.
   */
  if (
    status === 429 || status === 503 || status === 408 || status === 502 || status === 504 ||
    /temporarily_unavailable|temporarily unavailable|aadsts90033|aadsts90055|aadsts50196|throttl|too many requests|service unavailable/.test(msg) ||
    (unanswered && CONNECTIVITY.test(msg)) || e?.code === 'ETIMEDOUT'
  ) {
    return 'network';
  }
  if (
    status === 401 ||
    /az login|aadsts|invalid_client|invalid_grant|authentication|expired|interaction_required|credentialunavailable/.test(
      msg,
    )
  ) {
    return 'auth_failed';
  }
  if (status === 403 || /authorizationfailed|forbidden|does not have authorization/.test(msg)) {
    return 'forbidden';
  }
  // "not found" must be the spaced form — a bare `notfound` also matches the network
  // error `ENOTFOUND`, misclassifying a DNS failure as not_found. Status 404 covers HTTP.
  if (status === 404 || /not found|could not be found/.test(msg)) return 'not_found';
  // Quota BEFORE capacity: a quota error needs operator action (raise the limit),
  // not a wait-for-capacity retry. Azure surfaces it as QuotaExceeded / "exceeding
  // approved quota" / OperationNotAllowed-with-quota / cores|vCPU quota.
  if (
    e?.code === 'QuotaExceeded' ||
    /quotaexceeded|exceeding (the )?approved.*quota|quota.*(exceed|limit)|(cores?|cpu|vcpu) quota|regional.*quota/.test(
      msg,
    )
  ) {
    return 'quota';
  }
  // SPOT max-price too low: the market price exceeds the bid. A retry/another-zone will NOT help — raise the bid.
  // Azure surfaces this as OverbudgetException / MaxBillingPrice / "exceeds the max price you set".
  if (/overbudget|maxbillingprice|exceeds.*max.*price|spot price.*(exceed|above|higher)|price you (have )?set/.test(msg)) {
    return 'spot_price_too_low';
  }
  // SKU not offered in this region/zone (≠ transient capacity): retrying forever is wrong — change SKU/region.
  if (/sku.*not available|skunotavailable|not available in (the )?(location|region|zone)|not available for subscription/.test(msg)) {
    return 'sku_region_unavailable';
  }
  if (/allocation|overconstrained|capacity|zonalallocation/.test(msg)) {
    return 'capacity';
  }
  if (unanswered && CONNECTIVITY.test(msg)) {
    return 'network';
  }
  return 'unknown';
}

export function safeAzureMessage(err: unknown): string {
  const code = classifyAzureError(err);
  if (code === 'provider_not_registered') {
    // Name the service when Azure named it in the allow-listed shape; it is the one detail the owner needs to act.
    const namespace = REGISTRATION_NAMESPACE.exec((err as { message?: string })?.message ?? '')?.[1];
    if (namespace) {
      return `The Azure subscription has not switched on ${namespace} (resource provider not registered) — a subscription owner registers it under Subscriptions → Resource providers`;
    }
  }
  return SAFE_MESSAGE[code];
}

/** The spot-start block classes the worker persists as a VM's `lastStartError`. */
const SPOT_START_BLOCKS: readonly string[] = ['capacity', 'quota', 'spot_price_too_low', 'sku_region_unavailable'];

/** Operator-facing action for a stored spot-start block class (null for none / an unrecognized class) — so the UI
 *  turns a per-VM `lastStartError` into the RIGHT next step (raise quota vs raise max-price vs change SKU). */
export function startBlockReason(code: string | null | undefined): string | null {
  return isStartOperatorAction(code) ? START_OPERATOR_ACTIONS[code] : code && SPOT_START_BLOCKS.includes(code) ? SAFE_MESSAGE[code as AzureErrorCode] : null;
}

/**
 * The start-block classes that exist for an ON-DEMAND box (2026-09-19, ISLET finding (c)). Three of the four spot
 * classes are not about spot at all — a subscription quota, a size Azure has no room for, a size a region does not
 * offer all stop an on-demand start just the same. `spot_price_too_low` is the one that cannot happen: an on-demand
 * box has no bid. Before this, an on-demand box's failed start was audited and then dropped, so it sat down with no
 * reason on its screen.
 */
export const ON_DEMAND_START_BLOCKS: readonly string[] = ['capacity', 'quota', 'sku_region_unavailable'];
export type OnDemandStartBlock = 'capacity' | 'quota' | 'sku_region_unavailable' | import('@idlezero/contracts').StartOperatorAction;
export const isOnDemandStartBlock = (code: string | null | undefined): code is OnDemandStartBlock =>
  code != null && (ON_DEMAND_START_BLOCKS.includes(code) || isStartOperatorAction(code));

const ON_DEMAND_MESSAGE: Record<string, string> = {
  quota: SAFE_MESSAGE.quota,
  // The spot wording ("could not allocate spot capacity") would be false here; the action is the same.
  capacity: 'Azure has no capacity for this size in this region right now — retrying; or choose another size or zone',
  sku_region_unavailable: SAFE_MESSAGE.sku_region_unavailable,
};

/** Operator-facing action for an ON-DEMAND box's stored start-block class; null for none or a spot-only class. */
export function onDemandStartBlockReason(code: string | null | undefined): string | null {
  return isStartOperatorAction(code) ? START_OPERATOR_ACTIONS[code] : code && ON_DEMAND_START_BLOCKS.includes(code) ? ON_DEMAND_MESSAGE[code] : null;
}

/** Carries an already-safe message so callers can surface it without re-sanitizing. */
export class SafeAzureError extends Error {}

/**
 * A claim REFUSED BEFORE ANY WRITE (codex 2026-10-21 R2-1): the VM was read, failed a precondition (already managed,
 * another tool's or another org's ownership tag, not spot, too many tags), and nothing was written. Unlike an
 * ambiguous outcome after a write, it is PROOF the adoption created nothing — so the caller may settle its billing
 * admission as not-created instead of leaving it pending (which blocked every later, legitimate adoption of the VM).
 * Only throw it where no write has been attempted; a refusal after the tag patch stays a plain SafeAzureError.
 */
export class ClaimRefusedBeforeWriteError extends SafeAzureError {}

/**
 * A failed Azure STEP that keeps its category (test-box readiness F3, 2026-10-07).
 *
 * The create path wrapped every Azure failure as `new Error('<step> failed: <safe text>')`. A plain Error is a 500 to
 * the global filter, which never returns a 5xx's text — so a missing permission, a subscription without the network
 * service, a full spot quota and a price below the market all reached the operator as "Internal server error". This
 * keeps the classification on the error so the route can say which one it was. The message is built only from
 * `safeAzureMessage`; the raw Azure text is never carried. `category` is the field the provider seam already reads
 * (`classifyProviderError`), so a typed failure is never re-parsed from its sanitized text.
 */
export class AzureOperationError extends SafeAzureError {
  constructor(
    readonly step: string,
    readonly category: AzureErrorCode,
    message: string,
    /** The HTTP status Azure answered with, if it answered (absent for transport faults). */
    readonly status: number | null = null,
    /** Azure's error code in an allow-listed shape (letters only, e.g. `ResourceNotFound`); never free text. */
    readonly azureCode: string | null = null,
    /** How long Azure asked us to wait (`Retry-After`), bounded to one hour; null when it did not say. */
    readonly retryAfterMs: number | null = null,
  ) {
    super(message);
    this.name = 'AzureOperationError';
  }
}

const RETRY_AFTER_CAP_MS = 3_600_000;

/** `Retry-After` from an Azure SDK error, as milliseconds: delta-seconds or an HTTP date; null when absent or unusable. */
export function retryAfterMsOf(err: unknown, now = Date.now()): number | null {
  const headers = (err as { response?: { headers?: { get?: (n: string) => string | undefined } } } | null)?.response?.headers;
  const raw = typeof headers?.get === 'function' ? headers.get('retry-after') : undefined;
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  const v = raw.trim();
  let ms: number;
  if (/^\d{1,7}$/.test(v)) ms = Number(v) * 1000;
  else {
    const at = Date.parse(v);
    if (!Number.isFinite(at)) return null;
    ms = at - now;
  }
  if (!Number.isFinite(ms) || ms < 0) return 0;
  return Math.min(ms, RETRY_AFTER_CAP_MS);
}

const AZURE_CODE_SHAPE = /^[A-Za-z]{1,64}$/;

/** Wrap a raw Azure failure of `step`. `suffix` must already be safe (it is appended verbatim). */
export function azureOperationError(step: string, err: unknown, suffix = ''): AzureOperationError {
  const e = err as { statusCode?: unknown; code?: unknown } | null;
  const status = typeof e?.statusCode === 'number' ? e.statusCode : null;
  const code = typeof e?.code === 'string' && AZURE_CODE_SHAPE.test(e.code) ? e.code : null;
  return new AzureOperationError(step, classifyAzureError(err), `${step} failed: ${safeAzureMessage(err)}${suffix}`, status, code,
    retryAfterMsOf(err));
}
