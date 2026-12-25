import { AllowedNames } from '../src/azure/ownership-names';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { createHash } from 'node:crypto';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { seedUser } from './seed-user';
import { assertMongoIfRequired } from './mongo-guard';
import { MongoService } from '../src/mongo/mongo.service';
import { OrgStore } from '../src/org/org-store';
import { CryptoService } from '../src/crypto/crypto.service';
import { AuthService } from '../src/auth/auth.service';
import { EXPRESS_ARM_PORT, type ExpressArmPort } from '../src/org/mt-onboarding/express-connect.service';
import { EXPRESS_TOKEN_ENDPOINT } from '../src/org/mt-onboarding/express-token-endpoint.port';
import { ExpressTokenReader } from '../src/org/mt-onboarding/express-token-reader';
import { ExpressAttemptRepo, type ExpressAttemptDoc } from '../src/org/mt-onboarding/express-attempt.repo';
import { ExpressGrantOperationRepo } from '../src/org/mt-onboarding/express-grant-operation.repo';
import { ExpressGrantError } from '../src/org/mt-onboarding/express-grant-error';
import { ExpressGrantGatedError } from '../src/org/mt-onboarding/express-grant-gate';
import { EntraOidcProvider } from '../src/auth/oidc/entra-oidc.provider';
import { FakeEntra } from '../src/auth/oidc/test-entra';
import { ExpressRecoveryService } from '../src/org/mt-onboarding/express-recovery.service';
import { expressAppCredential } from '../src/org/mt-reconcile/express-app-credential';
import { MongoAccountsRepo, type AccountDoc } from '../src/org/repos/accounts.repo';
import type { OrgContext } from '../src/org/org.service';
import type { ExpressGrantJournalEntryV2 } from '../../contracts/src/m7-express-connect';

// Real HTTP/auth/CSRF + real Mongo transactions, fake provider seams only. No Azure calls or live RBAC flag.
const tenant='aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',sub='11111111-2222-3333-4444-555555555555';
const client='99999999-8888-7777-6666-555555555555',principal='eeeeeeee-1111-2222-3333-444444444444';
const scope=`/subscriptions/${sub}/resourceGroups/rg-fixture`,origin='https://app.example';
const jwt=(claims:Record<string,unknown>)=>`e30.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.fixture`;
const appToken=jest.fn(async()=>({accessToken:jwt({tid:tenant,appid:client,oid:principal,aud:'https://management.azure.com/'}),expiresAt:new Date(Date.now()+3600000),scope:'arm',refreshToken:null}));
const redeem=jest.fn(async()=>({accessToken:'fixture-installer-bearer',refreshToken:'fixture-refresh',idToken:'fixture-signed-id',expiresAt:new Date(Date.now()+3600000),scope:'arm'}));
const redeemIdentity=jest.fn(async()=>({idToken:'fixture-identity-only'}));
const sourceOid='11111111-aaaa-bbbb-cccc-222222222222';
const identity: { tenantFrom: jest.Mock; identityFrom: jest.Mock; routingFrom: jest.Mock } = {tenantFrom:jest.fn(async()=>tenant),identityFrom:jest.fn(async()=>({tid:tenant,oid:sourceOid})),
  // Delegates to tenantFrom so a test steering the directory through tenantFrom still steers identity routing.
  routingFrom:jest.fn(async (token: string, nonce: string) => ({ tid: await identity.tenantFrom(token, nonce) }))};
const endpoint={redeem,redeemIdentity,refresh:jest.fn(),appToken};
const evidence={v:1 as const,roleDefinitionId:'role-fixture',assignmentId:'assignment-fixture',scope,verifiedAt:new Date().toISOString()};
const entry:ExpressGrantJournalEntryV2={key:'machine',scope,roleDefinitionId:'role-fixture',assignmentId:'assignment-fixture',principalId:principal,stage:'verified',ownership:'created',at:new Date().toISOString()};
const grant=jest.fn<ReturnType<ExpressArmPort['grant']>,Parameters<ExpressArmPort['grant']>>();
const grantReadiness=jest.fn<ReturnType<ExpressArmPort['grantReadiness']>,[]>(()=> 'ready');
const arm:ExpressArmPort={grantReadiness,discover:jest.fn(async(_o,_a,chosen)=>({v:1 as const,subscriptionId:chosen||'',subscriptions:[{subscriptionId:sub,displayName:'Fixture subscription'}],visibleResourceGroups:chosen?['rg-fixture']:[],signerCanAssignRoles:true,observedAt:new Date().toISOString()})),grant};
Object.assign(process.env,{MAX_ORGS_PER_USER:'50',APP_BASE_URL:origin,EXPRESS_CLIENT_ID:client,EXPRESS_CLIENT_SECRET:'fixture-app-secret',EXPRESS_CODE_REDIRECT_URI:'https://app.example/api/mt/express/oauth/code-callback',EXPRESS_CONSENT_REDIRECT_URI:'https://app.example/api/mt/express/oauth/consent-callback',EXPRESS_HANDOFF_CODE_REDIRECT_URI:'https://app.example/api/mt/express/handoff/code-callback'});
Object.assign(process.env,{AZURE_INTERACTIVE_ENABLED:'true',AUTH_SSO_CLIENT_ID:client,AUTH_SSO_CLIENT_SECRET:'fixture-interactive-secret',AZURE_INTERACTIVE_REDIRECT_URI:'https://app.example/api/mt/azure-interactive/callback'});
delete process.env.EXPRESS_APP_CLIENT_ID;delete process.env.ALLOW_LIVE_ROLE_GRANT;
const originalFetch=global.fetch;

