import { randomBytes, timingSafeEqual } from 'node:crypto';
import { CONNECT_LIMITS } from './connect-time-limits';

/**
 * PURE (§3.6) — the Entra admin-consent round trip for express connect: what we send the customer to, and what we
 * are willing to believe when they come back.
 *
 * WHY THIS FILE EXISTS AT ALL. The express flow previously "confirmed" consent by asking the operator to press a
 * button saying it had happened. That is the consent-bypass this repo already documents in
 * `MtOnboardingService.complete`, which refuses a human-supplied Azure completion because it "would register an
 * account with a fabricated `pending-consent` identity that bypassed EVERY consent check". The fix is not a better
 * button — it is that the ANSWER MUST COME FROM MICROSOFT, tied to a request we issued.
 *
 * WHAT WAS ALREADY HERE, AND WHAT WAS NOT. The bind flow builds a consent URL and stores an anti-CSRF nonce
 * (`entraConsentStateNonce`), and the wizard renders it as a real link — but NOTHING in the repo ever reads that
 * nonce back: `findByStateNonce` has no callers. So the existing flow sends a customer to Microsoft and has no way
 * to receive them. This file supplies the missing half, and deliberately supplies it as PURE functions so the
 * checks can be tested exhaustively rather than only observed in an integration.
 *
 * THE THREE CHECKS, and what each one prevents:
 *  · `state` — single-use and ours. Without it anyone can invoke the callback and claim a consent happened; it is
 *    the whole difference between "Microsoft told us" and "somebody said so".
 *  · `admin_consent=true` — Entra returns the callback on decline too. Treating any arrival as success would read
 *    a refusal as an approval.
 *  · `tenant` equals the tenant the attempt was pinned to — the anti-substitution check. A consent granted in some
 *    OTHER directory is a real consent for the wrong customer, and without this it would be accepted as this one.
 */

/** How long a consent request stays answerable. Short: a customer either approves in one sitting or starts again. */
export const CONSENT_STATE_TTL_MS = CONNECT_LIMITS.expressConsentLegMs;

/** A single-use anti-CSRF `state`. 256 bits — it is the only thing binding a callback to a request we made. */
export const newConsentState = (): string => randomBytes(32).toString('base64url');

export interface ConsentUrlInput {
  /**
   * The directory to pin to, when we ALREADY know it (reconnecting an existing account).
   *
   * NULL IS THE NORMAL CASE, and pinning is the exception — this is a multi-tenant product, so every customer has
   * a different directory and the whole point is that Microsoft tells us which one. A URL that names a directory is
   * a URL that only works for ONE customer.
   *
   * Kept only for the rare identity that cannot be resolved without it (see the authority note below).
   */
  tenantId: string | null;
  /** Our multi-tenant application's client id. */
  clientId: string;
  /** The address Entra is allowed to return to — must match the app registration exactly. */
  redirectUri: string;
  state: string;
  /**
   * The resource admin consent is being asked FOR.
   *
   * REQUIRED by the v2.0 endpoint, and its absence is not a soft failure: live Entra answered
   * `AADSTS900144: The request body must contain the following parameter: 'scope'` and refused to render the consent
   * screen at all (observed 2026-08-09). Defaults to Azure Resource Manager, which is the only thing this product
   * ever needs to act on.
   */
  scope?: string;
}

/** Azure Resource Manager. `.default` means "everything this application has been configured to request", which is
 *  how the v2.0 admin-consent endpoint expresses an app-wide grant. */
export const ARM_CONSENT_SCOPE = 'https://management.azure.com/.default';

/**
 * Build the Entra admin-consent URL.
 *
 * REFUSES rather than emitting a half-formed URL. A consent link missing its `client_id` or `redirect_uri` does not
 * fail politely at Microsoft — it sends the customer to an error page with our name on it, and the flow looks
 * broken rather than unconfigured. The existing bind flow builds `…/adminconsent?state=…` with neither, which is
 * why it could never have completed.
 */
