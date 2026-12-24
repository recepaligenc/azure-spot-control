/**
 * `gcp-ingest-auth` — the Google-OIDC PUSH verifier + source-binding (design §2, threat G3). One negative test PER
 * verifier check (a)-(e), each asserting BAD_AUTH (the reason the caller maps to 401) with NO side effect, PLUS the
 * source-binding (SUB_MISMATCH) check. The load-bearing assertion: a forged/unsigned token is rejected by (a) BEFORE
 * any claim is trusted — even a claims-perfect token fails if the signature does not verify.
 */
import {
  verifyGcpPushAuth,
  gcpSourceBindingMatches,
  type GcpJwksVerifier,
  type GcpOidcClaims,
  type GcpPushPin,
} from './gcp-ingest-auth';

const PIN: GcpPushPin = {
  audience: 'https://vendor.example/ingest/gcp/ep_abc123',
  pushServiceAccountEmail: 'push-sa@acme-prod.iam.gserviceaccount.com',
  expectedSubscription: 'projects/acme-prod/subscriptions/spot-events-sub',
};
const NOW = Date.parse('2026-06-29T12:00:00Z');
const NOW_S = Math.floor(NOW / 1000);

/** A claims-perfect Google OIDC token body. */
const goodClaims = (): GcpOidcClaims => ({
  iss: 'https://accounts.google.com',
  aud: PIN.audience,
  email: PIN.pushServiceAccountEmail,
  email_verified: true,
  exp: NOW_S + 300,
  iat: NOW_S - 5,
});

const sigOk: GcpJwksVerifier = () => true;
const sigBad: GcpJwksVerifier = () => false;
const TOKEN = 'header.payload.signature';

describe('verifyGcpPushAuth — the FULL Google-OIDC check set (a)-(e), each its own reject (G3)', () => {
  it('accepts a fully valid, signature-verified token from the bound push SA', () => {
    expect(verifyGcpPushAuth(TOKEN, goodClaims(), PIN, NOW, sigOk)).toEqual({ ok: true });
  });

  it('(a) a bad/absent JWT signature → bad-signature, rejected FIRST even with perfect claims (load-bearing)', () => {
    // The claims are perfect; ONLY the signature is bad → still rejected (proves signature is checked, not skipped).
    expect(verifyGcpPushAuth(TOKEN, goodClaims(), PIN, NOW, sigBad)).toEqual({ ok: false, reason: 'bad-signature' });
  });

  it('a missing token → missing (fail closed), no signature call needed', () => {
    expect(verifyGcpPushAuth(undefined, goodClaims(), PIN, NOW, sigOk)).toEqual({ ok: false, reason: 'missing' });
    expect(verifyGcpPushAuth(TOKEN, null, PIN, NOW, sigOk)).toEqual({ ok: false, reason: 'missing' });
  });

  it('(b) a wrong issuer → issuer; a lookalike issuer (substring) does NOT pass (exact match only)', () => {
    expect(verifyGcpPushAuth(TOKEN, { ...goodClaims(), iss: 'https://accounts.google.com.evil.test' }, PIN, NOW, sigOk)).toEqual({
      ok: false,
      reason: 'issuer',
    });
    // both documented Google issuer spellings ARE accepted.
    expect(verifyGcpPushAuth(TOKEN, { ...goodClaims(), iss: 'accounts.google.com' }, PIN, NOW, sigOk)).toEqual({ ok: true });
  });

  it('(c) a wrong/missing per-source audience → audience (a token for ANOTHER source must not pass here)', () => {
    expect(verifyGcpPushAuth(TOKEN, { ...goodClaims(), aud: 'https://vendor.example/ingest/gcp/ep_OTHER' }, PIN, NOW, sigOk)).toEqual({
      ok: false,
      reason: 'audience',
    });
  });

  it('(d) a wrong push-SA email → email; and email_verified=false → email (both required)', () => {
    expect(verifyGcpPushAuth(TOKEN, { ...goodClaims(), email: 'attacker@evil.test' }, PIN, NOW, sigOk)).toEqual({ ok: false, reason: 'email' });
    expect(verifyGcpPushAuth(TOKEN, { ...goodClaims(), email_verified: false }, PIN, NOW, sigOk)).toEqual({ ok: false, reason: 'email' });
  });

  it('(e) an expired token → expired; a future-issued (iat ahead of skew) token → expired', () => {
    expect(verifyGcpPushAuth(TOKEN, { ...goodClaims(), exp: NOW_S - 120 }, PIN, NOW, sigOk)).toEqual({ ok: false, reason: 'expired' });
    expect(verifyGcpPushAuth(TOKEN, { ...goodClaims(), iat: NOW_S + 600 }, PIN, NOW, sigOk)).toEqual({ ok: false, reason: 'expired' });
  });

  it('(e) tolerates a small clock skew (≤60s) on exp — a just-expired token within skew still passes', () => {
    expect(verifyGcpPushAuth(TOKEN, { ...goodClaims(), exp: NOW_S - 30 }, PIN, NOW, sigOk)).toEqual({ ok: true });
  });

  it('fails closed on a misconfigured source (blank pinned audience/SA matches nothing)', () => {
    const blank: GcpPushPin = { audience: '', pushServiceAccountEmail: '', expectedSubscription: '' };
    expect(verifyGcpPushAuth(TOKEN, goodClaims(), blank, NOW, sigOk).ok).toBe(false);
  });
});

describe('gcpSourceBindingMatches — Pub/Sub subscription source-binding (SUB_MISMATCH, design §2)', () => {
  it('matches when the push envelope subscription equals the source binding', () => {
    expect(gcpSourceBindingMatches(PIN, { subscription: PIN.expectedSubscription })).toBe(true);
  });

  it('rejects a mismatched subscription (another org’s source carrying this body)', () => {
    expect(gcpSourceBindingMatches(PIN, { subscription: 'projects/other/subscriptions/evil' })).toBe(false);
  });

  it('fails closed on a missing/blank/non-string subscription, and a blank expected binding', () => {
    expect(gcpSourceBindingMatches(PIN, {})).toBe(false);
    expect(gcpSourceBindingMatches(PIN, { subscription: '' })).toBe(false);
    expect(gcpSourceBindingMatches(PIN, { subscription: 123 })).toBe(false);
    expect(gcpSourceBindingMatches(PIN, null)).toBe(false);
    expect(gcpSourceBindingMatches({ ...PIN, expectedSubscription: '' }, { subscription: 'x' })).toBe(false);
  });
});
