// Pure domain classifier for a MULTI-TENANT account's CREDENTIAL health (no I/O — trivially testable, §3.6). The
// org-scoped twin of the legacy `accounts/account-health.ts`, adapted to the mt credential model: the source enum is
// `wif | sp-cert | sp-secret` (NOT the legacy `cli | sp`), and a `wif` account is SECRETLESS (minted at runtime) so
// it has NO stored-secret expiry to warn on. Turns the raw AccountDoc fields (source, last probe result, secret/cert
// expiry) into the typed status the UI badges and an admin summary keys off, with a proactive "expiring soon" window
// so a rotation happens BEFORE the outage — the same contract the finance/observability layers already use for
// `secretExpired`, now surfaced per-account on `GET /mt/accounts`.

export type MtAccountHealthStatus =
  | 'ok'
  | 'token-error' // last sign-in/token probe failed (e.g. wrong/revoked SP, WIF descriptor incomplete)
  | 'role-blocked' // signs in but the role-usable probe failed (403/no usable RBAC role) — DISTINCT from token-error
  // signs in + a DURABLE billed-cost failure (forbidden|unauthorized): spend is UNTRACKED → overpayment risk
  // (owner decision 2026-07-04, PERMISSIONS-AT-CONNECT D4 — reverses the old "cost never changes health" stance).
  // ATTENTION-tier: VMs stay manageable; transient cost failures never escalate.
  | 'cost-blocked'
  | 'secret-expired' // SP client secret/cert is past its expiry — auth WILL fail
  | 'secret-expiring' // SP secret/cert expires within the warning window — rotate soon
  | 'unchecked'; // never probed yet

export interface MtAccountHealth {
  status: MtAccountHealthStatus;
  detail: string;
  secretDaysLeft: number | null; // sp-cert/sp-secret only; negative = days since expiry; null for wif (no stored secret)
}

export interface MtAccountHealthInput {
  source: 'wif' | 'sp-cert' | 'sp-secret' | 'express-app';
  lastError: string | null;
  lastTokenOkAt: Date | null;
  secretExpiresAt: Date | null;
  /** Role-usable probe failure (verify check 2) — sanitized category or null/absent. A signs-in-but-403 account must
   *  never classify green (the incident this field exists for); OPTIONAL so existing callers stay valid. */
  lastRoleError?: string | null;
  /** Billed-cost probe failure (verify check 3) — sanitized reason + STRUCTURED category. Only the DURABLE
   *  categories (forbidden | unauthorized) escalate to `cost-blocked`; `transient` never does. OPTIONAL. */
  lastCostError?: string | null;
  lastCostErrorCategory?: 'forbidden' | 'unauthorized' | 'transient' | null;
  /** Owner acknowledged "cost unavailable on this subscription type" (UNAUTHORIZED only — a grantable
   *  `forbidden` is never acknowledgeable). Suppresses ONLY the cost escalation input; the classifier
   *  recomputes with the remaining inputs (design §4). */
  costAcknowledged?: boolean;
}

const DAY = 86_400_000;
export const MT_SECRET_EXPIRING_SOON_DAYS = 30;

/** Only customer-provided credentials have per-account expiry. Express uses a vendor-managed Vault credential. */
export function mtHasStoredSecret(source: MtAccountHealthInput['source']): boolean {
  return source === 'sp-cert' || source === 'sp-secret';
}

/** Single source of truth for "is the SP secret/cert past its expiry" (inclusive of the exact instant). Mirrors the
 *  finance layer's `isSpSecretExpired` (mt-finance.module.ts) so callers don't re-derive a different boundary. */
export function mtIsSecretExpired(a: Pick<MtAccountHealthInput, 'source' | 'secretExpiresAt'>, nowMs: number): boolean {
  return mtHasStoredSecret(a.source) && a.secretExpiresAt != null && a.secretExpiresAt.getTime() <= nowMs;
}

export function classifyMtAccountHealth(a: MtAccountHealthInput, nowMs: number): MtAccountHealth {
  // SP secret/cert expiry — computed first because an expired secret is the ROOT cause of (and outranks) a generic
  // token error: the fix is "re-key the credential" (owner out-of-band on Azure, then re-store via the credential path).
  let secretDaysLeft: number | null = null;
  if (mtHasStoredSecret(a.source) && a.secretExpiresAt) {
    secretDaysLeft = Math.ceil((a.secretExpiresAt.getTime() - nowMs) / DAY) || 0; // || 0 normalizes -0 → 0
    if (mtIsSecretExpired(a, nowMs)) {
      const detail = secretDaysLeft === 0 ? 'SP credential expired today — re-key it' : `SP credential expired ${-secretDaysLeft}d ago — re-key it`;
      return { status: 'secret-expired', detail, secretDaysLeft };
    }
  }

  // lastError is echoed verbatim into `detail`. The ONLY writer (`recheck`) stores the seam's SANITIZED, secret-free
  // `checkSession` reason (§5.3), so this is safe; keep it that way — never store a raw SDK/MSAL error here.
  if (a.lastError) {
    return { status: 'token-error', detail: a.lastError, secretDaysLeft };
  }

  // Signs in but the role probe failed (403 / no usable RBAC role) — AFTER token-error (a sign-in failure outranks it:
  // the role probe only runs when sign-in succeeds) and BEFORE ok/unchecked (a role-blocked account must never read
  // green — the exact "UI says fine, worker gets 403" incident this status exists for). Sanitized category (§5.3).
  if (a.lastRoleError) {
    return { status: 'role-blocked', detail: a.lastRoleError, secretDaysLeft };
  }

  // Durable cost failure — AFTER role-blocked (a broken role outranks untracked cost) and BEFORE
  // secret-expiring. Requires a CURRENT sign-in (cost evidence without a live token is stale — the
  // unchecked branch below wins for never-probed accounts). An UNAUTHORIZED failure is acknowledgeable
  // (suppresses this input only — recompute continues below); forbidden never is (the grant remedy exists).
  const durableCost = a.lastCostErrorCategory === 'forbidden' || a.lastCostErrorCategory === 'unauthorized';
  const costAcked = a.lastCostErrorCategory === 'unauthorized' && a.costAcknowledged === true;
  if (durableCost && !costAcked && a.lastTokenOkAt != null) {
    const detail =
      a.lastCostErrorCategory === 'unauthorized'
        ? 'billed cost not available on this subscription type — spend untracked; acknowledge in Manage → Verify access'
        : 'billed cost not readable — spend untracked (overpayment risk); grant “Cost Management Reader” on the subscription';
    return { status: 'cost-blocked', detail, secretDaysLeft };
  }

  if (secretDaysLeft !== null && secretDaysLeft <= MT_SECRET_EXPIRING_SOON_DAYS) {
    return { status: 'secret-expiring', detail: `SP credential expires in ${secretDaysLeft}d — rotate soon`, secretDaysLeft };
  }

  if (a.lastTokenOkAt == null) {
    return { status: 'unchecked', detail: 'Not checked yet — run a recheck', secretDaysLeft };
  }

  return {
    status: 'ok',
    detail: costAcked ? 'Healthy — cost unavailable on this subscription type (acknowledged)' : 'Healthy',
    secretDaysLeft,
  };
}
