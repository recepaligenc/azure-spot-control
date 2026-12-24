import {
  signAgentReportToken,
  signPopAssertion,
  verifyAgentReportToken,
  verifyPopAssertion,
  type AgentVerifierKey,
} from './agent-token';
import type { AgentReportTokenClaims, PopAssertionClaims } from '../../../contracts/src/m9-1-devbox-agent';

const NOW = 1_700_000_000;
// In the mocked build the verifier primitive is symmetric (HMAC) — `verifier` IS the per-box key the SERVER holds
// to VERIFY (it never holds a bearer; production swaps this for the asymmetric public key, codex F4). The key also
// carries the row's authority binding — the report-token verifier REBINDS claims to it (the scope-widen defense).
const KEY: AgentVerifierKey = {
  kid: 'k-box1', verifier: 'per-box-verifier-material-xxxxxxxx', enabled: true, revocationEpoch: 3,
  orgId: 'oeng', accountId: 'a1', vmResourceId: '/subs/s/vm1', spotOrgNonce: 'nonce-1',
};
const never = () => false;

const reportClaims: AgentReportTokenClaims = {
  orgId: 'oeng', accountId: 'a1', vmResourceId: '/subs/s/vm1', spotOrgNonce: 'nonce-1',
  kid: 'k-box1', jti: 'r1', iat: NOW, exp: NOW + 900, revocationEpoch: 3,
};
const popClaims: PopAssertionClaims = { kid: 'k-box1', jti: 'p1', iat: NOW, exp: NOW + 60 };

describe('verifyAgentReportToken (§2.2 — the per-box report-token authenticator; the body never sets the tenant)', () => {
  it('accepts a well-formed signed unexpired token → resolves org/account/vm/nonce from the TOKEN claims', () => {
    const tok = signAgentReportToken(reportClaims, KEY.verifier);
    expect(verifyAgentReportToken(tok, KEY, NOW, never)).toEqual({ ok: true, claims: reportClaims });
  });

  it('REJECTS a forged signature (wrong key) → bad_signature, no claims leaked (T2)', () => {
    const tok = signAgentReportToken(reportClaims, 'attacker-key-yyyyyyyyyyyyyyyyyyyy');
    expect(verifyAgentReportToken(tok, KEY, NOW, never)).toEqual({ ok: false, reason: 'bad_signature' });
  });

  it('REJECTS an expired token (T2)', () => {
    const tok = signAgentReportToken({ ...reportClaims, exp: NOW - 1 }, KEY.verifier);
    expect(verifyAgentReportToken(tok, KEY, NOW, never)).toEqual({ ok: false, reason: 'expired' });
  });

  it('REJECTS an unknown kid (no registry row)', () => {
    const tok = signAgentReportToken(reportClaims, KEY.verifier);
    expect(verifyAgentReportToken(tok, null, NOW, never)).toEqual({ ok: false, reason: 'kid_unknown' });
  });

  it('REJECTS a disabled kid (offboarding / abuse → status disabled, immediate revoke lever 1)', () => {
    const tok = signAgentReportToken(reportClaims, KEY.verifier);
    expect(verifyAgentReportToken(tok, { ...KEY, enabled: false }, NOW, never)).toEqual({ ok: false, reason: 'kid_disabled' });
  });

  it('REJECTS a replayed jti inside the window → replayed (T5)', () => {
    const tok = signAgentReportToken(reportClaims, KEY.verifier);
    expect(verifyAgentReportToken(tok, KEY, NOW, (jti) => jti === 'r1')).toEqual({ ok: false, reason: 'replayed' });
  });

  it('REJECTS a token whose revocationEpoch is behind the row (epoch-bump = instant revoke of ALL live tokens)', () => {
    const tok = signAgentReportToken({ ...reportClaims, revocationEpoch: 2 }, KEY.verifier);
    expect(verifyAgentReportToken(tok, KEY, NOW, never)).toEqual({ ok: false, reason: 'revoked' });
  });

  it('REJECTS a self-signed token claiming a FUTURE epoch (EXACT epoch, not just `<` — codex BLOCKER-1)', () => {
    const tok = signAgentReportToken({ ...reportClaims, revocationEpoch: 99 }, KEY.verifier);
    expect(verifyAgentReportToken(tok, KEY, NOW, never)).toEqual({ ok: false, reason: 'revoked' });
  });

  it('REJECTS a WIDENED-scope token (a claim ≠ the agent_keys row binding) → scope_mismatch (codex BLOCKER-1)', () => {
    for (const widen of [{ orgId: 'victim' }, { accountId: 'aX' }, { vmResourceId: '/vmB' }, { spotOrgNonce: 'other' }]) {
      const tok = signAgentReportToken({ ...reportClaims, ...widen }, KEY.verifier);
      expect(verifyAgentReportToken(tok, KEY, NOW, never)).toEqual({ ok: false, reason: 'scope_mismatch' });
    }
  });

  it('REJECTS a token whose exp exceeds the 15-min ceiling (over-long-lived token is not minted/accepted)', () => {
    const tok = signAgentReportToken({ ...reportClaims, exp: NOW + 16 * 60 }, KEY.verifier);
    expect(verifyAgentReportToken(tok, KEY, NOW, never)).toEqual({ ok: false, reason: 'ttl_too_long' });
  });

  it('REJECTS a malformed token (not 3 parts / bad JSON / missing claim)', () => {
    expect(verifyAgentReportToken('a.b', KEY, NOW, never)).toEqual({ ok: false, reason: 'malformed' });
    const noVm = signAgentReportToken({ ...reportClaims, vmResourceId: undefined as unknown as string }, KEY.verifier);
    expect(verifyAgentReportToken(noVm, KEY, NOW, never)).toEqual({ ok: false, reason: 'malformed' });
  });

  // codex MAJOR-2: a token rejected by ANY stateless/scope/revocation check must NOT be recorded in the replay
  // cache. In the mocked HMAC build a compromised agent can self-sign unlimited scope_mismatch/revoked tokens with
  // unique jtis; recording each jti before the scope check would let it grow the single-process replay Map
  // unboundedly (memory DoS) and pollute it with never-valid jtis. The replay-seen predicate is consulted ONLY as
  // the LAST gate, so it is touched solely for a token that has ALREADY passed sig/exp/ttl/revocation/scope.
  it('does NOT consult/record the replay cache for a token rejected on sig/exp/ttl/revocation/scope (codex MAJOR-2)', () => {
    const seen: string[] = [];
    const spy = (jti: string) => { seen.push(jti); return false; };
    const badSig = signAgentReportToken({ ...reportClaims, jti: 'a' }, 'attacker-key-yyyyyyyyyyyyyyyyyyyy');
    const expired = signAgentReportToken({ ...reportClaims, jti: 'b', exp: NOW - 1 }, KEY.verifier);
    const tooLong = signAgentReportToken({ ...reportClaims, jti: 'c', exp: NOW + 16 * 60 }, KEY.verifier);
    const revoked = signAgentReportToken({ ...reportClaims, jti: 'd', revocationEpoch: 2 }, KEY.verifier);
    const widened = signAgentReportToken({ ...reportClaims, jti: 'e', orgId: 'victim' }, KEY.verifier);
    for (const t of [badSig, expired, tooLong, revoked, widened]) verifyAgentReportToken(t, KEY, NOW, spy);
    expect(seen).toEqual([]); // none of the rejected tokens touched the replay cache
    // a token that passes everything else DOES consult the cache (the replay gate still fires for a valid token).
    const valid = signAgentReportToken({ ...reportClaims, jti: 'valid' }, KEY.verifier);
    expect(verifyAgentReportToken(valid, KEY, NOW, spy)).toMatchObject({ ok: true });
    expect(seen).toEqual(['valid']);
  });
});