describe('Express V2 code → consent → selected scope → app-only account',()=>{
  let app:INestApplication,mongo:MongoService,store:OrgStore,attempts:ExpressAttemptRepo,operations:ExpressGrantOperationRepo;
  let entra:FakeEntra,codeSequence=0;
  const pw='Sup3r-Secret-Pw!';
  beforeAll(async()=>{
    entra=new FakeEntra({clientId:client});
    global.fetch=jest.fn(async input=>{
      const url=new URL(String(input));
      if(url.origin!=='https://management.azure.com')throw new Error('unexpected external request in Express HTTP fixture');
      return new Response(JSON.stringify({value:url.pathname==='/subscriptions'?[{subscriptionId:sub}]:url.pathname.endsWith('/resourcegroups')?[{name:'rg-fixture'}]:[{tenantId:tenant}]}));
    });
    const module=await Test.createTestingModule({imports:[AppModule]}).overrideProvider(EXPRESS_TOKEN_ENDPOINT).useValue(endpoint).overrideProvider(EXPRESS_ARM_PORT).useValue(arm).overrideProvider(ExpressTokenReader).useValue(identity).overrideProvider(EntraOidcProvider).useValue(entra).compile();
    app=module.createNestApplication();configureApp(app);await app.init();mongo=app.get(MongoService);assertMongoIfRequired(mongo.isConnected());
    if(!mongo.isConnected())throw new Error('Express integration requires its isolated Mongo replica set');
    await mongo.tenantDbForOrgStore().dropDatabase();await mongo.reconcileRegistryIndexes();
    store=app.get(OrgStore);attempts=app.get(ExpressAttemptRepo);operations=app.get(ExpressGrantOperationRepo);
    await seedUser(app,'express-v2',await AuthService.hash(pw),'operator');
  },60000);
  afterAll(async()=>{global.fetch=originalFetch;if(mongo?.isConnected())await mongo.tenantDbForOrgStore().dropDatabase();await app?.close();});
  beforeEach(()=>{
    jest.clearAllMocks();identity.tenantFrom.mockResolvedValue(tenant);identity.identityFrom.mockResolvedValue({tid:tenant,oid:sourceOid});grantReadiness.mockReturnValue('ready');
    grant.mockImplementation(async(_o,_a,s,progress)=>{await progress?.({...entry,scope:s,stage:'planned'},true);await progress?.({...entry,scope:s},false);return {...evidence,scope:s};});
  });
  async function session(){
    const agent=request.agent(app.getHttpServer());const csrf=(await agent.get('/api/auth/csrf').expect(200)).body.csrfToken as string;
    await agent.post('/api/auth/login').set('x-csrf-token',csrf).send({username:'express-v2',password:pw}).expect(200);
    const org=await agent.post('/api/orgs').set('x-csrf-token',csrf).send({name:`Express ${Date.now()} ${Math.random()}`}).expect(201);
    return {agent,csrf,ctx:{orgId:org.body.orgId} as OrgContext};
  }
  type Session=Awaited<ReturnType<typeof session>>;
  async function savedAccount(s: Session, overrides: Partial<AccountDoc> = {}) {
    const row: AccountDoc = { _id: `saved-${++codeSequence}`, orgId: s.ctx.orgId, name: 'Existing automation',
      source: 'express-app', connectRoute: 'express', azureTenantId: tenant, subscriptionId: sub, scopeRg: 'rg-fixture',
      expressCredential: { v: 1, clientId: client, principalId: principal, credentialRef: 'vault:idlezero-api:EXPRESS_CLIENT_SECRET' },
      isDefault: false, spOrgNonce: 'naaaaaaaaaaaaaaaaaaaaaaaa', createdAt: new Date(), ...overrides };
    await store.for(s.ctx.orgId).collection<AccountDoc>('accounts').insertOne(row);
    return row;
  }
  async function interactiveSource(s:Session,configured=true){
    const started=await s.agent.post('/api/mt/azure-interactive/start').set('x-csrf-token',s.csrf).send({tenantId:tenant}).expect(201);
    const url=new URL(started.body.authorizeUrl),code=`interactive-source-${++codeSequence}`;
    entra.primeCode(code,{idToken:entra.mintIdToken({tid:tenant,oid:sourceOid,nonce:url.searchParams.get('nonce')!}),accessToken:'fixture-interactive-token',expiresIn:3600});
    await s.agent.get('/api/mt/azure-interactive/callback').query({code,state:url.searchParams.get('state')}).expect(302);
    const status=await s.agent.get('/api/mt/azure-interactive/status').expect(200);
    const id=status.body.connections[0].id as string;
    if(configured)await s.agent.post('/api/mt/azure-interactive/configure').set('x-csrf-token',s.csrf).send({connection:id,name:'Interactive development',subscriptionId:sub,resourceGroup:'rg-fixture'}).expect(201);
    return {id,url};
  }
  async function start(s:Session){return (await s.agent.post('/api/mt/express/start').set('x-csrf-token',s.csrf).send({name:'Fixture Azure'}).expect(201)).body;}
  async function authorize(s:Session){
    const started=await start(s);const url=new URL(started.authorizationUrl);const state=url.searchParams.get('state')!;
    expect(url.pathname).toBe('/common/oauth2/v2.0/authorize');expect(url.searchParams.get('scope')).toBe('openid profile');
    const first=await s.agent.get('/api/mt/express/oauth/code-callback').query({code:'identity-code',state}).expect(302);
    const next=new URL(first.headers.location as string);expect(next.pathname).toBe(`/${tenant}/oauth2/v2.0/authorize`);
    expect(next.searchParams.get('scope')).toContain('management.azure.com/user_impersonation');
    expect((await attempts.get(s.ctx,started.attemptId))?.azureToken).toBeNull();
    const returned=await s.agent.get('/api/mt/express/oauth/code-callback').query({code:'fixture-code',state:next.searchParams.get('state')}).expect(302);
    const consent=new URL(returned.headers.location as string);expect(consent.pathname).toContain('/adminconsent');
    await s.agent.get('/api/mt/express/oauth/consent-callback').query({state:consent.searchParams.get('state'),admin_consent:'True',tenant}).expect(302);
    return started.attemptId as string;
  }
  async function preview(s:Session){
    const id=await authorize(s);
    const first=await s.agent.post(`/api/mt/express/${id}/discover`).set('x-csrf-token',s.csrf).send({}).expect(200);expect(first.body.subscriptionId).toBe('');
    await s.agent.post(`/api/mt/express/${id}/scope`).set('x-csrf-token',s.csrf).send({scope}).expect(400);
    await s.agent.post(`/api/mt/express/${id}/discover`).set('x-csrf-token',s.csrf).send({subscriptionId:sub}).expect(200);
    const chosen=await s.agent.post(`/api/mt/express/${id}/scope`).set('x-csrf-token',s.csrf).send({scope}).expect(200);
    return {id,digest:chosen.body.preview.digest as string};
  }
  async function existingPreview(s:Session, accountId:string){
    const started=(await s.agent.post('/api/mt/express/start').set('x-csrf-token',s.csrf).send({accountId}).expect(201)).body;
    expect(started).not.toHaveProperty('accountBinding');
    const url=new URL(started.authorizationUrl);
    expect(url.pathname).toBe(`/${tenant}/oauth2/v2.0/authorize`);
    const returned=await s.agent.get('/api/mt/express/oauth/code-callback').query({code:'existing-fixture-code',state:url.searchParams.get('state')}).expect(302);
    const consent=new URL(returned.headers.location as string);
    await s.agent.get('/api/mt/express/oauth/consent-callback').query({state:consent.searchParams.get('state'),admin_consent:'True',tenant}).expect(302);
    const id=started.attemptId as string;
    expect((await s.agent.post(`/api/mt/express/${id}/discover`).set('x-csrf-token',s.csrf).send({}).expect(200)).body.subscriptionId).toBe(sub);
    const chosen=await s.agent.post(`/api/mt/express/${id}/scope`).set('x-csrf-token',s.csrf).send({scope}).expect(200);
    return {id,digest:chosen.body.preview.digest as string};
  }

  it('repairs the bound Express account without creating another row or clearing unresolved cost evidence',async()=>{
    const s=await session(),retryAt=new Date(Date.now()+600000);
    const row=await savedAccount(s,{credentialGeneration:3,lastCostError:'previous-cost-denial',lastCostErrorCategory:'forbidden',lastCostRetryAt:retryAt});
    const p=await existingPreview(s,row._id);
    expect((await attempts.get(s.ctx,p.id))?.accountBinding).toMatchObject({accountId:row._id,scopeRg:'rg-fixture',clientId:client,principalId:principal,credentialGeneration:3});
    const result=(await s.agent.post(`/api/mt/express/${p.id}/grant`).set('x-csrf-token',s.csrf).send({previewDigest:p.digest}).expect(200)).body;
    expect(result).toMatchObject({state:'granted',accountId:row._id});
    const rows=await store.for(s.ctx.orgId).collection<AccountDoc>('accounts').find({}).toArray();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({_id:row._id,source:'express-app',scopeRg:'rg-fixture',credentialGeneration:4,
      expressCredential:{clientId:client,principalId:principal},lastCostError:'previous-cost-denial',lastCostErrorCategory:'forbidden',lastCostRetryAt:retryAt});
    expect(rows[0].lastCostOkAt).toBeUndefined();
  });

  it('refuses wider scope and an unbound legacy attempt before a grant claim or adapter call',async()=>{
    const s=await session(),row=await savedAccount(s),p=await existingPreview(s,row._id);
    await s.agent.post(`/api/mt/express/${p.id}/scope`).set('x-csrf-token',s.csrf).send({scope:`/subscriptions/${sub}`}).expect(409);
    await store.for(s.ctx.orgId).collection<ExpressAttemptDoc>('express_attempts').updateOne({_id:p.id},{$unset:{accountBinding:''}});
    const result=await s.agent.post(`/api/mt/express/${p.id}/grant`).set('x-csrf-token',s.csrf).send({previewDigest:p.digest}).expect(409);
    expect(result.body.message).toContain('Restart permission setup');
    expect((await attempts.get(s.ctx,p.id))?.operation).toBeNull();expect(grant).not.toHaveBeenCalled();
  });

  it.each(['scope','generation','principal'] as const)('fences a concurrent saved-account %s change at transaction completion',async(field)=>{
    const s=await session(),row=await savedAccount(s,{credentialGeneration:3}),p=await existingPreview(s,row._id);
    grant.mockImplementationOnce(async(_org,_id,_scope,progress)=>{
      await progress?.({...entry,stage:'planned'},true);await progress?.(entry,false);
      const set=field==='scope'?{scopeRg:'concurrent-scope'}:field==='generation'?{credentialGeneration:4}:{'expressCredential.principalId':sourceOid};
      await store.for(s.ctx.orgId).collection<AccountDoc>('accounts').updateOne({_id:row._id},{$set:set});
      return evidence;
    });
    const result=(await s.agent.post(`/api/mt/express/${p.id}/grant`).set('x-csrf-token',s.csrf).send({previewDigest:p.digest}).expect(200)).body;
    expect(result.state).toBe('recovery-required');expect(result.failureReason).toBe('grant-identity-mismatch');expect(result.operation.journal).toHaveLength(2);
    expect((await attempts.get(s.ctx,p.id))?.state).not.toBe('granted');
    expect(await store.for(s.ctx.orgId).collection<AccountDoc>('accounts').countDocuments()).toBe(1);
    const saved=await store.for(s.ctx.orgId).collection<AccountDoc>('accounts').findOne({_id:row._id});
    if(field==='scope')expect(saved?.scopeRg).toBe('concurrent-scope');
    if(field==='generation')expect(saved?.credentialGeneration).toBe(4);
    if(field==='principal')expect(saved?.expressCredential?.principalId).toBe(sourceOid);
  });
  async function guestFor(s:Session) {
    const id=await authorize(s);
    const link=(await s.agent.post(`/api/mt/express/${id}/handoff`).set('x-csrf-token',s.csrf).send({}).expect(201)).body;
    const guest=await request(app.getHttpServer()).post('/api/mt/express/handoff/redeem').set('Origin',origin).set('X-Express-Handoff','1')
      .send({orgId:s.ctx.orgId,attemptId:id,token:link.handoffToken}).expect(201);
    const cookie=guest.headers['set-cookie'][0].split(';')[0] as string;
    await request(app.getHttpServer()).get('/api/mt/express/handoff/code-callback').set('Cookie',cookie)
      .query({state:new URL(guest.body.authorizationUrl).searchParams.get('state'),code:'guest-code'}).expect(302);
    return {id,cookie};
  }
  it('exposes org-admin readiness and refuses an unavailable start without creating an attempt',async()=>{
    await request(app.getHttpServer()).get('/api/mt/express/availability').expect(401);
    const s=await session();
    expect((await s.agent.get('/api/mt/express/availability').expect(200)).body).toEqual({ready:true,reason:'ready'});
    grantReadiness.mockReturnValue('permission-grants-disabled');
    expect((await s.agent.get('/api/mt/express/availability').expect(200)).body).toEqual({ready:false,reason:'permission-grants-disabled'});
    const refusal=await s.agent.post('/api/mt/express/start').set('x-csrf-token',s.csrf).send({name:'Unavailable'}).expect(503);
    expect(refusal.body.code).toBe('express-permission-grants-disabled');
    expect(await attempts.listForOrg(s.ctx)).toEqual([]);expect(appToken).not.toHaveBeenCalled();expect(grant).not.toHaveBeenCalled();
  });
  it('bridges into a durable account and refuses repeat same-source/same-name or renamed-source/same-scope starts',async()=>{
    const s=await session(),source=await interactiveSource(s);
    const started=(await s.agent.post('/api/mt/express/start').set('x-csrf-token',s.csrf).send({interactiveConnection:source.id}).expect(201)).body;
    // TOKEN=REUSE (owner, 2026-10-04): same application, directory and person — the setup adopts the connection's
    // Azure access instead of a second Microsoft sign-in. Only the approval page remains.
    expect(started.authorizationUrl).toBeUndefined();
    const consent=new URL(started.consentUrl);expect(consent.pathname).toContain('/adminconsent');
    expect(started).toMatchObject({pendingAccount:{name:'Interactive development'},suggestedScope:scope,scope:null,preview:null,state:'awaiting-admin-consent'});
    const held=(await attempts.get(s.ctx,started.attemptId))!;
    expect(held.codeRequest).toBeNull();expect(held.azureToken?.accessEnc).toBeTruthy();
    expect(JSON.stringify(held.azureToken)).not.toContain('fixture-interactive-token');
    expect((await s.agent.get('/api/mt/accounts').expect(200)).body).toHaveLength(0);
    await s.agent.get('/api/mt/express/oauth/consent-callback').query({state:consent.searchParams.get('state'),admin_consent:'True',tenant}).expect(302);
    await s.agent.post(`/api/mt/express/${started.attemptId}/scope`).set('x-csrf-token',s.csrf).send({scope}).expect(400);
    await s.agent.post(`/api/mt/express/${started.attemptId}/discover`).set('x-csrf-token',s.csrf).send({subscriptionId:sub}).expect(200);
    const selected=await s.agent.post(`/api/mt/express/${started.attemptId}/scope`).set('x-csrf-token',s.csrf).send({scope}).expect(200);
    const result=await s.agent.post(`/api/mt/express/${started.attemptId}/grant`).set('x-csrf-token',s.csrf).send({previewDigest:selected.body.preview.digest}).expect(200);
    expect(result.body.state).toBe('granted');
    expect(await store.for(s.ctx.orgId).collection<AccountDoc>('accounts').findOne({_id:result.body.accountId} as never)).toMatchObject({name:'Interactive development',source:'express-app',scopeRg:'rg-fixture',azureTenantId:tenant});
    expect((await attempts.get(s.ctx,started.attemptId))?.azureToken).toBeNull();
    expect((await s.agent.get('/api/mt/azure-interactive/status').expect(200)).body.connections).toEqual(expect.arrayContaining([expect.objectContaining({id:source.id})]));
    expect(redeemIdentity).not.toHaveBeenCalled();expect(redeem).not.toHaveBeenCalled();
    expect(JSON.stringify(started)).not.toMatch(/fixture-interactive-token|expectedOid|verifier/);
    const repeated=await s.agent.post('/api/mt/express/start').set('x-csrf-token',s.csrf).send({interactiveConnection:source.id}).expect(409);
    expect(repeated.body).toMatchObject({code:'express-account-conflict',reason:'name',accountId:result.body.accountId});
    await s.agent.post('/api/mt/azure-interactive/configure').set('x-csrf-token',s.csrf).send({connection:source.id,name:'Renamed source',subscriptionId:sub,resourceGroup:'rg-fixture'}).expect(201);
    const renamed=await s.agent.post('/api/mt/express/start').set('x-csrf-token',s.csrf).send({interactiveConnection:source.id}).expect(409);
    expect(renamed.body).toMatchObject({code:'express-account-conflict',reason:'scope',accountId:result.body.accountId});
    expect(await attempts.listForOrg(s.ctx)).toHaveLength(1);expect(grant).toHaveBeenCalledTimes(1);
  });
  it('refuses an unrelated existing name before OAuth while retaining exact name case semantics',async()=>{
    const s=await session();await savedAccount(s,{name:'Taken',source:'sp-secret',subscriptionId:'unrelated-subscription'});
    const conflict=await s.agent.post('/api/mt/express/start').set('x-csrf-token',s.csrf).send({name:'Taken'}).expect(409);
    expect(conflict.body).toMatchObject({code:'express-account-conflict',reason:'name'});
    expect(await attempts.listForOrg(s.ctx)).toHaveLength(0);expect(redeem).not.toHaveBeenCalled();
    await s.agent.post('/api/mt/express/start').set('x-csrf-token',s.csrf).send({name:'taken'}).expect(201);
  });
  it('matches only exact Express identity and scope in the caller org, including Azure identifier casing and literal group punctuation',async()=>{
    const s=await session(),other=await session(),repo=app.get(MongoAccountsRepo);
    const target={name:'New name',scope:{clientId:client,tenantId:tenant,subscriptionId:sub,resourceGroup:'rg.fixture'}};
    const collection=store.for(s.ctx.orgId).collection<AccountDoc>('accounts');
    const existing=await savedAccount(s,{azureTenantId:tenant.toUpperCase(),scopeRg:'RG.FIXTURE'});
    expect(await repo.findExpressCreateConflict(s.ctx,target)).toEqual({kind:'scope',accountId:existing._id});
    expect(await repo.findExpressCreateConflict(other.ctx,target)).toBeNull();
    for(const scopeChange of [{clientId:'other-client'},{tenantId:'other-tenant'},{subscriptionId:'other-subscription'},{resourceGroup:'rg-fixture'},{resourceGroup:undefined}]) {
      expect(await repo.findExpressCreateConflict(s.ctx,{...target,scope:{...target.scope,...scopeChange}})).toBeNull();
    }
    await collection.updateOne({_id:existing._id},{$set:{source:'sp-secret'}});
    expect(await repo.findExpressCreateConflict(s.ctx,target)).toBeNull();
    await collection.updateOne({_id:existing._id},{$set:{source:'express-app',scopeRg:null}});
    expect(await repo.findExpressCreateConflict(s.ctx,{...target,scope:{...target.scope,resourceGroup:undefined}})).toEqual({kind:'scope',accountId:existing._id});
    await collection.updateOne({_id:existing._id},{$unset:{scopeRg:''}});
    expect(await repo.findExpressCreateConflict(s.ctx,{...target,scope:{...target.scope,resourceGroup:undefined}})).toEqual({kind:'scope',accountId:existing._id});
  });
  it.each(['name','scope'] as const)('rechecks a %s conflict completed after preview before claiming or touching Azure',async(kind)=>{
    const s=await session(),p=await preview(s);
    const existing=await savedAccount(s,kind==='name'?{name:'Fixture Azure',subscriptionId:'unrelated-subscription'}:{});
    const refused=await s.agent.post(`/api/mt/express/${p.id}/grant`).set('x-csrf-token',s.csrf).send({previewDigest:p.digest}).expect(409);
    expect(refused.body).toMatchObject({code:'express-account-conflict',reason:kind,accountId:existing._id});
    expect(await attempts.get(s.ctx,p.id)).toMatchObject({state:'granting',operation:null,preview:{digest:p.digest}});
    expect(grant).not.toHaveBeenCalled();expect(appToken).not.toHaveBeenCalled();
  });
  it('rejects a different signed Microsoft account before storing a bridge authorization',async()=>{
    const s=await session(),source=await interactiveSource(s);
    // Separate Microsoft-connection and Express applications cannot hand access over, so this setup signs in.
    const sso=process.env.AUTH_SSO_CLIENT_ID;process.env.AUTH_SSO_CLIENT_ID='00000000-1111-2222-3333-444444444444';
    let started;try{started=(await s.agent.post('/api/mt/express/start').set('x-csrf-token',s.csrf).send({interactiveConnection:source.id}).expect(201)).body;}
    finally{process.env.AUTH_SSO_CLIENT_ID=sso;}
    identity.identityFrom.mockResolvedValueOnce({tid:tenant,oid:'another-account'});
    const query={state:new URL(started.authorizationUrl).searchParams.get('state'),code:'wrong-bridge-account'};
    const returned=await s.agent.get('/api/mt/express/oauth/code-callback').query(query).expect(302);
    expect(returned.headers.location).not.toContain('login.microsoftonline.com');
    expect((await attempts.get(s.ctx,started.attemptId))?.azureToken).toBeNull();
    await s.agent.get('/api/mt/express/oauth/code-callback').query(query).expect(302);expect(redeem).toHaveBeenCalledTimes(1);
    expect((await s.agent.get('/api/mt/accounts').expect(200)).body).toHaveLength(0);
  });
  it('keeps bridge source ownership, configuration and CSRF boundaries at the HTTP edge',async()=>{
    const s=await session(),source=await interactiveSource(s,false);
    await s.agent.post('/api/mt/express/start').send({interactiveConnection:source.id}).expect(403);
    await s.agent.post('/api/mt/express/start').set('x-csrf-token',s.csrf).send({interactiveConnection:source.id}).expect(400);
    await s.agent.post('/api/mt/azure-interactive/configure').set('x-csrf-token',s.csrf).send({connection:source.id,name:'Saved',subscriptionId:sub}).expect(201);
    await s.agent.post('/api/mt/express/start').set('x-csrf-token',s.csrf).send({interactiveConnection:source.id,name:'Injected'}).expect(400);
    await s.agent.post('/api/mt/express/start').set('x-csrf-token',s.csrf).send({interactiveConnection:source.id,tenantId:tenant}).expect(400);
    const other=await session();
    await other.agent.post('/api/mt/express/start').set('x-csrf-token',other.csrf).send({interactiveConnection:source.id}).expect(403);
    await other.agent.post('/api/orgs/active').set('x-csrf-token',other.csrf).send({orgId:s.ctx.orgId}).expect(200);
    await other.agent.post('/api/mt/express/start').set('x-csrf-token',other.csrf).send({interactiveConnection:source.id}).expect(403);
    expect(await attempts.listForOrg(s.ctx)).toEqual([]);
  });
  it('a disabled grant creates no operation claim, handles no app credential and keeps the preview retryable later',async()=>{
    const s=await session(),p=await preview(s);grantReadiness.mockReturnValue('permission-grants-disabled');
    const refused=await s.agent.post(`/api/mt/express/${p.id}/grant`).set('x-csrf-token',s.csrf).send({previewDigest:p.digest}).expect(503);
    expect(refused.body.code).toBe('express-permission-grants-disabled');
    expect((await attempts.get(s.ctx,p.id))).toMatchObject({state:'granting',operation:null,preview:{digest:p.digest}});
    expect(grant).not.toHaveBeenCalled();expect(appToken).not.toHaveBeenCalled();
  });
  it('a gate closing after claim releases an empty journal and permits a later explicit retry',async()=>{
    const s=await session(),p=await preview(s);
    grant.mockRejectedValueOnce(new ExpressGrantGatedError('test gate closed before dispatch'));
    const refused=await s.agent.post(`/api/mt/express/${p.id}/grant`).set('x-csrf-token',s.csrf).send({previewDigest:p.digest}).expect(503);
    expect(refused.body.code).toBe('express-permission-grants-disabled');
    expect((await attempts.get(s.ctx,p.id))).toMatchObject({state:'granting',operation:null,preview:{digest:p.digest}});
    expect((await s.agent.get('/api/mt/accounts').expect(200)).body).toHaveLength(0);
    expect((await s.agent.post(`/api/mt/express/${p.id}/grant`).set('x-csrf-token',s.csrf).send({previewDigest:p.digest}).expect(200)).body.state).toBe('granted');
  });
  it.each(['journal','cancellation','owner'] as const)('releaseUnstarted preserves the durable %s boundary',async(boundary)=>{
    const s=await session(),p=await preview(s),claimed=await operations.claim(s.ctx,p.id,p.digest);
    expect(claimed?.operation).toBeTruthy();const owner=claimed!.operation!.owner;
    if(boundary==='journal')await operations.checkpoint(s.ctx,p.id,owner,{...entry,stage:'planned'},true);
    if(boundary==='cancellation')await operations.cancel(s.ctx,p.id);
    const before=await attempts.get(s.ctx,p.id);
    expect(await operations.releaseUnstarted(s.ctx,p.id,boundary==='owner'?'different-owner':owner)).toBe(false);
    const after=await attempts.get(s.ctx,p.id);
    expect(after?.state).toBe(before?.state);expect(after?.operation).toEqual(before?.operation);expect(after?.azureToken).toEqual(before?.azureToken);
  });
  it.each(['suspended','removed','downgraded','ip','deleted'])('revokes guest access immediately when its sponsor/org becomes %s',async(kind)=>{
    const s=await session(),g=await guestFor(s);const sponsor=(await attempts.get(s.ctx,g.id))!.initiatingUserId!;
    if(kind==='removed')await mongo.registryCollection('memberships').deleteOne({orgId:s.ctx.orgId,userId:sponsor});
    if(kind==='downgraded')await mongo.registryCollection('memberships').updateOne({orgId:s.ctx.orgId,userId:sponsor},{$set:{role:'viewer'}});
    if(kind==='suspended')await mongo.registryCollection('orgs').updateOne({_id:s.ctx.orgId} as never,{$set:{suspendedAt:new Date()}});
    if(kind==='deleted')await mongo.registryCollection('orgs').deleteOne({_id:s.ctx.orgId} as never);
    if(kind==='ip')await mongo.registryCollection('orgs').updateOne({_id:s.ctx.orgId} as never,{$set:{ipAllowlist:['192.0.2.5/32']}});
    const status=kind==='deleted'?404:403;
    await request(app.getHttpServer()).get('/api/mt/express/handoff/session').set('Cookie',g.cookie).expect(status);
    await request(app.getHttpServer()).post('/api/mt/express/handoff/discover').set('Cookie',g.cookie).set('Origin',origin).set('X-Express-Handoff','1').send({subscriptionId:sub}).expect(status);
    expect(arm.discover).not.toHaveBeenCalled();expect(grant).not.toHaveBeenCalled();
  });
  it('clears legacy unbound custody and recovers an expired claim without cloud writes',async()=>{
    const s=await session(),legacy=await attempts.create(s.ctx,{nameGeneration: 1, pendingAccount:{name:'legacy'}}),crashed=await attempts.create(s.ctx,{nameGeneration: 1, pendingAccount:{name:'crashed'}});
    const collection=store.for(s.ctx.orgId).collection<ExpressAttemptDoc>('express_attempts');
    await collection.updateOne({_id:legacy._id},{$set:{state:'granting',azureToken:{accessEnc:'old-cipher',refreshEnc:'old-refresh',expiresAt:new Date(Date.now()+3600000),scope:'arm'}},$unset:{schemaVersion:'',expiresAt:''}});
    await collection.updateOne({_id:crashed._id},{$set:{state:'granting',operation:{owner:'dead-process',leaseUntil:new Date(0),status:'running',cancellationRequested:false,journal:[entry]}}});
    await app.get(ExpressRecoveryService).runOnce();
    expect(await attempts.get(s.ctx,legacy._id)).toMatchObject({state:'abandoned',azureToken:null});
    expect(await attempts.get(s.ctx,crashed._id)).toMatchObject({state:'recovery-required',operation:{status:'recovery-required',journal:[entry]}});
    expect(grant).not.toHaveBeenCalled();
  });
  it('requires app login and CSRF, issues encrypted PKCE and nonce, and never creates an account at start',async()=>{
    await request(app.getHttpServer()).post('/api/mt/express/start').send({name:'x'}).expect(403);
    const s=await session();const started=await start(s);const url=new URL(started.authorizationUrl);
    expect(url.searchParams.get('response_type')).toBe('code');expect(url.searchParams.get('code_challenge_method')).toBe('S256');expect(url.searchParams.get('nonce')!.length).toBeGreaterThan(30);
    const doc=await attempts.get(s.ctx,started.attemptId);expect(doc?.codeRequest?.state).toBe(createHash('sha256').update(url.searchParams.get('state')!).digest('hex'));
    const verifier=app.get(CryptoService).decrypt(doc!.codeRequest!.verifier);
    expect(doc!.codeRequest!.verifier).not.toBe(verifier);expect(createHash('sha256').update(verifier).digest('base64url')).toBe(url.searchParams.get('code_challenge'));
    expect((await s.agent.get('/api/mt/accounts').expect(200)).body).toHaveLength(0);
    expect(JSON.stringify(started)).not.toMatch(/fixture-app-secret|refreshEnc|accessEnc|verifier|bindingHash/);
  });
  it('completes the actual chain and the persisted account mints app tokens after installer custody is cleared',async()=>{
    const s=await session(),p=await preview(s);
    await s.agent.post(`/api/mt/express/${p.id}/grant`).set('x-csrf-token',s.csrf).send({previewDigest:'0'.repeat(64)}).expect(400);expect(grant).not.toHaveBeenCalled();
    const result=await s.agent.post(`/api/mt/express/${p.id}/grant`).set('x-csrf-token',s.csrf).send({previewDigest:p.digest}).expect(200);
    expect(result.body.state).toBe('granted');expect(redeem).toHaveBeenCalledTimes(1);expect(identity.tenantFrom).toHaveBeenCalledWith('fixture-signed-id',expect.any(String));
    const account=await store.for(s.ctx.orgId).collection<AccountDoc>('accounts').findOne({_id:result.body.accountId} as never);
    expect(account).toMatchObject({source:'express-app',scopeRg:'rg-fixture',azureTenantId:tenant,subscriptionId:sub,expressCredential:{v:1,clientId:client,principalId:principal}});
    expect((await attempts.get(s.ctx,p.id))?.azureToken).toBeNull();
    expect((await expressAppCredential(account!,endpoint).getToken('https://management.azure.com/.default'))?.token).toContain('.fixture');
    await s.agent.post(`/api/mt/express/${p.id}/grant`).set('x-csrf-token',s.csrf).send({previewDigest:p.digest}).expect(200);expect(grant).toHaveBeenCalledTimes(1);
  });
  it('does not accept a forged consent echo, self-reported simulator outcome, another session or replay',async()=>{
    const s=await session();const a=await start(s);const state=new URL(a.authorizationUrl).searchParams.get('state')!;
    await s.agent.get('/api/mt/express/oauth/consent-callback').query({state,admin_consent:'True',tenant}).expect(302);
    process.env.EXPRESS_CONSENT_SIMULATOR='true';
    await s.agent.post(`/api/mt/express/${a.attemptId}/consent-return`).set('x-csrf-token',s.csrf).send({outcome:'granted',signerCanAssignRoles:true,tenantId:tenant}).expect(400);delete process.env.EXPRESS_CONSENT_SIMULATOR;
    const other=await session();await other.agent.get('/api/mt/express/oauth/code-callback').query({state,code:'stolen'}).expect(302);expect(redeem).not.toHaveBeenCalled();expect(redeemIdentity).not.toHaveBeenCalled();
    await other.agent.get(`/api/mt/express/${a.attemptId}`).expect(404);
    await s.agent.get('/api/mt/express/oauth/code-callback').query({state,code:'fixture'}).expect(302);
    await s.agent.get('/api/mt/express/oauth/code-callback').query({state,code:'replay'}).expect(302);expect(redeemIdentity).toHaveBeenCalledTimes(1);expect(redeem).not.toHaveBeenCalled();
  });
  it('consumer discovery preserves the original target for directory recovery without tokens, accounts or consent',async()=>{
    const s=await session(),started=await start(s),url=new URL(started.authorizationUrl);
    identity.tenantFrom.mockResolvedValueOnce('9188040d-6c67-4c5b-b112-36a304b66dad');
    const q={code:'consumer-identity',state:url.searchParams.get('state')};
    const returned=await s.agent.get('/api/mt/express/oauth/code-callback').query(q).expect(302);
    expect(new URL(returned.headers.location).searchParams.get('attempt')).toBe(started.attemptId);
    const saved=await attempts.get(s.ctx,started.attemptId);
    expect(saved).toMatchObject({state:'failed',failureReason:'azure-directory-required',azureToken:null,consent:null,consentedTenantId:null});
    const view=(await s.agent.get(`/api/mt/express/${started.attemptId}`).expect(200)).body;
    expect(view.pendingAccount).toEqual({name:'Fixture Azure'});
    expect(redeem).not.toHaveBeenCalled();expect(arm.discover).not.toHaveBeenCalled();expect(grant).not.toHaveBeenCalled();
    await s.agent.get('/api/mt/express/oauth/code-callback').query(q).expect(302);
    expect(redeemIdentity).toHaveBeenCalledTimes(1);
    const retry=(await s.agent.post('/api/mt/express/start').set('x-csrf-token',s.csrf).send({name:view.pendingAccount.name,tenantId:tenant}).expect(201)).body;
    expect(retry.attemptId).not.toBe(started.attemptId);
    expect(new URL(retry.authorizationUrl).pathname).toBe(`/${tenant}/oauth2/v2.0/authorize`);
    expect((await s.agent.get('/api/mt/accounts').expect(200)).body).toHaveLength(0);
  });
  it('cancellation while identity exchange waits cannot resurrect the attempt with a second authorization',async()=>{
    const s=await session(),started=await start(s),url=new URL(started.authorizationUrl);
    let release!:()=>void,entered!:()=>void;
    const waiting=new Promise<void>(resolve=>{release=resolve;}),ready=new Promise<void>(resolve=>{entered=resolve;});
    redeemIdentity.mockImplementationOnce(async()=>{entered();await waiting;return {idToken:'late-identity'};});
    const returned=s.agent.get('/api/mt/express/oauth/code-callback').query({code:'late',state:url.searchParams.get('state')}).then(r=>r);
    await ready;
    await s.agent.post(`/api/mt/express/${started.attemptId}/abandon`).set('x-csrf-token',s.csrf).send({reason:'user-abandoned'}).expect(200);
    release();expect((await returned).headers.location).not.toContain('login.microsoftonline.com');
    const saved=await attempts.get(s.ctx,started.attemptId);
    expect(saved).toMatchObject({state:'abandoned',azureToken:null});
    // Abandonment retains encrypted request metadata for its bounded lifetime. It must not issue a NEW request.
    expect(saved?.codeRequest?.state).toBe(createHash('sha256').update(url.searchParams.get('state')!).digest('hex'));
    expect(saved?.codeRequest?.consumedAt).toBeInstanceOf(Date);
    expect(saved?.codeRequest?.purpose).toBe('identity');
    expect(redeem).not.toHaveBeenCalled();expect(grant).not.toHaveBeenCalled();
  });
  it('admits exactly one of 20 concurrent grant requests before provider writes',async()=>{
    const s=await session(),p=await preview(s);let release!:()=>void;const gate=new Promise<void>(r=>{release=r;});let entered!:()=>void;const enteredGate=new Promise<void>(r=>{entered=r;});
    grant.mockImplementation(async()=>{entered();await gate;return evidence;});
    const run=s.agent.post(`/api/mt/express/${p.id}/grant`).set('x-csrf-token',s.csrf).send({previewDigest:p.digest}).then(r=>r);
    await enteredGate;
    const rivals=await Promise.all(Array.from({length:19},()=>s.agent.post(`/api/mt/express/${p.id}/grant`).set('x-csrf-token',s.csrf).send({previewDigest:p.digest})));
    expect(rivals.every(r=>r.status===400)).toBe(true);expect(grant).toHaveBeenCalledTimes(1);release();expect((await run).body.state).toBe('granted');
  });
  it('cancellation during an external write preserves its journal and refuses account publication or retries',async()=>{
    const s=await session(),p=await preview(s);let release!:()=>void;const gate=new Promise<void>(r=>{release=r;});let entered!:()=>void;const enteredGate=new Promise<void>(r=>{entered=r;});
    grant.mockImplementation(async(_o,_a,_scope,progress)=>{await progress!({...entry,stage:'planned'},true);entered();await gate;await progress!(entry,false);return evidence;});
    const run=s.agent.post(`/api/mt/express/${p.id}/grant`).set('x-csrf-token',s.csrf).send({previewDigest:p.digest}).then(r=>r);await enteredGate;
    expect((await s.agent.post(`/api/mt/express/${p.id}/abandon`).set('x-csrf-token',s.csrf).send({reason:'user-abandoned'}).expect(200)).body.state).toBe('cancellation-requested');
    release();const result=await run;expect(result.body.state).toBe('recovery-required');expect(result.body.retryable).toBe(false);expect(result.body.operation.journal).toHaveLength(2);
    expect((await s.agent.get('/api/mt/accounts').expect(200)).body).toHaveLength(0);expect((await attempts.get(s.ctx,p.id))?.azureToken).toBeNull();
    await s.agent.post(`/api/mt/express/${p.id}/grant`).set('x-csrf-token',s.csrf).send({previewDigest:p.digest}).expect(400);
  });
  it('retains the same preview after partial failure and retries without choosing a new scope',async()=>{
    const s=await session(),p=await preview(s);grant.mockImplementationOnce(async(_o,_a,_scope,progress)=>{await progress!({...entry,stage:'definition-written'},false);throw new ExpressGrantError('refused','role-assignment','fixture denied');});
    const failed=await s.agent.post(`/api/mt/express/${p.id}/grant`).set('x-csrf-token',s.csrf).send({previewDigest:p.digest}).expect(200);expect(failed.body.state).toBe('partial');expect(failed.body.retryable).toBe(true);
    await s.agent.post(`/api/mt/express/${p.id}/discover`).set('x-csrf-token',s.csrf).send({}).expect(400);
    expect((await s.agent.post(`/api/mt/express/${p.id}/grant`).set('x-csrf-token',s.csrf).send({previewDigest:p.digest}).expect(200)).body.state).toBe('granted');
  });
  it('persists a safe empty-journal mismatch reason and clears it when the same attempt succeeds',async()=>{
    const s=await session(),p=await preview(s);
    grant.mockRejectedValueOnce(new ExpressGrantError('refused','role-assignment','provider-body-must-not-leak','grant-identity-mismatch'));
    const failed=(await s.agent.post(`/api/mt/express/${p.id}/grant`).set('x-csrf-token',s.csrf).send({previewDigest:p.digest}).expect(200)).body;
    expect(failed).toMatchObject({state:'partial',failureReason:'grant-identity-mismatch',retryable:true,operation:{journal:[]}});
    expect(JSON.stringify(failed)).not.toContain('provider-body-must-not-leak');
    expect(await attempts.get(s.ctx,p.id)).toMatchObject({failureReason:'grant-identity-mismatch'});
    expect((await s.agent.get(`/api/mt/express/${p.id}`).expect(200)).body.failureReason).toBe('grant-identity-mismatch');
    const done=(await s.agent.post(`/api/mt/express/${p.id}/grant`).set('x-csrf-token',s.csrf).send({previewDigest:p.digest}).expect(200)).body;
    expect(done).toMatchObject({state:'granted',failureReason:null,retryable:false});
    expect((await s.agent.get('/api/mt/accounts').expect(200)).body).toHaveLength(1);
  });
  it.each([false,true])('reports expiry before and after housekeeping without losing recorded progress (journal=%s)',async(recorded)=>{
    const s=await session(),p=await preview(s),collection=store.for(s.ctx.orgId).collection<ExpressAttemptDoc>('express_attempts');
    const claim=await operations.claim(s.ctx,p.id,p.digest);
    if(recorded)await operations.checkpoint(s.ctx,p.id,claim!.operation!.owner,entry,false);
    await operations.fail(s.ctx,p.id,claim!.operation!.owner,false,'grant-identity-mismatch');
    await collection.updateOne({_id:p.id},{$set:{expiresAt:new Date(Date.now()-1000)}});
    const before=(await s.agent.get(`/api/mt/express/${p.id}`).expect(200)).body;
    expect(before).toMatchObject({state:'partial',failureReason:'expired',retryable:false});
    expect(before.operation.journal).toHaveLength(recorded?1:0);
    const listed=(await s.agent.get('/api/mt/express').expect(200)).body.find((a:{attemptId:string})=>a.attemptId===p.id);
    expect(listed.failureReason).toBe('expired');expect(listed.retryable).toBe(false);
    await s.agent.post(`/api/mt/express/${p.id}/grant`).set('x-csrf-token',s.csrf).send({previewDigest:p.digest}).expect(400);
    expect(grant).not.toHaveBeenCalled();
    await app.get(ExpressRecoveryService).runOnce();
    const after=(await s.agent.get(`/api/mt/express/${p.id}`).expect(200)).body;
    expect(after).toMatchObject({state:recorded?'recovery-required':'abandoned',failureReason:'expired',retryable:false});
    expect(after.operation.journal).toEqual(before.operation.journal);
    expect((await attempts.get(s.ctx,p.id))?.azureToken).toBeNull();
  });
  it.each(['granted','cancellation-requested','running'] as const)('does not replace %s evidence or in-flight guidance with restart',async(kind)=>{
    const s=await session(),p=await preview(s),collection=store.for(s.ctx.orgId).collection<ExpressAttemptDoc>('express_attempts');
    if(kind==='granted')await s.agent.post(`/api/mt/express/${p.id}/grant`).set('x-csrf-token',s.csrf).send({previewDigest:p.digest}).expect(200);
    else {await operations.claim(s.ctx,p.id,p.digest);if(kind==='cancellation-requested')await operations.cancel(s.ctx,p.id);}
    await collection.updateOne({_id:p.id},{$set:{expiresAt:new Date(Date.now()-1000)}});
    const current=(await s.agent.get(`/api/mt/express/${p.id}`).expect(200)).body;
    expect(current.state).toBe(kind==='running'?'granting':kind);
    expect(current.failureReason).not.toBe('expired');expect(current.retryable).toBe(false);
  });
  it('rolls back account and granted state together when the reconnect account disappears',async()=>{
    const s=await session(),p=await preview(s);const collection=store.for(s.ctx.orgId).collection<ExpressAttemptDoc>('express_attempts');
    await collection.updateOne({_id:p.id},{$set:{accountId:'removed-account'}});const claimed=await operations.claim(s.ctx,p.id,p.digest);expect(claimed?.operation).toBeTruthy();
    await expect(operations.complete(s.ctx,claimed!,claimed!.operation!.owner,evidence,{v:1,clientId:client,principalId:principal,credentialRef:'vault:idlezero-api:EXPRESS_CLIENT_SECRET'},undefined,new AllowedNames(2))).rejects.toThrow(/removed/);
    expect((await attempts.get(s.ctx,p.id))?.state).toBe('granting');expect(await store.for(s.ctx.orgId).collection('accounts').countDocuments()).toBe(0);
  });
  it('binds refresh publication to generation and cancellation fences on real Mongo',async()=>{
    const s=await session(),p=await preview(s);const before=(await attempts.get(s.ctx,p.id))!;
    expect(await attempts.claimRefresh(s.ctx,p.id,before.generation!,'refresh-owner')).toBe(true);
    await operations.cancel(s.ctx,p.id);
    expect(await attempts.storeAzureToken(s.ctx,p.id,{accessEnc:'stale',refreshEnc:'stale',expiresAt:new Date(),scope:'arm'},before.generation,'refresh-owner')).toBe(false);
    expect((await attempts.get(s.ctx,p.id))?.azureToken).toBeNull();
  });
  it('lets a separate administrator use only a one-attempt guest session without application login',async()=>{
    const s=await session(),id=await authorize(s);
    const link=(await s.agent.post(`/api/mt/express/${id}/handoff`).set('x-csrf-token',s.csrf).send({}).expect(201)).body;
    const body={orgId:s.ctx.orgId,attemptId:id,token:link.handoffToken};
    await request(app.getHttpServer()).post('/api/mt/express/handoff/redeem').set('Origin','https://evil.example').set('X-Express-Handoff','1').send(body).expect(403);
    const guest=await request(app.getHttpServer()).post('/api/mt/express/handoff/redeem').set('Origin',origin).set('X-Express-Handoff','1').send(body).expect(201);
    const cookie=guest.headers['set-cookie'][0].split(';')[0] as string;expect(guest.headers['set-cookie'][0]).toMatch(/HttpOnly/);expect(guest.headers['set-cookie'][0]).toMatch(/Secure/);
    await request(app.getHttpServer()).post('/api/mt/express/handoff/redeem').set('Origin',origin).set('X-Express-Handoff','1').send(body).expect(400);
    await request(app.getHttpServer()).get('/api/mt/accounts').set('Cookie',cookie).expect(401);
    const state=new URL(guest.body.authorizationUrl).searchParams.get('state');
    await request(app.getHttpServer()).get('/api/mt/express/handoff/code-callback').set('Cookie',cookie).query({state,code:'guest-code'}).expect(302);
    await request(app.getHttpServer()).post('/api/mt/express/handoff/discover').set('Cookie',cookie).send({subscriptionId:sub}).expect(403);
    await request(app.getHttpServer()).post('/api/mt/express/handoff/discover').set('Cookie',cookie).set('Origin',origin).set('X-Express-Handoff','1').send({subscriptionId:sub}).expect(201);
    const chosen=await request(app.getHttpServer()).post('/api/mt/express/handoff/scope').set('Cookie',cookie).set('Origin',origin).set('X-Express-Handoff','1').send({scope}).expect(201);
    const done=await request(app.getHttpServer()).post('/api/mt/express/handoff/grant').set('Cookie',cookie).set('Origin',origin).set('X-Express-Handoff','1').send({previewDigest:chosen.body.preview.digest}).expect(201);expect(done.body.state).toBe('granted');
  });

  describe('MS-CONNECT-REMEDIATION routes (2026-10-04): org-admin, CSRF, own org and own session only',()=>{
    async function stoppedSetup(s:Session){
      const doc=await attempts.create(s.ctx,{nameGeneration: 1, pendingAccount:{name:'Stopped setup'}});
      await store.for(s.ctx.orgId).collection<ExpressAttemptDoc>('express_attempts').updateOne({_id:doc._id},{$set:{state:'partial',
        consentedTenantId:tenant,scope,selectedSubscriptionId:sub,expiresAt:new Date(Date.now()-3600_000),failureReason:'assignment-refused',
        operation:{owner:'gone',leaseUntil:new Date(0),status:'partial',cancellationRequested:false,journal:[entry]}}});
      return doc._id;
    }
    async function sameUserSecondBrowser(s:Session){
      const agent=request.agent(app.getHttpServer());const csrf=(await agent.get('/api/auth/csrf').expect(200)).body.csrfToken as string;
      await agent.post('/api/auth/login').set('x-csrf-token',csrf).send({username:'express-v2',password:pw}).expect(200);
      await agent.post('/api/orgs/active').set('x-csrf-token',csrf).send({orgId:s.ctx.orgId}).expect(200);
      return {agent,csrf};
    }
    it('Finish setup opens ONE linked setup; repeat, other org, missing CSRF and non-admin are refused with no side effect',async()=>{
      const s=await session(),id=await stoppedSetup(s);
      await request(app.getHttpServer()).post(`/api/mt/express/${id}/resume-setup`).send({}).expect(403);
      await s.agent.post(`/api/mt/express/${id}/resume-setup`).send({}).expect(403);
      const other=await session();
      await other.agent.post(`/api/mt/express/${id}/resume-setup`).set('x-csrf-token',other.csrf).send({}).expect(404);
      const member=(await mongo.registryCollection('memberships').findOne({orgId:s.ctx.orgId}))!;
      await mongo.registryCollection('memberships').updateOne({_id:member._id},{$set:{role:'viewer'}});
      await s.agent.post(`/api/mt/express/${id}/resume-setup`).set('x-csrf-token',s.csrf).send({}).expect(403);
      await mongo.registryCollection('memberships').updateOne({_id:member._id},{$set:{role:member.role}});
      expect(await attempts.get(s.ctx,id)).toMatchObject({state:'partial'});
      expect(await attempts.listForOrg(s.ctx)).toHaveLength(1);
      const resumed=await s.agent.post(`/api/mt/express/${id}/resume-setup`).set('x-csrf-token',s.csrf).send({}).expect(200);
      expect(new URL(resumed.body.authorizationUrl).pathname).toBe(`/${tenant}/oauth2/v2.0/authorize`);
      expect(resumed.body).toMatchObject({resumeOf:id,state:'awaiting-admin-consent',resumable:false});
      expect(await attempts.get(s.ctx,id)).toMatchObject({state:'abandoned',resumedBy:resumed.body.attemptId,azureToken:null});
      await s.agent.post(`/api/mt/express/${id}/resume-setup`).set('x-csrf-token',s.csrf).send({}).expect(400);
      expect(await attempts.listForOrg(s.ctx)).toHaveLength(2);expect(grant).not.toHaveBeenCalled();
    });
    it('reauthorize retires the lost link and continues the SAME setup, only for its own browser session',async()=>{
      const s=await session(),started=await start(s);
      await s.agent.post(`/api/mt/express/${started.attemptId}/reauthorize`).send({}).expect(403);
      const second=await sameUserSecondBrowser(s);
      await second.agent.post(`/api/mt/express/${started.attemptId}/reauthorize`).set('x-csrf-token',second.csrf).send({}).expect(400);
      const other=await session();
      await other.agent.post(`/api/mt/express/${started.attemptId}/reauthorize`).set('x-csrf-token',other.csrf).send({}).expect(404);
      const again=await s.agent.post(`/api/mt/express/${started.attemptId}/reauthorize`).set('x-csrf-token',s.csrf).send({}).expect(200);
      expect(again.body.attemptId).toBe(started.attemptId);expect(await attempts.listForOrg(s.ctx)).toHaveLength(1);
      const lost=new URL(started.authorizationUrl).searchParams.get('state');
      const refused=await s.agent.get('/api/mt/express/oauth/code-callback').query({code:'late-code',state:lost}).expect(302);
      expect(refused.headers.location).toContain('reason=');expect(redeemIdentity).not.toHaveBeenCalled();
    });
    it('Finish setup takes over a reservation left by a crash once its lease has lapsed (review F4)',async()=>{
      const s=await session(),id=await stoppedSetup(s);
      const rows=store.for(s.ctx.orgId).collection<ExpressAttemptDoc>('express_attempts');
      await rows.updateOne({_id:id},{$set:{resumedBy:'pending:crashed',resumeLeaseUntil:new Date(Date.now()+60_000)}});
      await s.agent.post(`/api/mt/express/${id}/resume-setup`).set('x-csrf-token',s.csrf).send({}).expect(400);
      await rows.updateOne({_id:id},{$set:{resumeLeaseUntil:new Date(Date.now()-1)}});
      const resumed=await s.agent.post(`/api/mt/express/${id}/resume-setup`).set('x-csrf-token',s.csrf).send({}).expect(200);
      expect(await attempts.get(s.ctx,id)).toMatchObject({state:'abandoned',resumedBy:resumed.body.attemptId});
    });
    it('the window sweep leaves a grant that is still writing alone, and lease loss then records the unknown outcome (review F3)',async()=>{
      const s=await session(),p=await preview(s),claimed=await operations.claim(s.ctx,p.id,p.digest);
      expect(claimed?.operation?.status).toBe('running');
      // One step was planned, so an Azure write may have been dispatched: the outcome is genuinely unknown.
      await operations.checkpoint(s.ctx,p.id,claimed!.operation!.owner,{...entry,stage:'planned'},true);
      const rows=store.for(s.ctx.orgId).collection<ExpressAttemptDoc>('express_attempts');
      await rows.updateOne({_id:p.id},{$set:{expiresAt:new Date(Date.now()-1)}});
      await app.get(ExpressRecoveryService).runOnce();
      const during=(await attempts.get(s.ctx,p.id))!;
      expect(during.state).toBe('granting');expect(during.azureToken).not.toBeNull();
      await rows.updateOne({_id:p.id},{$set:{'operation.leaseUntil':new Date(0)}});
      await app.get(ExpressRecoveryService).runOnce();
      expect(await attempts.get(s.ctx,p.id)).toMatchObject({state:'recovery-required',operation:{status:'recovery-required'},azureToken:null});
      expect((await s.agent.get(`/api/mt/express/${p.id}`).expect(200)).body).toMatchObject({state:'recovery-required',resumable:true});
      expect(grant).not.toHaveBeenCalled();
    });
    it('a refused administrator return can authorize again with its own guest session, never without it',async()=>{
      const s=await session(),id=await authorize(s);
      const link=(await s.agent.post(`/api/mt/express/${id}/handoff`).set('x-csrf-token',s.csrf).send({}).expect(201)).body;
      const guest=await request(app.getHttpServer()).post('/api/mt/express/handoff/redeem').set('Origin',origin).set('X-Express-Handoff','1')
        .send({orgId:s.ctx.orgId,attemptId:id,token:link.handoffToken}).expect(201);
      const cookie=guest.headers['set-cookie'][0].split(';')[0] as string;
      const back=await request(app.getHttpServer()).get('/api/mt/express/handoff/code-callback').set('Cookie',cookie)
        .query({state:new URL(guest.body.authorizationUrl).searchParams.get('state'),error:'access_denied'}).expect(302);
      expect(back.headers.location).toContain('result=refused');
      await request(app.getHttpServer()).post('/api/mt/express/handoff/authorize').set('Origin',origin).set('X-Express-Handoff','1').send({}).expect(403);
      await request(app.getHttpServer()).post('/api/mt/express/handoff/authorize').set('Cookie',cookie).send({}).expect(403);
      const again=await request(app.getHttpServer()).post('/api/mt/express/handoff/authorize').set('Cookie',cookie).set('Origin',origin).set('X-Express-Handoff','1').send({}).expect(201);
      expect(new URL(again.body.authorizationUrl).pathname).toBe(`/${tenant}/oauth2/v2.0/authorize`);
      expect((await attempts.get(s.ctx,id))?.state).toBe('awaiting-subscription-admin');expect(grant).not.toHaveBeenCalled();
    });
  });
});
