import { generateKeyPairSync } from 'node:crypto';
import { ConnectionArtifactsService } from './connection-artifacts.service';
import { GcpWorkloadAssertion } from '../../providers/gcp/gcp-workload-assertion.port';
import type { CloudConnectionDoc } from '../mt-cloud-connections/cloud-connections.repo';

describe('AWS inventory workload-role artifact', () => {
  it('preserves inherited source identity with exact principal and ExternalId, granting inventory reads only', async () => {
    const doc = { _id: 'cc' + 'b'.repeat(24), provider: 'aws', scopeId: '123456789012',
      aws: { vendorPrincipal: 'arn:aws:iam::111122223333:role/vendor-runtime',
        roleArn: 'arn:aws:iam::123456789012:role/spot-inventory-cc' + 'b'.repeat(24), externalId: 'e'.repeat(64) } } as CloudConnectionDoc;
    const artifact = await new ConnectionArtifactsService(new GcpWorkloadAssertion()).artifact(doc);
    const template = JSON.parse(artifact.content);
    const role = template.Resources.InventoryRole.Properties;
    expect(role.AssumeRolePolicyDocument.Statement).toEqual([{ Effect: 'Allow',
      Principal: { AWS: { Ref: 'VendorPrincipal' } }, Action: ['sts:AssumeRole'],
      Condition: { StringEquals: { 'sts:ExternalId': { Ref: 'ExternalId' } } } },
      { Effect: 'Allow', Principal: { AWS: { Ref: 'VendorPrincipal' } }, Action: ['sts:SetSourceIdentity', 'sts:TagSession'] }]);
    expect(template.Parameters.VendorPrincipal.Default).toBe(doc.aws!.vendorPrincipal);
    expect(template.Parameters.ExternalId.Default).toBe(doc.aws!.externalId);
    expect(template.Parameters.CustomerAccountId.Default).toBe(doc.scopeId);
    expect(role.Policies).toEqual([{ PolicyName: 'ReadInventory', PolicyDocument: { Version: '2012-10-17',
      Statement: [{ Effect: 'Allow', Action: ['ec2:DescribeInstances'], Resource: '*' }] } }]);
    expect(Object.values(template.Resources).map((r) => (r as { Type: string }).Type)).toEqual(['AWS::IAM::Role']);
  });
});

describe('AWS separate-purpose workload-role artifacts', () => {
  it.each([['power', 'ControlRole', 'control'], ['billing', 'BillingRole', 'billing'], ['schedule', 'ScheduleRole', 'schedule']] as const)(
    '%s propagates certificate context without granting STS actions to the assumed role', async (purpose, resource, key) => {
      const binding = { status: 'prepared' as const, preparedAt: new Date(), preparedBy: 'owner', verifiedAt: null, trustVerifiedAt: null, nonce: 'n' + 'a'.repeat(24), ownershipNonce: 'n' + 'a'.repeat(24),
        roleArn: 'arn:aws:iam::123456789012:role/separate-' + purpose, externalId: purpose + '-binding' };
      const doc: CloudConnectionDoc = { _id: 'cc' + 'a'.repeat(24), orgId: 'o1', name: 'test', generation: 1, status: 'connected', createdAt: new Date(), verifiedAt: new Date(), firstInventoryAt: null, errorCode: null, provider: 'aws', scopeId: '123456789012', regions: ['eu-central-1'],
        aws: { vendorPrincipal: 'arn:aws:iam::111122223333:role/vendor-runtime',
          roleArn: 'arn:aws:iam::123456789012:role/inventory', externalId: 'inventory-binding', [key]: binding } };
      const template = JSON.parse((await new ConnectionArtifactsService(new GcpWorkloadAssertion()).artifact(doc, purpose)).content);
      const role = template.Resources[resource].Properties;
      expect(role.AssumeRolePolicyDocument.Statement).toEqual([
        { Effect: 'Allow', Principal: { AWS: { Ref: 'VendorPrincipal' } }, Action: ['sts:AssumeRole'],
          Condition: { StringEquals: { 'sts:ExternalId': { Ref: 'ExternalId' } } } },
        { Effect: 'Allow', Principal: { AWS: { Ref: 'VendorPrincipal' } }, Action: ['sts:SetSourceIdentity', 'sts:TagSession'] },
      ]);
      expect(template.Parameters.ExternalId.Default).toBe(binding.externalId);
      expect(template.Parameters.RoleName.Default).toBe('separate-' + purpose);
      expect(JSON.stringify(role.Policies)).not.toMatch(/sts:TagSession|sts:AssumeRole|sts:SetSourceIdentity/);
    });
});

describe('GCP rotation artifact',()=>{
  const names=['GCP_WIF_ISSUER','GCP_WIF_SIGNING_KEYRING_JSON','GCP_WIF_SIGNING_KEY_PEM','GCP_WIF_KEY_ID'];
  const saved=Object.fromEntries(names.map(k=>[k,process.env[k]]));
  afterEach(()=>{for(const n of names){if(saved[n]===undefined)delete process.env[n];else process.env[n]=saved[n];}});
  it('publishes both public keys without private material or changing the provider identity',async()=>{
    const keys=['old','next'].map(kid=>({kid,privateKeyPem:generateKeyPairSync('ec',{namedCurve:'P-256'}).privateKey.export({format:'pem',type:'pkcs8'}).toString()}));
    delete process.env.GCP_WIF_KEY_ID;delete process.env.GCP_WIF_SIGNING_KEY_PEM;
    process.env.GCP_WIF_ISSUER='https://issuer.test/gcp';process.env.GCP_WIF_SIGNING_KEYRING_JSON=JSON.stringify({v:1,defaultKid:'old',keys});
    const doc={_id:'cc'+'a'.repeat(24),provider:'gcp',gcp:{projectId:'customer-project',projectNumber:'123456789012',poolId:'spot-0123456789abcdef',providerId:'inventory',serviceAccount:'spot-inv-0123456789abcdef@customer-project.iam.gserviceaccount.com',issuer:process.env.GCP_WIF_ISSUER,audience:'https://iam.googleapis.com/existing',subject:'o1:existing'}} as CloudConnectionDoc;
    const artifact=await new ConnectionArtifactsService(new GcpWorkloadAssertion()).artifact(doc);
    expect(artifact.content).toContain('spot-0123456789abcdef');expect(artifact.content).toContain('o1:existing');
    expect(artifact.content).toContain('\\"kid\\":\\"old\\"');expect(artifact.content).toContain('\\"kid\\":\\"next\\"');
    expect(artifact.content).not.toMatch(/PRIVATE KEY|\\"d\\"/);
    expect(artifact.instructions.join(' ')).toMatch(/replaces the previous set/);
    expect(artifact.instructions.join(' ')).toMatch(/does not revoke already-issued/);
  });
});
