/**
 * The Access context typed error taxonomy (design §6) — carries op + ids, sanitized (no secret, no cross-org NSG/box
 * name). It IS an `HttpException` so Nest maps it to the right client status, NOT a generic 500; the verbose
 * diagnostic stays on the instance for the structured boundary log. The categories are DISTINCT (anti-collapse, §6):
 * `activator_source_unknown` ≠ `shared_nsg` ≠ `nsg_forbidden` ≠ `cidr_too_broad` — each drives a distinct operator
 * action. Mirrors the M8 `DomainError` shape.
 */
import { HttpException, HttpStatus } from '@nestjs/common';
import type { NetworkErrorCategory } from '../../../../contracts/src/m10-access-modes';

const STATUS_BY_CATEGORY: Record<NetworkErrorCategory, HttpStatus> = {
  activator_source_unknown: HttpStatus.UNPROCESSABLE_ENTITY, // 422 — cannot lock down without a verified activator
  shared_nsg: HttpStatus.UNPROCESSABLE_ENTITY, // 422 — needs a dedicated NIC-scoped managed NSG first
  nsg_forbidden: HttpStatus.FORBIDDEN, // 403 — the role lacks network read
  cidr_too_broad: HttpStatus.BAD_REQUEST, // 400 — a /0 / * / Internet source
  cross_org_nsg: HttpStatus.UNPROCESSABLE_ENTITY, // 422 — refused to mutate a cross-org/shared container
  mode_unsupported_on_cloud: HttpStatus.UNPROCESSABLE_ENTITY, // 422 — private mode not realized for this cloud
  private_infra_unavailable: HttpStatus.UNPROCESSABLE_ENTITY, // 422
  apply_not_converged: HttpStatus.BAD_GATEWAY, // 502 — a live apply's post-observe didn't match intent
  invalid_app_ports: HttpStatus.BAD_REQUEST, // 400 — a malformed app surface
  gate_d_required: HttpStatus.FORBIDDEN, // 403 — a live mutator reached without the owner GATE-D flag
  cross_org: HttpStatus.NOT_FOUND, // 404 — a cross-org id is "not found", never confirmed to exist (IDOR closed)
};

const MESSAGE_BY_CATEGORY: Record<NetworkErrorCategory, string> = {
  activator_source_unknown: 'activator source not onboarded',
  shared_nsg: 'cannot lock down: shared/subnet network container',
  nsg_forbidden: 'network read forbidden',
  cidr_too_broad: 'source CIDR too broad',
  cross_org_nsg: 'refusing to mutate a shared or cross-org network container',
  mode_unsupported_on_cloud: 'access mode unsupported on this cloud',
  private_infra_unavailable: 'private access infra unavailable',
  apply_not_converged: 'lockdown did not converge',
  invalid_app_ports: 'invalid app ports',
  gate_d_required: 'live network mutation requires owner approval',
  cross_org: 'not found',
};

export interface NetworkErrorIds {
  orgId?: string;
  accountId?: string;
  boxAzureId?: string;
  ruleName?: string;
  correlationId?: string;
}

export class NetworkError extends HttpException {
  constructor(
    readonly category: NetworkErrorCategory,
    readonly op: string,
    readonly ids: NetworkErrorIds = {},
    /** Verbose, sanitized diagnostic for the boundary LOG only — never sent to the client. */
    detail?: string,
  ) {
    super({ error: MESSAGE_BY_CATEGORY[category], code: category }, STATUS_BY_CATEGORY[category]);
    this.name = 'NetworkError';
    if (detail) (this as { detail?: string }).detail = detail;
  }

  get httpStatus(): number {
    return STATUS_BY_CATEGORY[this.category];
  }
}

/** The runtime GATE-D guard signal (§8.1) — a live mutator was invoked without the explicit owner GATE-D flag. */
export class GateDRequiredError extends NetworkError {
  constructor(op: string, ids: NetworkErrorIds = {}) {
    super('gate_d_required', op, ids, `live network mutation '${op}' blocked: IDLEZERO_ALLOW_LIVE_NETWORK_MUTATION is not set`);
    this.name = 'GateDRequiredError';
  }
}
