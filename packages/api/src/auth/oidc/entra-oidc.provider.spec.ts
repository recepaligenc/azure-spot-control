import { EntraOidcProvider, entraAuthority, parseEntraClientInfo } from './entra-oidc.provider';

describe('Real Entra transport boundary', () => {
  const original = global.fetch;
  const secret = process.env.AUTH_SSO_CLIENT_SECRET;
  beforeEach(() => { process.env.AUTH_SSO_CLIENT_SECRET = 'test-client-secret'; });
  afterEach(() => { global.fetch = original; if (secret === undefined) delete process.env.AUTH_SSO_CLIENT_SECRET; else process.env.AUTH_SSO_CLIENT_SECRET = secret; });
  const input = { authority: 'https://login.microsoftonline.com/common', clientId: 'app', redirectUri: 'https://app.test/callback', code: 'one-time-code', codeVerifier: 'pkce-verifier' };
  it('performs PKCE code exchange, discards refresh material and refuses HTTP redirects', async () => {
    const call = jest.fn(async () => new Response(JSON.stringify({ id_token: 'id', access_token: 'arm', expires_in: 3600, refresh_token: 'never-store' })));
    global.fetch = call as typeof fetch;
    const result = await new EntraOidcProvider().exchangeCode(input);
    expect(result).toEqual({ idToken: 'id', accessToken: 'arm', expiresIn: 3600 });
    const [url, options] = call.mock.calls[0] as unknown as [URL, RequestInit];
    expect(url.href).toBe('https://login.microsoftonline.com/common/oauth2/v2.0/token');
    expect(options.redirect).toBe('error');
    const body = options.body as URLSearchParams;
    expect(body.get('code_verifier')).toBe(input.codeVerifier); expect(body.get('client_secret')).toBe('test-client-secret');
  });
  it.each(['http://login.microsoftonline.com/common', 'https://evil.test/common', 'https://login.microsoftonline.com@evil.test/common', 'https://login.microsoftonline.com/common?x=y', 'https://login.microsoftonline.com/common/../../other'])('refuses credential destination %s', url => {
    expect(() => entraAuthority(url)).toThrow();
  });
  it('does not leak provider errors or authorization codes', async () => {
    global.fetch = jest.fn(async () => new Response(JSON.stringify({ error_description: 'secret:one-time-code' }), { status: 400 })) as typeof fetch;
    await expect(new EntraOidcProvider().exchangeCode(input)).rejects.toMatchObject({ code: 'oidc-code-invalid' });
    await expect(new EntraOidcProvider().exchangeCode(input)).rejects.not.toThrow('one-time-code');
  });
  it('rejects malformed successful token responses', async () => {
    global.fetch = jest.fn(async () => new Response(JSON.stringify({ id_token: 'id', access_token: 42, expires_in: -1 }))) as typeof fetch;
    await expect(new EntraOidcProvider().exchangeCode(input)).rejects.toMatchObject({ code: 'oidc-token-invalid' });
  });
  it('requests and returns home-account evidence only with explicit token-transport opt-in', async () => {
    const info = { uid: 'home-user', utid: '9188040d-6c67-4c5b-b112-36a304b66dad' };
    const call = jest.fn(async () => new Response(JSON.stringify({ id_token: 'id', client_info: Buffer.from(JSON.stringify(info)).toString('base64url') })));
    global.fetch = call as typeof fetch;
    const provider = new EntraOidcProvider();
    await expect(provider.exchangeCode(input)).resolves.not.toHaveProperty('homeAccount');
    expect((call.mock.calls[0] as unknown as [URL, RequestInit])[1].body).toBeInstanceOf(URLSearchParams);
    expect(((call.mock.calls[0] as unknown as [URL, RequestInit])[1].body as URLSearchParams).has('client_info')).toBe(false);
    await expect(provider.exchangeCode({ ...input, requestClientInfo: true })).resolves.toMatchObject({ homeAccount: info });
    expect(((call.mock.calls[1] as unknown as [URL, RequestInit])[1].body as URLSearchParams).get('client_info')).toBe('1');
  });
  it.each([undefined, null, 42, '', 'not json', 'x'.repeat(4097),
    ...[[], { uid: '', utid: '9188040d-6c67-4c5b-b112-36a304b66dad' }, { uid: 'u', utid: 'common' },
      { uid: 'u'.repeat(257), utid: '9188040d-6c67-4c5b-b112-36a304b66dad' }, { uid: 'u', utid: '9188040d-6c67-4c5b-b112-36a304b66dad', constructor: 'do-not-expose' }]
      .map(value => Buffer.from(JSON.stringify(value)).toString('base64url'))])('rejects malformed client_info %# without including raw content', value => {
    expect(() => parseEntraClientInfo(value)).toThrow('invalid home-account evidence');
    expect(() => parseEntraClientInfo(value)).not.toThrow('do-not-expose');
  });
  it('ignores bounded client_info extensions and returns only uid/utid', () => {
    const base = { uid: 'personal-user', utid: '9188040D-6C67-4C5B-B112-36A304B66DAD' };
    expect(parseEntraClientInfo(Buffer.from(JSON.stringify({ ...base, xms_tdbr: 'EU', extension: 'never-return' })).toString('base64url')))
      .toEqual({ ...base, utid: base.utid.toLowerCase() });
  });

  describe('explicit interactive Azure refresh custody', () => {
    const tenant = 'AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE';
    const renewal = { tenantId: tenant, clientId: 'app', refreshToken: 'held-refresh-token' };
    const respond = (body: Record<string, unknown>, status = 200) => {
      const call = jest.fn(async () => new Response(JSON.stringify(body), { status }));
      global.fetch = call as typeof fetch;
      return call;
    };

    it('returns code-exchange refresh material only when explicitly requested', async () => {
      respond({ id_token: 'id', access_token: 'arm', expires_in: 3600, refresh_token: 'held-refresh-token' });
      const provider = new EntraOidcProvider();
      const azureInput = { ...input, authority: `https://login.microsoftonline.com/${tenant}` };
      await expect(provider.exchangeCode(azureInput)).resolves.not.toHaveProperty('refreshToken');
      await expect(provider.exchangeCode({ ...azureInput, retainRefreshToken: true })).resolves.toEqual({ idToken: 'id', accessToken: 'arm', expiresIn: 3600, refreshToken: 'held-refresh-token' });
    });

    it('permits a successful grant without an optional refresh token', async () => {
      respond({ id_token: 'id', access_token: 'arm', expires_in: 3600 });
      await expect(new EntraOidcProvider().exchangeCode({ ...input, retainRefreshToken: true })).resolves.toEqual({ idToken: 'id', accessToken: 'arm', expiresIn: 3600 });
      await expect(new EntraOidcProvider().refreshAzureToken(renewal)).resolves.toEqual({ accessToken: 'arm', expiresIn: 3600 });
    });

    it.each([null, 42, '', '   ', 'x'.repeat(65_537)])('rejects malformed requested refresh material %# while default exchange discards it', async refreshToken => {
      respond({ id_token: 'id', access_token: 'arm', expires_in: 3600, refresh_token: refreshToken });
      const provider = new EntraOidcProvider();
      await expect(provider.exchangeCode(input)).resolves.not.toHaveProperty('refreshToken');
      await expect(provider.exchangeCode({ ...input, retainRefreshToken: true })).rejects.toMatchObject({ code: 'oidc-token-invalid' });
      await expect(provider.refreshAzureToken(renewal)).rejects.toMatchObject({ code: 'oidc-token-invalid' });
    });

    it('pins the resource tenant and ARM scope, rotates tokens, and needs no ID token on refresh', async () => {
      const call = respond({ access_token: 'new-arm-token', expires_in: 7200, refresh_token: 'rotated-refresh-token' });
      await expect(new EntraOidcProvider().refreshAzureToken(renewal)).resolves.toEqual({ accessToken: 'new-arm-token', expiresIn: 7200, refreshToken: 'rotated-refresh-token' });
      const [url, options] = call.mock.calls[0] as unknown as [URL, RequestInit];
      expect(url.href).toBe(`https://login.microsoftonline.com/${tenant.toLowerCase()}/oauth2/v2.0/token`);
      expect(options.redirect).toBe('error');
      expect(options.signal).toBeDefined();
      expect(Object.fromEntries(options.body as URLSearchParams)).toEqual({
        client_id: 'app', client_secret: 'test-client-secret', grant_type: 'refresh_token',
        refresh_token: 'held-refresh-token', scope: 'https://management.azure.com/user_impersonation',
      });
    });

    it.each(['common', 'organizations', 'consumers', '9188040D-6C67-4C5B-B112-36A304B66DAD', '../../other', 'https://evil.test', '', null])('rejects an unpinned resource tenant %j before network I/O', async tenantId => {
      const call = respond({ access_token: 'unused', expires_in: 3600 });
      await expect(new EntraOidcProvider().refreshAzureToken({ ...renewal, tenantId: tenantId as string })).rejects.toMatchObject({ code: 'oidc-token-invalid' });
      expect(call).not.toHaveBeenCalled();
    });

    it.each([
      { refreshToken: '' }, { refreshToken: ' ' }, { refreshToken: null }, { refreshToken: 'x'.repeat(65_537) },
      { clientId: '' }, { clientId: null }, { clientId: 'x'.repeat(254) },
    ])('rejects malformed renewal inputs %# before network I/O', async override => {
      const call = respond({ access_token: 'unused', expires_in: 3600 });
      await expect(new EntraOidcProvider().refreshAzureToken({ ...renewal, ...override } as typeof renewal)).rejects.toMatchObject({ code: 'oidc-token-invalid' });
      expect(call).not.toHaveBeenCalled();
    });

    it.each([
      { access_token: undefined }, { access_token: '' }, { access_token: ' ' }, { access_token: 42 }, { access_token: 'x'.repeat(65_537) },
      { expires_in: undefined }, { expires_in: 0 }, { expires_in: -1 }, { expires_in: '3600' }, { expires_in: 86_401 }, { expires_in: Infinity },
    ])('refuses invalid successful ARM renewal material %#', async override => {
      respond({ id_token: 'id', access_token: 'arm', expires_in: 3600, ...override });
      await expect(new EntraOidcProvider().refreshAzureToken(renewal)).rejects.toMatchObject({ code: 'oidc-token-invalid' });
      await expect(new EntraOidcProvider().exchangeCode({ ...input, retainRefreshToken: true })).rejects.toMatchObject({ code: 'oidc-token-invalid' });
    });

    it('does not contact Microsoft without its configured confidential-client secret', async () => {
      delete process.env.AUTH_SSO_CLIENT_SECRET;
      const call = respond({ access_token: 'unused', expires_in: 3600 });
      await expect(new EntraOidcProvider().refreshAzureToken(renewal)).rejects.toMatchObject({ code: 'oidc-provider-unavailable' });
      expect(call).not.toHaveBeenCalled();
    });

    it.each([429, 500, 503])('classifies HTTP %s as transient without leaking provider data', async status => {
      respond({ error_description: 'held-refresh-token:provider-secret' }, status);
      const result = new EntraOidcProvider().refreshAzureToken(renewal);
      await expect(result).rejects.toMatchObject({ code: 'oidc-provider-unavailable' });
      await expect(result).rejects.not.toThrow(/held-refresh-token|provider-secret/);
    });

    it('classifies network failure as transient and does not echo transport messages', async () => {
      global.fetch = jest.fn(async () => { throw new Error('held-refresh-token:transport-secret'); }) as typeof fetch;
      const result = new EntraOidcProvider().refreshAzureToken(renewal);
      await expect(result).rejects.toMatchObject({ code: 'oidc-provider-unavailable' });
      await expect(result).rejects.not.toThrow(/held-refresh-token|transport-secret/);
    });

    it('classifies refused renewal as terminal without leaking tokens or error descriptions', async () => {
      respond({ error: 'invalid_grant', error_description: 'held-refresh-token:provider-secret' }, 400);
      const result = new EntraOidcProvider().refreshAzureToken(renewal);
      await expect(result).rejects.toMatchObject({ code: 'oidc-code-invalid' });
      await expect(result).rejects.not.toThrow(/held-refresh-token|provider-secret/);
    });
  });
});
