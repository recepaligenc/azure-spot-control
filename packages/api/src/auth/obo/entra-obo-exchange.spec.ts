import { EntraOboExchange } from './entra-obo-exchange';
describe('Live OBO exchange transport', () => {
  const original = global.fetch;
  const env = { ...process.env };
  beforeEach(() => { process.env.AUTH_SSO_CLIENT_ID = 'test-app'; process.env.AUTH_SSO_CLIENT_SECRET = 'test-secret'; delete process.env.AUTH_SSO_AUTHORITY; });
  afterEach(() => { global.fetch = original; for (const k of ['AUTH_SSO_CLIENT_ID', 'AUTH_SSO_CLIENT_SECRET', 'AUTH_SSO_AUTHORITY']) { if (env[k] === undefined) delete process.env[k]; else process.env[k] = env[k]; } });
  const input = { tenantId: '11111111-2222-3333-4444-555555555555', subjectToken: 'api-subject', scope: 'https://management.azure.com/user_impersonation' };
  it('uses the backend assertion, tenant and delegated ARM scope', async () => {
    const spy = jest.fn(async () => new Response(JSON.stringify({ token_type: 'Bearer', access_token: 'arm', expires_in: 3600, refresh_token: 'discard' })));
    global.fetch = spy as typeof fetch;
    const result = await new EntraOboExchange().exchange(input);
    expect(result.token).toBe('arm'); expect(result).not.toHaveProperty('refresh_token');
    const [url, options] = spy.mock.calls[0] as unknown as [URL, RequestInit];
    expect(url.pathname).toBe(`/${input.tenantId}/oauth2/v2.0/token`);
    expect((options.body as URLSearchParams).get('assertion')).toBe('api-subject');
    expect((options.body as URLSearchParams).get('requested_token_use')).toBe('on_behalf_of');
  });
  it('maps a claims challenge without leaking claims or provider text', async () => {
    global.fetch = jest.fn(async () => new Response(JSON.stringify({ error: 'interaction_required', claims: 'sensitive-challenge' }), { status: 400 })) as typeof fetch;
    await expect(new EntraOboExchange().exchange(input)).rejects.toMatchObject({ code: 'obo-claims-challenge' });
    await expect(new EntraOboExchange().exchange(input)).rejects.not.toThrow('sensitive-challenge');
  });
  it('rejects a foreign resource scope before network IO', async () => {
    const spy = jest.fn(); global.fetch = spy;
    await expect(new EntraOboExchange().exchange({ ...input, scope: 'https://graph.microsoft.com/.default' })).rejects.toThrow();
    expect(spy).not.toHaveBeenCalled();
  });
});
