import { generateKeyPairSync } from 'node:crypto';
import { importJWK, jwtVerify } from 'jose';
import { GcpWorkloadAssertion } from './gcp-workload-assertion.port';
import type { CloudConnectionDoc } from '../../org/mt-cloud-connections/cloud-connections.repo';

describe('dedicated Google workload signing identity', () => {
  const names = ['GCP_WIF_ISSUER', 'GCP_WIF_KEY_ID', 'GCP_WIF_SIGNING_KEY_PEM', 'GCP_WIF_SIGNING_KEYRING_JSON'] as const;
  const saved = Object.fromEntries(names.map(name => [name, process.env[name]]));
  const fixture = (): CloudConnectionDoc => ({ _id: 'cc' + '3'.repeat(24), orgId: 'org1', provider: 'gcp', name: 'test', scopeId: 'customer-project', regions: [], generation: 7,
    status: 'pending', createdAt: new Date(), verifiedAt: null, firstInventoryAt: null, errorCode: null,
    gcp: { projectId: 'customer-project', projectNumber: '123456789012', serviceAccount: 'inventory@customer-project.iam.gserviceaccount.com', poolId: 'spot-pool', providerId: 'inventory',
      signingKey: new GcpWorkloadAssertion().defaultBinding(), issuer: 'https://gateway.test/oidc/cloud', subject: 'org1:cc' + '3'.repeat(24), audience: 'https://iam.googleapis.com/projects/123456789012/locations/global/workloadIdentityPools/spot-pool/providers/inventory' } });
  beforeEach(() => {
    delete process.env.GCP_WIF_SIGNING_KEYRING_JSON;
    process.env.GCP_WIF_ISSUER = 'https://gateway.test/oidc/cloud'; process.env.GCP_WIF_KEY_ID = 'dedicated-test';
    process.env.GCP_WIF_SIGNING_KEY_PEM = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
  });
  afterEach(() => { for (const name of names) { if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name]; } });
  it('publishes only public EC parameters and signs a two-minute exact connection/generation assertion', async () => {
    const service = new GcpWorkloadAssertion(), doc = fixture(), jwk = service.publicJwks().keys[0];
    expect(jwk).toMatchObject({ kty: 'EC', crv: 'P-256', kid: 'dedicated-test', alg: 'ES256' }); expect(jwk).not.toHaveProperty('d');
    const token = await service.mint(doc);
    const verified = await jwtVerify(token, await importJWK(jwk, 'ES256'), { issuer: doc.gcp!.issuer, audience: doc.gcp!.audience });
    expect(verified.payload).toMatchObject({ sub: doc.gcp!.subject, generation: 7 });
    expect(verified.payload.exp! - verified.payload.iat!).toBe(120);
    expect(verified.payload).not.toHaveProperty('userId'); expect(verified.payload).not.toHaveProperty('email');
    expect(await service.mint(doc)).not.toBe(token);
  });
  it.each(['organization', 'issuer', 'provider'])('rejects substituted %s identity material', async target => {
    const doc = fixture(); if (target === 'organization') doc.orgId = 'another-org'; if (target === 'issuer') doc.gcp!.issuer = 'https://other.test'; if (target === 'provider') doc.provider = 'aws';
    await expect(new GcpWorkloadAssertion().mint(doc)).rejects.toMatchObject({ response: { code: 'identity-binding-invalid' } });
  });
  it.each(['http://insecure.test', 'https://user:pass@test.invalid', 'https://test.invalid?q=1', 'https://test.invalid/'])('refuses invalid issuer configuration %s', issuer => {
    process.env.GCP_WIF_ISSUER = issuer;
    const service = new GcpWorkloadAssertion(); expect(service.configured()).toBe(false); expect(() => service.publicJwks()).toThrow('not configured');
  });
  it('malformed or wrong-algorithm signing keys never emit a usable JWKS/assertion', async () => {
    const doc=fixture();
    process.env.GCP_WIF_SIGNING_KEY_PEM = 'not-a-private-key';
    expect(() => new GcpWorkloadAssertion().publicJwks()).toThrow('signing key is invalid');
    process.env.GCP_WIF_SIGNING_KEY_PEM = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
    await expect(new GcpWorkloadAssertion().mint(doc)).rejects.toThrow('signing key is invalid');
  });
});

