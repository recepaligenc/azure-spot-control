import { buildAuthorizationUrl, isLoginHint } from './express-code-exchange';
import { ExpressTokenReader } from './express-token-reader';
import { FakeEntra } from '../../auth/oidc/test-entra';

/**
 * W5c of MS-CONNECT-REMEDIATION (PLAN.md, 2026-10-04): a follow-up Microsoft trip carries the account Microsoft
 * already verified, so a browser with several Microsoft accounts does not show the account picker again. The hint
 * is never identity: a malformed or hostile value is dropped, not encoded.
 */
const base = { tenantId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', clientId: '11111111-2222-3333-4444-555555555555',
  redirectUri: 'https://app.example/code', state: 's', codeChallenge: 'c', purpose: 'arm' as const, selectAccount: false };

describe('login hint on a follow-up Microsoft trip', () => {
  it('adds the verified account as login_hint', () => {
    const url = new URL(buildAuthorizationUrl({ ...base, loginHint: 'owner@contoso.example' }));
    expect(url.searchParams.get('login_hint')).toBe('owner@contoso.example');
    expect(url.searchParams.has('prompt')).toBe(false);
  });

  it.each(['', 'no-at-sign', 'two words@x.example', 'a@b@c', 'ctl\u0007@x.example', `${'a'.repeat(250)}@x.example`])('drops %j', bad => {
    expect(isLoginHint(bad)).toBe(false);
    expect(new URL(buildAuthorizationUrl({ ...base, loginHint: bad })).searchParams.has('login_hint')).toBe(false);
  });

  it('reads the hint from a verified identity token, and only from a verified one', async () => {
    process.env.EXPRESS_CLIENT_ID = base.clientId; process.env.EXPRESS_CLIENT_SECRET = 'secret';
    process.env.EXPRESS_CODE_REDIRECT_URI = 'https://app.example/code'; process.env.EXPRESS_CONSENT_REDIRECT_URI = 'https://app.example/consent';
    const entra = new FakeEntra({ clientId: base.clientId });
    const reader = new ExpressTokenReader({ get: async () => entra.jwks } as never);
    const token = entra.mintIdToken({ tid: base.tenantId, oid: 'o1', nonce: 'n1', email: 'owner@contoso.example' });
    await expect(reader.routingFrom(token, 'n1')).resolves.toEqual({ tid: base.tenantId, loginHint: 'owner@contoso.example' });
    await expect(reader.routingFrom(token, 'another-nonce')).rejects.toThrow();
    // Review F9: the sign-in name, not the mail address, when both exist.
    const both = entra.mintIdToken({ tid: base.tenantId, oid: 'o1', nonce: 'n3', email: 'alias@contoso.example', preferredUsername: 'signin@contoso.example' });
    await expect(reader.routingFrom(both, 'n3')).resolves.toEqual({ tid: base.tenantId, loginHint: 'signin@contoso.example' });
    const noName = entra.mintIdToken({ tid: base.tenantId, oid: 'o1', nonce: 'n2' });
    await expect(reader.routingFrom(noName, 'n2')).resolves.toEqual({ tid: base.tenantId });
  });
});
