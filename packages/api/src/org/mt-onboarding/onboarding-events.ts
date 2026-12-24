/**
 * The onboarding context's async event-emitter seam + typed error taxonomy (§3.7 / §3.8 / design §7).
 *
 * East-west stays async over the broker; this is the narrow named seam the service publishes through (an in-process
 * bus stands in until the service is split — §3.8 modular-monolith). Every `onboarding.*` event carries a
 * `correlationId` threaded from the org-admin action so one onboarding is traceable end-to-end (design §7).
 *
 * The typed error carries the operation + ids and is SANITIZED (no ExternalId value, no token, no cross-org name —
 * `safeAzureMessage`-style) so a caught cloud error is re-thrown WITH context, never bare, never raw SDK text.
 */
import { HttpException, HttpStatus } from '@nestjs/common';
import type { OnboardingEventV1 } from '../../../../contracts/src/m7-onboarding';
import { BoundedEventSink } from '../../common/bounded-event-sink';

export interface OnboardingEvents {
  /**
   * Publish a versioned event.
   *
   * ⚠ KEYING BY `orgId` IS NOT TENANT ISOLATION (corrected 2026-07-27 — the previous wording claimed it was). A
   * broker partition key gives ROUTING and PER-KEY ORDERING; a consumer group still receives partitions carrying
   * many orgs. Isolation comes from the consumer authorizing and scoping EVERY operation by the envelope's `orgId`
   * — or from genuinely per-tenant topics plus broker ACLs. Treating the key as a boundary is how a consumer ends
   * up trusting a stream it never checked.
   *
   * The in-process stand-in does NOT partition (U6, 2026-07-27): it keeps ONE bounded diagnostic buffer holding every
   * org's events. That is not a disclosure today because nothing reads the buffer in production, but the guarantee
   * belongs to the broker implementation, not to this default — so any future reader must filter by `orgId` itself
   * rather than trusting the buffer to be single-org.
   */
  emit(event: OnboardingEventV1): void;
}

export const ONBOARDING_EVENTS = Symbol('ONBOARDING_EVENTS');

/** A default in-process emitter (the §3.8 modular-monolith bus stand-in) — boundary log, no swallow. */
export class InProcessOnboardingEvents implements OnboardingEvents {
  private readonly sink: BoundedEventSink<OnboardingEventV1>;
  constructor(cap?: number) {
    // U6: bounded — the array-backed sink grew for the process lifetime and nothing drained it in production.
    this.sink = new BoundedEventSink<OnboardingEventV1>(cap);
  }
  emit(event: OnboardingEventV1): void {
    this.sink.push(event);
  }
  /** Drain the published events (diagnostics / tests). */
  drain(): OnboardingEventV1[] {
    return this.sink.drain();
  }

  /** How many were discarded to stay within the cap. Exposed so a truncated view can never read as
   *  complete (U6 — the count existed but was private, which made the 'callers can see the drops' claim false). */
  get droppedCount(): number {
    return this.sink.droppedCount;
  }
}

/**
 * The onboarding typed-error category set (design §7). Each maps to a precise client status; the PUBLIC message is
 * generic per-category (no id/secret leak), the verbose diagnostic stays on the instance for the boundary log.
 */
export type OnboardingErrorCategory =
  | 'bind_not_found' // 404 — unknown bind (or another org's bind — never confirmed to exist)
  | 'bind_expired' // 409 — the TTL elapsed (A3 replay-window close)
  | 'bind_cross_org' // 409 — the session's active org ≠ bind.orgId (install-hijack, A3)
  | 'bind_already_completed' // 409 — a terminal/consumed bind cannot complete again
  | 'account_mismatch' // 422 — the applied account ≠ the bound expected account
  | 'external_id_mismatch' // 422 — wrong/absent ExternalId (A1)
  | 'audience_mismatch' // 422 — WIF audience confusion (A2)
  | 'consent_state_invalid' // 400 — forged/absent/replayed Azure consent state, or tenant/redirect mismatch (A4)
  | 'provider_mismatch' // 422 — the complete body arm ≠ bind.provider, or >1 arm (A13)
  | 'tier_insufficient' // 403 — a capability-tier escalation attempt (A6)
  | 'permission_insufficient' // 200-with-needs-attention boundary (kept for typed logs)
  | 'id_grammar' // 422 — a customer id failed grammar validation (A8)
  | 'secret_blocked' // 400 — a `cli`/secret path rejected in multi-tenant mode
  | 'dangling_grant' // 409 — a re-onboard blocked by an unresolved dangling grant (A14)
  | 'rate_limited'; // 429 — bind-lookup/complete enumeration (A1)

const STATUS_BY_CATEGORY: Record<OnboardingErrorCategory, HttpStatus> = {
  bind_not_found: HttpStatus.NOT_FOUND,
  bind_expired: HttpStatus.CONFLICT,
  bind_cross_org: HttpStatus.CONFLICT,
  bind_already_completed: HttpStatus.CONFLICT,
  account_mismatch: HttpStatus.UNPROCESSABLE_ENTITY,
  external_id_mismatch: HttpStatus.UNPROCESSABLE_ENTITY,
  audience_mismatch: HttpStatus.UNPROCESSABLE_ENTITY,
  consent_state_invalid: HttpStatus.BAD_REQUEST,
  provider_mismatch: HttpStatus.UNPROCESSABLE_ENTITY,
  tier_insufficient: HttpStatus.FORBIDDEN,
  permission_insufficient: HttpStatus.UNPROCESSABLE_ENTITY,
  id_grammar: HttpStatus.UNPROCESSABLE_ENTITY,
  secret_blocked: HttpStatus.BAD_REQUEST,
  dangling_grant: HttpStatus.CONFLICT,
  rate_limited: HttpStatus.TOO_MANY_REQUESTS,
};

/**
 * A typed onboarding error carrying the operation + ids (re-thrown WITH context, never swallowed — §1.1/§3.7). It
 * IS an `HttpException` so Nest maps it to the right client status; the PUBLIC body is sanitized (never an
 * ExternalId/token/cross-org name), the diagnostic ids stay on the instance for the structured boundary log.
 */
export class OnboardingError extends HttpException {
  readonly category: OnboardingErrorCategory;
  readonly op: string;
  readonly ids: { orgId?: string; accountId?: string; bindId?: string; provider?: string };
  constructor(
    category: OnboardingErrorCategory,
    op: string,
    ids: { orgId?: string; accountId?: string; bindId?: string; provider?: string } = {},
    detail?: string,
  ) {
    super({ error: `onboarding ${category}`, code: category }, STATUS_BY_CATEGORY[category]);
    this.name = 'OnboardingError';
    this.category = category;
    this.op = op;
    this.ids = ids;
    // keep the verbose diagnostic on the instance (sanitized — no secrets) for the boundary log only
    if (detail) (this as { detail?: string }).detail = detail;
  }
}

export function statusForOnboardingCategory(category: OnboardingErrorCategory): HttpStatus {
  return STATUS_BY_CATEGORY[category];
}