describe('overlapping signing keys and immutable connection binding', () => {
  const names = ['GCP_WIF_ISSUER','GCP_WIF_KEY_ID','GCP_WIF_SIGNING_KEY_PEM','GCP_WIF_SIGNING_KEYRING_JSON'];
  const saved = Object.fromEntries(names.map(k=>[k,process.env[k]]));
  const key = () => generateKeyPairSync('ec',{namedCurve:'P-256'}).privateKey.export({format:'pem',type:'pkcs8'}).toString();
  let old: string, next: string;
  const configure = (defaultKid='old', keys=[{kid:'old',privateKeyPem:old},{kid:'next',privateKeyPem:next}]) => {
    delete process.env.GCP_WIF_KEY_ID;delete process.env.GCP_WIF_SIGNING_KEY_PEM;
    process.env.GCP_WIF_ISSUER='https://issuer.test/gcp';process.env.GCP_WIF_SIGNING_KEYRING_JSON=JSON.stringify({v:1,defaultKid,keys});
  };
  const doc = (signer: GcpWorkloadAssertion) => ({_id:'cc1',orgId:'o1',provider:'gcp',generation:3,gcp:{issuer:'https://issuer.test/gcp',subject:'o1:cc1',audience:'https://iam.googleapis.com/projects/123/providers/p',signingKey:signer.defaultBinding()}} as CloudConnectionDoc);
  beforeEach(()=>{old=key();next=key();configure();});
  afterEach(()=>{jest.useRealTimers();for(const name of names){if(saved[name]===undefined)delete process.env[name];else process.env[name]=saved[name];}});
  it('global default changes never switch an existing pin; only explicit candidate selection signs next',async()=>{
    const signer=new GcpWorkloadAssertion(), connection=doc(signer);configure('next');
    const oldJwk=signer.publicJwks().keys.find(k=>k.kid==='old')!;
    const verified=await jwtVerify(await signer.mint(connection),await importJWK(oldJwk,'ES256'));
    expect(verified.protectedHeader.kid).toBe('old');expect(signer.defaultBinding().kid).toBe('next');
    const metadata=signer.metadata(connection), candidate=signer.candidate(connection,'next',metadata.jwksDigest);
    const current=signer.publicJwks().keys.find(k=>k.kid==='next')!;
    expect((await jwtVerify(await signer.mint(connection,candidate),await importJWK(current,'ES256'))).protectedHeader.kid).toBe('next');
    expect(connection.gcp!.signingKey!.kid).toBe('old');
  });
  it('missing, retired, reused kid, or unbound identity never falls back',async()=>{
    const signer=new GcpWorkloadAssertion(), connection=doc(signer);
    configure('next',[{kid:'next',privateKeyPem:next}]);
    await expect(signer.mint(connection)).rejects.toMatchObject({response:{code:'signing-key-unavailable'}});
    configure('old',[{kid:'old',privateKeyPem:key()}]);
    await expect(signer.mint(connection)).rejects.toMatchObject({response:{code:'signing-key-unavailable'}});
    expect(()=>signer.candidate(connection,'old',signer.metadata(connection).jwksDigest)).toThrow();
    delete connection.gcp!.signingKey;
    await expect(signer.mint(connection)).rejects.toMatchObject({response:{code:'signing-key-unavailable'}});
  });
  it('captures header and private key before an asynchronous signing operation and old assertions expire',async()=>{
    jest.useFakeTimers().setSystemTime(new Date('2026-09-26T12:00:00Z'));
    const signer=new GcpWorkloadAssertion(),connection=doc(signer), jwk=signer.publicJwks().keys.find(k=>k.kid==='old')!;
    const pending=signer.mint(connection);configure('next',[{kid:'next',privateKeyPem:next}]);
    const token=await pending,publicKey=await importJWK(jwk,'ES256');
    expect((await jwtVerify(token,publicKey)).protectedHeader.kid).toBe('old');
    jest.setSystemTime(new Date('2026-09-26T12:02:01Z'));
    await expect(jwtVerify(token,publicKey)).rejects.toMatchObject({code:'ERR_JWT_EXPIRED'});
  });
});
