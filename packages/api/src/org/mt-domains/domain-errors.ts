/**
 * The Domains context typed error taxonomy (design §7) — carries op + ids, sanitized (no secret, no cross-org domain
 * name). It IS an `HttpException` so Nest maps it to the right client status, NOT a generic 500; the verbose
 * diagnostic stays on the instance for the structured boundary log. `unverified` ≠ `verify_failed` ≠ `caa_forbidden`
 * ≠ `caa_indeterminate` — the anti-collapse rule (§7), distinct categories drive distinct operator actions.
 */
import { HttpException, HttpStatus } from '@nestjs/common';
import type { DomainErrorCategory } from '../../../../contracts/src/m8-domains';

/** The client-facing HTTP status per category — generic bodies, no existence/owner leak (design §5). */
const STATUS_BY_CATEGORY: Record<DomainErrorCategory, HttpStatus> = {
  domain_taken: HttpStatus.CONFLICT, // 409 — another org proved control first (generic, no owner leak)
  bad_domain: HttpStatus.BAD_REQUEST, // 400
  activator_target_unset: HttpStatus.SERVICE_UNAVAILABLE, // 503 — the installation has no ACTIVATOR_DNS_TARGET
  not_verified: HttpStatus.CONFLICT, // 409 — op requires ownership='verified'
  verify_pending: HttpStatus.OK, // informational — verify ran, TXT not yet resolvable (not an error status)
  verify_failed: HttpStatus.UNPROCESSABLE_ENTITY, // 422 — the challenge itself errored
  reverify_failed: HttpStatus.CONFLICT, // 409
  reverify_rotation_unsatisfied: HttpStatus.CONFLICT, // 409
  takeover_suspected: HttpStatus.CONFLICT, // 409
  host_taken: HttpStatus.CONFLICT, // 409 — the host maps in another org (generic)
  claim_lease_expired: HttpStatus.CONFLICT, // 409 — retryable: the request outlived its host-claim lease (U6-R10)
  dns_cred_missing: HttpStatus.UNPROCESSABLE_ENTITY, // 422
  dns_cred_overbroad: HttpStatus.BAD_REQUEST, // 400 — a wider-than-scope cred is rejected
  acme_rate_limited: HttpStatus.TOO_MANY_REQUESTS, // 429
  check_rate_limited: HttpStatus.TOO_MANY_REQUESTS, // 429 — UI-F-015 live DNS check budget (per domain / per org)
  acme_failed: HttpStatus.BAD_GATEWAY, // 502 — a sanitized upstream ACME failure
  caa_forbidden: HttpStatus.UNPROCESSABLE_ENTITY, // 422 — explicit deny (candid)
  caa_indeterminate: HttpStatus.SERVICE_UNAVAILABLE, // 503 — SERVFAIL → retry, distinct from forbidden
  ct_unexpected_cert: HttpStatus.CONFLICT, // 409 — CT saw a cert M8 did not order
  ns_drift: HttpStatus.CONFLICT, // 409
  apex_misconfig: HttpStatus.UNPROCESSABLE_ENTITY, // 422
  provider_no_alias: HttpStatus.UNPROCESSABLE_ENTITY, // 422
  cross_org: HttpStatus.NOT_FOUND, // 404 — a cross-org id is "not found", never confirmed to exist (IDOR closed)
};

/** A generic client message per category — NEVER includes a secret, a cred, or a cross-org domain name (design §5/§7). */
const MESSAGE_BY_CATEGORY: Record<DomainErrorCategory, string> = {
  claim_lease_expired: 'request expired before it could be applied — retry',
  domain_taken: 'domain already claimed',
  bad_domain: 'invalid domain',
  activator_target_unset: 'custom domains are not set up on this installation: its public address (ACTIVATOR_DNS_TARGET) is missing',
  not_verified: 'domain ownership not verified',
  verify_pending: 'verification pending',
  verify_failed: 'verification failed',
  reverify_failed: 're-verification failed',
  reverify_rotation_unsatisfied: 're-verification proof not published',
  takeover_suspected: 'domain control could not be confirmed',
  host_taken: 'host already mapped',
  dns_cred_missing: 'dns credential missing',
  dns_cred_overbroad: 'dns credential scope too broad',
  acme_rate_limited: 'certificate issuance rate-limited',
  check_rate_limited: 'too many checks — try again in a few minutes',
  acme_failed: 'certificate issuance failed',
  caa_forbidden: 'CAA forbids issuance by this CA',
  caa_indeterminate: 'CAA could not be determined',
  ct_unexpected_cert: 'unexpected certificate observed',
  ns_drift: 'nameserver change detected',
  apex_misconfig: 'apex misconfiguration',
  provider_no_alias: 'provider does not support apex ALIAS/ANAME',
  cross_org: 'not found',
};

export interface DomainErrorIds {
  orgId?: string;
  accountId?: string;
  domainId?: string;
  host?: string;
  correlationId?: string;
}

export class DomainError extends HttpException {
  constructor(
    readonly category: DomainErrorCategory,
    readonly op: string,
    readonly ids: DomainErrorIds = {},
    /** Verbose, sanitized diagnostic for the boundary LOG only — never sent to the client. */
    detail?: string,
  ) {
    super({ error: MESSAGE_BY_CATEGORY[category], code: category }, STATUS_BY_CATEGORY[category]);
    this.name = 'DomainError';
    if (detail) (this as { detail?: string }).detail = detail;
  }

  /** The HTTP status this category maps to (for assertions / structured logs). */
  get httpStatus(): number {
    return STATUS_BY_CATEGORY[this.category];
  }
}
