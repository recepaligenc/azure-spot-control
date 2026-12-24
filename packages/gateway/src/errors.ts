/**
 * Typed gateway errors (§3.7 diagnosability) mapped to the api's error envelope shape (§3.5 — one shape across
 * the platform: `{ statusCode, message }`, matching Nest's default so the SPA handles both edges identically).
 * Category codes are stable machine-readable strings; messages never carry secrets or upstream internals.
 */
export type GatewayErrorCode =
  | 'unauthenticated'
  | 'two_factor_required'
  | 'identity_not_linked'
  | 'no_active_org'
  | 'not_a_member'
  | 'org_missing'
  | 'org_suspended'
  | 'ip_not_allowed'
  | 'csrf_invalid'
  | 'oidc_callback_invalid'
  | 'upstream_unavailable';

const STATUS: Record<GatewayErrorCode, number> = {
  unauthenticated: 401,
  two_factor_required: 401,
  identity_not_linked: 403,
  no_active_org: 403,
  not_a_member: 403,
  org_missing: 404,
  org_suspended: 403,
  ip_not_allowed: 403,
  csrf_invalid: 403,
  oidc_callback_invalid: 400,
  upstream_unavailable: 503,
};

export class GatewayError extends Error {
  readonly statusCode: number;
  constructor(
    readonly code: GatewayErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'GatewayError';
    this.statusCode = STATUS[code];
  }
  toBody(): { statusCode: number; message: string; code: GatewayErrorCode } {
    return { statusCode: this.statusCode, message: this.message, code: this.code };
  }
}
