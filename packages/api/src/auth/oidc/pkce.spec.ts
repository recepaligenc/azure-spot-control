import { createHash } from 'node:crypto';
import { buildAuthorizeUrl, codeChallengeS256, generateCodeVerifier, generateNonce, generateState } from './pkce';

describe('PKCE + state/nonce (RFC 7636 + OIDC anti-forgery)', () => {
  it('a code verifier is high-entropy base64url (43 chars from 32 bytes) and unique per call', () => {
    const a = generateCodeVerifier();
    const b = generateCodeVerifier();
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(a).not.toBe(b);
  });

  it('codeChallengeS256 = base64url(SHA-256(verifier)) — the exact RFC 7636 §4.2 transform', () => {
    const verifier = 'test-verifier-value';
    const expected = createHash('sha256').update(verifier).digest().toString('base64url');
    expect(codeChallengeS256(verifier)).toBe(expected);
  });

  it('state and nonce are unguessable and unique per call', () => {
    expect(generateState()).not.toBe(generateState());
    expect(generateNonce()).not.toBe(generateNonce());
    expect(generateState()).toMatch(/^[A-Za-z0-9_-]{32}$/);
  });

  it('buildAuthorizeUrl carries response_type=code, S256 challenge, state, nonce, scopes', () => {
    const url = new URL(
      buildAuthorizeUrl({
        authority: 'https://login.microsoftonline.com/organizations',
        clientId: 'client-1',
        redirectUri: 'https://app.example/api/auth/oidc/callback',
        scopes: ['openid', 'profile', 'email', 'api://backend/user_impersonation'],
        state: 'state-1',
        nonce: 'nonce-1',
        codeChallenge: 'chal-1',
      }),
    );
    expect(url.pathname).toBe('/organizations/oauth2/v2.0/authorize');
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('client_id')).toBe('client-1');
    expect(url.searchParams.get('redirect_uri')).toBe('https://app.example/api/auth/oidc/callback');
    expect(url.searchParams.get('code_challenge')).toBe('chal-1');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('state')).toBe('state-1');
    expect(url.searchParams.get('nonce')).toBe('nonce-1');
    expect(url.searchParams.get('scope')).toContain('openid');
    expect(url.searchParams.get('scope')).toContain('user_impersonation'); // OBO-ready API scope (§3b step 1)
  });
});