describe('verifyPopAssertion (§2.3 — the bootstrap PoP enrollment, exp ≤ 60s, single-use)', () => {
  it('accepts a valid single-use PoP assertion signed by the per-box key', () => {
    const a = signPopAssertion(popClaims, KEY.verifier);
    expect(verifyPopAssertion(a, KEY, NOW, never)).toEqual({ ok: true, claims: popClaims });
  });

  it('REJECTS a replayed PoP jti → replayed (T12 — captured assertion cannot be re-used)', () => {
    const a = signPopAssertion(popClaims, KEY.verifier);
    expect(verifyPopAssertion(a, KEY, NOW, (jti) => jti === 'p1')).toEqual({ ok: false, reason: 'replayed' });
  });

  it('REJECTS an EXPIRED (>60s) assertion (T12 — off-box assertion replay fails closed)', () => {
    const a = signPopAssertion({ ...popClaims, exp: NOW - 1 }, KEY.verifier);
    expect(verifyPopAssertion(a, KEY, NOW, never)).toEqual({ ok: false, reason: 'expired' });
  });

  it('REJECTS a PoP exp beyond the 60s ceiling', () => {
    const a = signPopAssertion({ ...popClaims, exp: NOW + 61 }, KEY.verifier);
    expect(verifyPopAssertion(a, KEY, NOW, never)).toEqual({ ok: false, reason: 'ttl_too_long' });
  });

  it('REJECTS a forged PoP signature / disabled kid', () => {
    const forged = signPopAssertion(popClaims, 'wrong-key-zzzzzzzzzzzzzzzzzzzzzzzz');
    expect(verifyPopAssertion(forged, KEY, NOW, never)).toEqual({ ok: false, reason: 'bad_signature' });
    const ok = signPopAssertion(popClaims, KEY.verifier);
    expect(verifyPopAssertion(ok, { ...KEY, enabled: false }, NOW, never)).toEqual({ ok: false, reason: 'kid_disabled' });
  });

  // codex MAJOR-2 (PoP path): a PoP assertion rejected on sig/exp/ttl must NOT record its jti — the replay cache is
  // consulted ONLY as the last gate, so a flood of bad-sig/expired assertions can't grow the Map.
  it('does NOT consult/record the replay cache for a PoP assertion rejected on sig/exp/ttl (codex MAJOR-2)', () => {
    const seen: string[] = [];
    const spy = (jti: string) => { seen.push(jti); return false; };
    const badSig = signPopAssertion({ ...popClaims, jti: 'a' }, 'wrong-key-zzzzzzzzzzzzzzzzzzzzzzzz');
    const expired = signPopAssertion({ ...popClaims, jti: 'b', exp: NOW - 1 }, KEY.verifier);
    const tooLong = signPopAssertion({ ...popClaims, jti: 'c', exp: NOW + 61 }, KEY.verifier);
    for (const a of [badSig, expired, tooLong]) verifyPopAssertion(a, KEY, NOW, spy);
    expect(seen).toEqual([]);
    const valid = signPopAssertion({ ...popClaims, jti: 'valid' }, KEY.verifier);
    expect(verifyPopAssertion(valid, KEY, NOW, spy)).toMatchObject({ ok: true });
    expect(seen).toEqual(['valid']);
  });
});
