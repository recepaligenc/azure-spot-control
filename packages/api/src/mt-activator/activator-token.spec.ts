import { signActivatorToken, verifyActivatorToken, type ActivatorKeyRecord, type ActivatorTokenClaims } from './activator-token';

const NOW = 1_700_000_000;
// The activator_keys ROW carries the authority binding ({orgId, accountId}); the token verifier REBINDS the token's
// tenant claims to it (the scope-widen defense — a connector's kid wakes only its own org/account).
const KEY: ActivatorKeyRecord = { kid: 'k1', orgId: 'oeng', accountId: 'a1', secret: 'connector-secret-xxxxxxxxxxxxxxxx', enabled: true, revocationEpoch: 5 };
const baseClaims: ActivatorTokenClaims = { orgId: 'oeng', accountId: 'a1', kid: 'k1', jti: 'n1', iat: NOW, exp: NOW + 120, revocationEpoch: 5 };
const never = () => false;

describe('verifyActivatorToken (§3.1.1 — the non-session org authority; the body never sets the tenant)', () => {
  it('accepts a well-formed, signed, unexpired token → resolves the org/account from the TOKEN', () => {
    const tok = signActivatorToken(baseClaims, KEY.secret);
    const r = verifyActivatorToken(tok, KEY, NOW, never);
    expect(r).toEqual({ ok: true, claims: baseClaims });
  });

  it('REJECTS a forged signature (wrong secret) → bad_signature, no claims leaked', () => {
    const tok = signActivatorToken(baseClaims, 'attacker-secret-yyyyyyyyyyyyyyyyy');
    expect(verifyActivatorToken(tok, KEY, NOW, never)).toEqual({ ok: false, reason: 'bad_signature' });
  });

  it('REJECTS an expired token', () => {
    const tok = signActivatorToken({ ...baseClaims, exp: NOW - 1 }, KEY.secret);
    expect(verifyActivatorToken(tok, KEY, NOW, never)).toEqual({ ok: false, reason: 'expired' });
  });

  it('REJECTS an unknown kid (no key record)', () => {
    const tok = signActivatorToken(baseClaims, KEY.secret);
    expect(verifyActivatorToken(tok, null, NOW, never)).toEqual({ ok: false, reason: 'kid_unknown' });
  });

  it('REJECTS a disabled kid (immediate revocation lever 1)', () => {
    const tok = signActivatorToken(baseClaims, KEY.secret);
    expect(verifyActivatorToken(tok, { ...KEY, enabled: false }, NOW, never)).toEqual({ ok: false, reason: 'kid_disabled' });
  });

  it('REJECTS a replayed jti inside the window (immediate revocation lever 2)', () => {
    const tok = signActivatorToken(baseClaims, KEY.secret);
    expect(verifyActivatorToken(tok, KEY, NOW, (jti) => jti === 'n1')).toEqual({ ok: false, reason: 'replayed' });
  });

  it('REJECTS a token whose revocationEpoch is behind the key current epoch (epoch-bump revocation lever 3)', () => {
    const tok = signActivatorToken({ ...baseClaims, revocationEpoch: 4 }, KEY.secret);
    expect(verifyActivatorToken(tok, KEY, NOW, never)).toEqual({ ok: false, reason: 'revoked' });
  });

  it('REJECTS a token claiming a FUTURE revocationEpoch (exact-match, not `<` — a self-signed bump-survivor)', () => {
    // The old `<` check let a compromised-secret token claim `revocationEpoch:999` and survive every real bump.
    // Exact equality (design §3.1.1 step 3) rejects it: a bump makes claims.epoch ≠ key.epoch → revoked.
    const tok = signActivatorToken({ ...baseClaims, revocationEpoch: 999 }, KEY.secret);
    expect(verifyActivatorToken(tok, KEY, NOW, never)).toEqual({ ok: false, reason: 'revoked' });
  });

  it('REJECTS a CROSS-ORG widened token — a stolen connector secret signing {kid:k1, orgId:OTHER} (the cross-org breach close)', () => {
    // The MVP HMAC primitive is symmetric: holding org A's connector secret, an attacker signs a token claiming a
    // DIFFERENT org. Since org B + its account exist, ONLY the row-rebind stops this from waking/writing into o_B_*.
    const widened = signActivatorToken({ ...baseClaims, orgId: 'victim-org' }, KEY.secret);
    expect(verifyActivatorToken(widened, KEY, NOW, never)).toEqual({ ok: false, reason: 'scope_mismatch' });
  });

  it('REJECTS a CROSS-ACCOUNT widened token — same org but a DIFFERENT accountId than the key row binding', () => {
    const widened = signActivatorToken({ ...baseClaims, accountId: 'victim-account' }, KEY.secret);
    expect(verifyActivatorToken(widened, KEY, NOW, never)).toEqual({ ok: false, reason: 'scope_mismatch' });
  });

  it('the scope rebind is to the ROW, not the token — a token matching the key row {orgId,accountId} is accepted', () => {
    // sanity: the legitimate connector (token tenant == row tenant) still passes after the rebind gate was added.
    const tok = signActivatorToken(baseClaims, KEY.secret);
    expect(verifyActivatorToken(tok, KEY, NOW, never)).toEqual({ ok: true, claims: baseClaims });
  });

  it('REJECTS a malformed token (not 3 parts / bad JSON / missing claim)', () => {
    expect(verifyActivatorToken('not.a.jwt.token', KEY, NOW, never)).toEqual({ ok: false, reason: 'malformed' });
    expect(verifyActivatorToken('aaa.bbb', KEY, NOW, never)).toEqual({ ok: false, reason: 'malformed' });
    const noOrg = signActivatorToken({ ...baseClaims, orgId: undefined as unknown as string }, KEY.secret);
    expect(verifyActivatorToken(noOrg, KEY, NOW, never)).toEqual({ ok: false, reason: 'malformed' });
  });

  it('REJECTS an iat far in the future (not yet valid, beyond skew)', () => {
    const tok = signActivatorToken({ ...baseClaims, iat: NOW + 1000 }, KEY.secret);
    expect(verifyActivatorToken(tok, KEY, NOW, never)).toEqual({ ok: false, reason: 'not_yet_valid' });
  });
});
