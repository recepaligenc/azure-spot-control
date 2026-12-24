import { AgentError, agentErrorEnvelope, agentErrorStatus, type AgentErrorCategory } from './agent-error';

describe('AgentError taxonomy (§5 — typed category → sanitized envelope + status; no existence leak)', () => {
  const cases: Array<[AgentErrorCategory, number, string]> = [
    ['agent-auth', 401, 'AGENT_AUTH'],
    ['claim-mismatch', 401, 'CLAIM_MISMATCH'],
    ['unknown-vm', 404, 'UNKNOWN_VM'],
    ['org-gate', 404, 'UNKNOWN_VM'], // org-gate is surfaced as not-found (no leak)
    ['replay', 409, 'REPLAY'],
    ['rate-limit', 429, 'RATE_LIMITED'],
    ['validation', 400, 'VALIDATION'],
    ['body-too-large', 413, 'BODY_TOO_LARGE'],
  ];

  it.each(cases)('category %s → status %i + code %s', (cat, status, code) => {
    expect(agentErrorStatus(cat)).toBe(status);
    expect(agentErrorEnvelope(cat).code).toBe(code);
  });

  it('the envelope NEVER carries an id/secret/cross-org name (only { error, code })', () => {
    const env = agentErrorEnvelope('claim-mismatch');
    expect(Object.keys(env).sort()).toEqual(['code', 'error']);
  });

  it('an AgentError carries its category + sanitized context for the boundary log (not the client)', () => {
    const e = new AgentError('org-gate', { operation: 'agent.report', orgId: 'oeng', vmResourceId: '/x' }, 'gate fail');
    expect(e.category).toBe('org-gate');
    expect(e.context.orgId).toBe('oeng');
    expect(e.name).toBe('AgentError');
  });

  it('a 404 org-gate + a 404 unknown-vm look IDENTICAL to the client (IDOR-safe, no differential signal)', () => {
    expect(agentErrorEnvelope('org-gate')).toEqual(agentErrorEnvelope('unknown-vm'));
    expect(agentErrorStatus('org-gate')).toBe(agentErrorStatus('unknown-vm'));
  });
});
