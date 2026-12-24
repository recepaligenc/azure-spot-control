import {
  hasDangerousKeys, isAwsAccountId, isAwsRoleArn, isAzureGuid, isBillingExportRef,
  isGcpProjectId, isGcpSaEmail, isGcpWifProvider, isRegion,
} from './id-grammar';

describe('id-grammar — every customer cloud id is whitelist-validated before use (design §5 A8)', () => {
  describe('AWS role ARN', () => {
    it('accepts a well-formed cross-account role ARN', () => {
      expect(isAwsRoleArn('arn:aws:iam::123456789012:role/spot-gatekeeper')).toBe(true);
      expect(isAwsRoleArn('arn:aws:iam::123456789012:role/path/spot-gatekeeper')).toBe(true);
    });
    it('rejects a path-traversal / injection attempt, wrong service, and whitespace', () => {
      expect(isAwsRoleArn('../../x')).toBe(false);
      expect(isAwsRoleArn('arn:aws:s3:::bucket/role/x')).toBe(false);
      expect(isAwsRoleArn('arn:aws:iam::123456789012:role/ x')).toBe(false);
      expect(isAwsRoleArn('arn:aws:iam::12:role/x')).toBe(false); // account id not 12 digits
    });
    it('rejects a non-string', () => {
      expect(isAwsRoleArn(123 as never)).toBe(false);
      expect(isAwsRoleArn(null)).toBe(false);
    });
  });

  describe('AWS account id', () => {
    it('accepts exactly 12 digits, rejects otherwise', () => {
      expect(isAwsAccountId('123456789012')).toBe(true);
      expect(isAwsAccountId('12345')).toBe(false);
      expect(isAwsAccountId('1234567890123')).toBe(false);
      expect(isAwsAccountId('12345678901x')).toBe(false);
    });
  });

  describe('GCP project id + WIF provider + SA email', () => {
    it('accepts Google-shaped values', () => {
      expect(isGcpProjectId('my-spot-project-1')).toBe(true);
      expect(isGcpWifProvider('//iam.googleapis.com/projects/12345/locations/global/workloadIdentityPools/spot-pool/providers/spot-oidc')).toBe(true);
      expect(isGcpSaEmail('spot-runtime@my-spot-project-1.iam.gserviceaccount.com')).toBe(true);
    });
    it('rejects malformed values', () => {
      expect(isGcpProjectId('UPPER')).toBe(false); // no uppercase
      expect(isGcpProjectId('x')).toBe(false); // too short
      expect(isGcpWifProvider('https://evil.example/x')).toBe(false);
      expect(isGcpSaEmail('attacker@evil.example')).toBe(false);
    });
  });

  describe('Azure GUID + region', () => {
    it('accepts a GUID and a region token', () => {
      expect(isAzureGuid('11111111-2222-3333-4444-555555555555')).toBe(true);
      expect(isRegion('westeurope')).toBe(true);
      expect(isRegion('us-east-1')).toBe(true);
    });
    it('rejects a non-GUID and an injection-y region', () => {
      expect(isAzureGuid('not-a-guid')).toBe(false);
      expect(isRegion('us east 1')).toBe(false);
      expect(isRegion('../etc')).toBe(false);
    });
  });

  describe('billing-export ref (optional)', () => {
    it('accepts null/undefined (optional) and a well-formed ref', () => {
      expect(isBillingExportRef(null)).toBe(true);
      expect(isBillingExportRef(undefined)).toBe(true);
      expect(isBillingExportRef({ projectId: 'billing-proj-1', dataset: 'billing_export', table: 'gcp_billing_v1' })).toBe(true);
    });
    it('rejects a ref with a malformed part', () => {
      expect(isBillingExportRef({ projectId: 'UPPER', dataset: 'x', table: 'y' })).toBe(false);
      expect(isBillingExportRef('not-an-object')).toBe(false);
    });
  });

  describe('hasDangerousKeys — prototype-pollution guard (§5.1)', () => {
    it('detects __proto__ / constructor / prototype as OWN keys at any depth (the JSON-parse attack vector)', () => {
      // a JSON body is where `__proto__` arrives as a real OWN key (an object literal would set the prototype instead)
      expect(hasDangerousKeys(JSON.parse('{"x":{"__proto__":{"polluted":true}}}'))).toBe(true);
      expect(hasDangerousKeys(JSON.parse('{"constructor":1}'))).toBe(true);
      expect(hasDangerousKeys(JSON.parse('{"a":{"b":{"prototype":1}}}'))).toBe(true);
    });
    it('passes a clean object and a non-object', () => {
      expect(hasDangerousKeys({ a: 1, b: { c: 2 } })).toBe(false);
      expect(hasDangerousKeys('a string')).toBe(false);
      expect(hasDangerousKeys(null)).toBe(false);
    });
    it('does not pollute the global prototype while scanning (regression)', () => {
      hasDangerousKeys(JSON.parse('{"__proto__":{"polluted":true}}'));
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    });
  });
});
