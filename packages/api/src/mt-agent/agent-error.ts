/**
 * M9.1 typed error taxonomy (design §5, §3.7 diagnosability). Each error names its CATEGORY + the operation + ids
 * that produced it (sanitized — no secrets, no cross-org names, never the verifierMaterial). A caught error is
 * re-thrown WITH context, never swallowed (§1.1). These map to the HTTP statuses the controller returns; the
 * client sees only the generic `{ error, code }` envelope (the M5/M9 shape) — no existence leak (§2.2).
 */
export type AgentErrorCategory =
  | 'agent-auth' // bad/expired/revoked token or PoP assertion, unknown/disabled kid (401 AGENT_AUTH)
  | 'claim-mismatch' // body vmResourceId/spotOrgNonce ≠ the verified claim (401 CLAIM_MISMATCH)
  | 'unknown-vm' // vmResourceId not in the verified org's subtree (404 — IDOR-safe, never 403)
  | 'org-gate' // the VM is not a managed server of this org / org or account inactive (404/403)
  | 'replay' // a seen jti/nonce inside the window (409 REPLAY — a benign no-op)
  | 'rate-limit' // per-box / per-org token bucket (429)
  | 'validation' // malicious/oversize/unknown-field payload (400)
  | 'body-too-large'; // body cap exceeded (413)

export interface AgentErrorContext {
  operation: string;
  orgId?: string;
  accountId?: string;
  vmResourceId?: string;
  vmId?: string;
  correlationId?: string;
}

/** A typed agent error carrying its category + a sanitized context (op + ids) — never raw cred/SDK text. */
export class AgentError extends Error {
  constructor(
    readonly category: AgentErrorCategory,
    readonly context: AgentErrorContext,
    message?: string,
  ) {
    super(message ?? category);
    this.name = 'AgentError';
  }
}

/** The client-facing { error, code } envelope per category — sanitized; ids never leak to the client. */
export function agentErrorEnvelope(category: AgentErrorCategory): { error: string; code: string } {
  switch (category) {
    case 'agent-auth':
      return { error: 'unauthorized', code: 'AGENT_AUTH' };
    case 'claim-mismatch':
      return { error: 'unauthorized', code: 'CLAIM_MISMATCH' };
    case 'unknown-vm':
      return { error: 'not found', code: 'UNKNOWN_VM' };
    case 'org-gate':
      return { error: 'not found', code: 'UNKNOWN_VM' }; // org-gate failures are surfaced as not-found (no leak)
    case 'replay':
      return { error: 'replayed', code: 'REPLAY' };
    case 'rate-limit':
      return { error: 'rate limited', code: 'RATE_LIMITED' };
    case 'validation':
      return { error: 'bad request', code: 'VALIDATION' };
    case 'body-too-large':
      return { error: 'payload too large', code: 'BODY_TOO_LARGE' };
  }
}

/** The HTTP status each category maps to (the controller translates this; mirrors the M5/M9 envelope). */
export function agentErrorStatus(category: AgentErrorCategory): number {
  switch (category) {
    case 'agent-auth':
    case 'claim-mismatch':
      return 401;
    case 'unknown-vm':
    case 'org-gate':
      return 404;
    case 'replay':
      return 409;
    case 'rate-limit':
      return 429;
    case 'validation':
      return 400;
    case 'body-too-large':
      return 413;
  }
}
