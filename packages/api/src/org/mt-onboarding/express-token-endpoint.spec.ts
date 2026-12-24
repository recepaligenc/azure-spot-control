import { EntraTokenEndpoint, UnconfiguredTokenEndpoint } from './express-token-endpoint.port';

const originalEnv = { ...process.env };
const redemption = {tenantId:'common',code:'one-time-code',codeVerifier:'pkce-verifier',redirectUri:'https://app.example/code'};
let fetchMock: jest.SpyInstance;

beforeEach(() => {
  Object.assign(process.env,{EXPRESS_CLIENT_ID:'11111111-2222-3333-4444-555555555555',EXPRESS_CLIENT_SECRET:'fixture-secret',
    EXPRESS_CODE_REDIRECT_URI:'https://app.example/code',EXPRESS_CONSENT_REDIRECT_URI:'https://app.example/consent'});
  fetchMock = jest.spyOn(globalThis,'fetch');
});
afterEach(() => { fetchMock.mockRestore(); process.env = {...originalEnv}; });

it('redeems an identity-only response without requiring ARM access, expiry or refresh tokens',async()=>{
  fetchMock.mockResolvedValue(new Response(JSON.stringify({id_token:'signed-routing-id'}),{status:200}));
  await expect(new EntraTokenEndpoint().redeemIdentity(redemption)).resolves.toEqual({idToken:'signed-routing-id'});
  const [url,options] = fetchMock.mock.calls[0] as [string,RequestInit];
  expect(url).toBe('https://login.microsoftonline.com/common/oauth2/v2.0/token');
  const fields = options.body as URLSearchParams;
  expect(fields.get('scope')).toBe('openid profile');
  expect(fields.get('code_verifier')).toBe('pkce-verifier');
  expect(fields.get('redirect_uri')).toBe(redemption.redirectUri);
  expect(options.redirect).toBe('error');
});

it('discards access and refresh tokens returned alongside identity routing proof',async()=>{
  fetchMock.mockResolvedValue(new Response(JSON.stringify({id_token:'signed-routing-id',access_token:'non-arm-access',refresh_token:'unrequested-refresh'}),{status:200}));
  const result=await new EntraTokenEndpoint().redeemIdentity(redemption);
  expect(result).toEqual({idToken:'signed-routing-id'});
  expect(JSON.stringify(result)).not.toMatch(/non-arm-access|unrequested-refresh/);
});

it.each([{}, {id_token:''}, {id_token:' '}, {access_token:'only-access'}, {id_token:123}])('requires identity proof even in an HTTP success (%j)',async body=>{
  fetchMock.mockResolvedValue(new Response(JSON.stringify(body),{status:200}));
  await expect(new EntraTokenEndpoint().redeemIdentity(redemption)).rejects.toThrow('no identity proof');
});

it('never accepts an identity-only grant through the legacy ARM redemption method',async()=>{
  fetchMock.mockResolvedValue(new Response(JSON.stringify({id_token:'signed-routing-id'}),{status:200}));
  await expect(new EntraTokenEndpoint().redeem(redemption)).rejects.toThrow('no access token');
  const fields = (fetchMock.mock.calls[0][1] as RequestInit).body as URLSearchParams;
  expect(fields.get('scope')).toBe('openid profile https://management.azure.com/user_impersonation offline_access');
});

it('sanitizes identity exchange refusals and still refuses an unconfigured deployment',async()=>{
  fetchMock.mockResolvedValue(new Response(JSON.stringify({error:'invalid_grant',error_description:'credential-secret'}),{status:400}));
  await expect(new EntraTokenEndpoint().redeemIdentity(redemption)).rejects.toThrow('Microsoft refused the token request');
  await expect(new UnconfiguredTokenEndpoint().redeemIdentity()).rejects.toThrow('not configured');
});