export function buildConsentUrl(input: ConsentUrlInput): string {
  const missing = (['clientId', 'redirectUri', 'state'] as const).filter((k) => !input[k]?.trim());
  if (missing.length) throw new Error(`cannot build a consent URL — missing: ${missing.join(', ')}`);
  // Microsoft accepts a GUID **or a verified domain** here, so both are allowed — but the value becomes a URL PATH
  // SEGMENT, so anything that could escape it is refused rather than encoded away (§5.1).
  if (input.tenantId && !isTenantRef(input.tenantId)) {
    throw new Error('tenantId must be a GUID or a verified domain name');
  }
  if (!isGuid(input.clientId)) throw new Error('clientId must be a GUID');
  if (!/^https:\/\//i.test(input.redirectUri)) throw new Error('redirectUri must be https');

  const q = new URLSearchParams({
    client_id: input.clientId,
    scope: input.scope?.trim() || ARM_CONSENT_SCOPE,
    redirect_uri: input.redirectUri,
    state: input.state,
  });
  /**
   * `organizations` — and Microsoft leaves no choice about it.
   *
   * Admin consent accepts exactly two forms of authority, and `common` is NOT one of them:
   *   `AADSTS9002328: Cannot use /common or /consumers on admin-consent. Please specify the tenant in GUID or
   *    friendly name format OR generically reference it with /organizations.`  (measured 2026-08-09)
   *
   * A previous version reasoned its way to `common` — it accepts more identity types, so it looked strictly better.
   * Microsoft's actual rule is different, which is the whole argument for asking the real system rather than
   * reasoning about it.
   *
   * So the multi-tenant default is `organizations`: it names NO customer, which is the invariant that matters — a
   * URL carrying a directory works for exactly one customer. A directory IS named only when the caller supplies one
   * for an identity Microsoft cannot otherwise resolve, and Microsoft explicitly permits either a GUID or a
   * verified domain there.
   */
  const authority = input.tenantId?.trim() || 'organizations';
  return `https://login.microsoftonline.com/${authority}/v2.0/adminconsent?${q.toString()}`;
}

/** What Entra sends back on the redirect. All strings, all attacker-supplyable until checked. */
export interface ConsentCallbackParams {
  state?: string;
  admin_consent?: string;
  tenant?: string;
  error?: string;
  error_description?: string;
}

export type ConsentVerdict =
  | { ok: true; tenantId: string; needsTenantConfirmation?: boolean }
  | { ok: false; reason: ConsentRejection; declined: boolean };

/** Each rejection means something different to the operator, so none of them are merged. */
export type ConsentRejection =
  | 'state-missing'
  | 'state-mismatch'
  | 'state-expired'
  | 'state-consumed'
  | 'declined'
  | 'tenant-missing'
  | 'tenant-mismatch';

export interface PendingConsent {
  state: string;
  /**
   * The directory this attempt was pinned to, when one was known. NULL for a first connection — the directory then
   * arrives on the callback and is put to the operator for confirmation instead of being silently accepted.
   */
  expectedTenantId: string | null;
  issuedAtMs: number;
  consumedAt: Date | null;
}

/**
 * Decide whether a callback may move the attempt.
 *
 * ORDER MATTERS and is deliberate: `state` is checked FIRST, before anything else is read. Everything else in the
 * query string is attacker-controlled, so validating a tenant or an outcome before establishing that this callback
 * belongs to a request we issued would be reasoning about a stranger's input.
 *
 * A DECLINE IS NOT AN ERROR — it is an answer, and it is reported as one (`declined: true`) so the surface can say
 * "the administrator said no" rather than "something went wrong". Those send an operator to entirely different
 * places.
 */
export function verifyConsentCallback(
  pending: PendingConsent | null,
  params: ConsentCallbackParams,
  nowMs: number,
): ConsentVerdict {
  if (!params.state) return { ok: false, reason: 'state-missing', declined: false };
  if (!pending) return { ok: false, reason: 'state-mismatch', declined: false };
  if (!constantTimeEquals(pending.state, params.state)) {
    return { ok: false, reason: 'state-mismatch', declined: false };
  }
  if (pending.consumedAt) return { ok: false, reason: 'state-consumed', declined: false };
  if (nowMs - pending.issuedAtMs > CONSENT_STATE_TTL_MS) {
    return { ok: false, reason: 'state-expired', declined: false };
  }

  // Entra returns here on a DECLINE as well, with `error=access_denied` and no `admin_consent=True`. Only an
  // explicit true is an approval; anything else — absent, false, "True-ish" — is not.
  if (params.error || String(params.admin_consent).toLowerCase() !== 'true') {
    return { ok: false, reason: 'declined', declined: true };
  }

  // Microsoft always names the directory the consent happened in, so its ABSENCE is a broken callback, not a
  // first-connection case — we would have nothing to record or to confirm.
  if (!params.tenant) return { ok: false, reason: 'tenant-missing', declined: false };

  if (pending.expectedTenantId) {
    // Case-insensitive because Azure does not preserve GUID casing across surfaces (the same lesson the ingest
    // subscription-name check learned against live Azure on 2026-08-09).
    if (params.tenant.trim().toLowerCase() !== pending.expectedTenantId.trim().toLowerCase()) {
      return { ok: false, reason: 'tenant-mismatch', declined: false };
    }
    return { ok: true, tenantId: params.tenant.trim(), needsTenantConfirmation: false };
  }

  /**
   * FIRST CONNECTION — the directory is whatever the administrator signed in to, and we do not pretend to have
   * expected it. It is returned flagged for CONFIRMATION so the operator sees "you approved in <directory> — is
   * that the right one?" before anything is built on it. Someone who administers several directories can approve in
   * the wrong one, and silently connecting it is the failure the pinned GUID was really guarding against.
   */
  return { ok: true, tenantId: params.tenant.trim(), needsTenantConfirmation: true };
}

const GUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
export const isGuid = (s: string): boolean => GUID.test(s.trim());

/** A domain, in the shape Entra verifies them. Deliberately narrow: no slashes, no dots-only, no leading dash. */
const DOMAIN = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/i;

/** Either form Microsoft accepts for the authority segment. */
export const isTenantRef = (s: string): boolean => isGuid(s) || DOMAIN.test(s.trim());

/** Compare without leaking length or position through timing — `state` is the anti-CSRF secret. */
function constantTimeEquals(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}
