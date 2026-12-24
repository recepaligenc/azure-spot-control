import { expressAppCredential } from './express-app-credential';
import { expressConfig, EXPRESS_CREDENTIAL_REF } from '../mt-onboarding/express-config';
import type { AccountDoc } from '../repos/accounts.repo';
const tenant='aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const client='11111111-2222-3333-4444-555555555555';
const principal='99999999-8888-7777-6666-555555555555';
const env={EXPRESS_CLIENT_ID:client,EXPRESS_CLIENT_SECRET:'fixture-secret',EXPRESS_CODE_REDIRECT_URI:'https://gateway.example/code',EXPRESS_CONSENT_REDIRECT_URI:'https://gateway.example/consent',APP_BASE_URL:'https://app.example'};
const token=(claims:Record<string,unknown>)=>`e30.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.fixture`;
const account={source:'express-app',azureTenantId:tenant,expressCredential:{v:1,clientId:client,principalId:principal,credentialRef:EXPRESS_CREDENTIAL_REF}} as AccountDoc;
beforeEach(()=>{Object.assign(process.env,env);delete process.env.EXPRESS_APP_CLIENT_ID;});
it('validates explicit callbacks, split-domain browser origin and the canonical client alias',()=>{
  expect(expressConfig(env)?.browserOrigin).toBe('https://app.example');
  expect(expressConfig({...env,EXPRESS_APP_CLIENT_ID:'other'})).toBeNull();
  expect(expressConfig({...env,EXPRESS_CODE_REDIRECT_URI:'http://gateway.example/code'})).toBeNull();
  expect(expressConfig({...env,EXPRESS_CODE_REDIRECT_URI:'https://gateway.example/code?return=bad'})).toBeNull();
  expect(expressConfig({...env,EXPRESS_CREDENTIAL_REF:'vault:other'})).toBeNull();
});
it('uses only the customer-tenant app grant after all installer tokens are gone',async()=>{
  const appToken=jest.fn(async()=>({accessToken:token({tid:tenant,appid:client,oid:principal,aud:'https://management.azure.com/'}),expiresAt:new Date(Date.now()+3600000),scope:'arm',refreshToken:null}));
  const endpoint={appToken,redeem:jest.fn(),redeemIdentity:jest.fn(),refresh:jest.fn()};
  const result=await expressAppCredential(account,endpoint).getToken('https://management.azure.com/.default');
  expect(result?.token).toContain('.fixture');expect(appToken).toHaveBeenCalledWith(tenant);
  expect(endpoint.redeem).not.toHaveBeenCalled();expect(endpoint.redeemIdentity).not.toHaveBeenCalled();expect(endpoint.refresh).not.toHaveBeenCalled();
});
it.each([{tid:'bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee'},{appid:principal},{oid:client},{aud:'https://graph.microsoft.com'},{scp:'user_impersonation'}])('refuses changed or delegated application identity %j',async(change)=>{
  const endpoint={appToken:jest.fn(async()=>({accessToken:token({tid:tenant,appid:client,oid:principal,aud:'https://management.azure.com/',...change}),expiresAt:new Date(Date.now()+3600000),scope:'arm',refreshToken:null})),redeem:jest.fn(),redeemIdentity:jest.fn(),refresh:jest.fn()};
  await expect(expressAppCredential(account,endpoint).getToken('https://management.azure.com/.default')).rejects.toThrow(/identity/);
});
it('rejects a foreign credential reference before contacting the provider',()=>{
  expect(()=>expressAppCredential({...account,expressCredential:{...account.expressCredential!,credentialRef:'vault:foreign'}})).toThrow(/reconnect/);
});
it('does not mint Graph or arbitrary resource tokens',async()=>{
  const endpoint={appToken:jest.fn(),redeem:jest.fn(),redeemIdentity:jest.fn(),refresh:jest.fn()};
  await expect(expressAppCredential(account,endpoint).getToken('https://graph.microsoft.com/.default')).rejects.toThrow(/restricted/);
  expect(endpoint.appToken).not.toHaveBeenCalled();
});
