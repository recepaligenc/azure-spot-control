import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  AWS_ADAPTER_CREDENTIAL_HEADER,
  type AwsAdapterError,
  type AwsAdapterErrorCode,
  type AwsAdapterHealthV1,
  type AwsAdapterInventoryV1,
  type AwsAdapterNamesV1, AwsAdapterVendorStatusV1,
  type AwsAdapterVmV1,
  type AwsAdapterPowerPreparedV1,
  type AwsAdapterIntentPreparedV1,
  type AwsAdapterIntentObservedV1,
  type AwsAdapterDispatchV1,
  type AwsAdapterDispatchOutcome,
  type AwsAdapterTagV1,
  type AwsAdapterCostPreparedV1,
  type AwsAdapterCostDispatchV1,
} from '@idlezero/contracts';
import { NAME_GENERATIONS } from '../azure/ownership-names';
import { awsBillingPolicy } from '../providers/aws/aws-billing-policy';
import { awsManagedCostSnapshot } from '../providers/aws/aws-cost-snapshot';
import type { CloudConnectionDoc } from '../org/mt-cloud-connections/cloud-connections.repo';

// Contracts has no test runner of its own, so its fixture test lives here (plan §5 A4, TypeScript side).
const FIXTURE_DIR = join(__dirname, '../../../contracts/fixtures/aws-adapter');
const POLICY_DIR = join(__dirname, '../../../contracts/fixtures/aws-adapter-policies');

/** Exhaustive over the union: adding a code without a row here fails the type check. */
const ERROR_CODES: Record<AwsAdapterErrorCode, true> = {
  unauthenticated: true,
  'adapter-unconfigured': true,
  'vendor-unconfigured': true,
  'identity-binding-invalid': true,
  'vendor-identity-mismatch': true,
  'external-id-not-enforced': true,
  'customer-identity-mismatch': true,
  'permission-denied': true,
  'provider-unavailable': true,
  'vm-not-found': true,
  'vm-out-of-scope': true,
  'bad-request': true,
  'adapter-error': true,
  'control-not-verified': true,
  'schedule-not-verified': true,
  'control-permission-unverified': true,
  'intent-permission-unverified': true,
  'instance-identity-unverified': true,
  'ownership-unverified': true,
  'controller-managed': true,
  'persistent-spot-required': true,
  'instance-type-unverified': true,
  'local-storage-unverified': true,
  'spot-request-unverified': true,
  'standalone-persistent-request-required': true,
  'manual-stop-required': true,
  'running-request-required': true,
  'stop-protection-unverified': true,
  'intent-tag-limit': true,
  'billing-trust-unverified': true,
};
const OUTCOMES: Record<AwsAdapterDispatchOutcome, true> = { accepted: true, observed: true, rejected: true, 'not-sent': true, 'duplicate-dispatch': true, 'outcome-unknown': true };
const HEALTH_STATUSES: Record<AwsAdapterHealthV1['status'], true> = { ok: true, degraded: true };

// Typed over keyof: these fail to compile when an interface gains or loses a key, so the key lists cannot drift.
const errorKeys: Record<keyof AwsAdapterError, true> = { code: true, message: true };
const healthKeys: Record<keyof AwsAdapterHealthV1, true> = { status: true };
const vendorKeys: Record<keyof AwsAdapterVendorStatusV1, true> = { vendor: true };
const namesKeys: Record<keyof AwsAdapterNamesV1, true> = { namesTables: true };
const inventoryKeys: Record<keyof AwsAdapterInventoryV1, true> = { resources: true, complete: true, errors: true, asOf: true };
const vmKeys: Record<keyof AwsAdapterVmV1, true> = { region: true, instance: true, localStorage: true, powerFacts: true };
const vmInstanceKeys: Record<keyof AwsAdapterVmV1['instance'], true> = { instanceId: true, name: true, state: true, instanceType: true, instanceLifecycle: true, rootDeviceType: true };
const powerPreparedKeys: Record<keyof AwsAdapterPowerPreparedV1, true> = { token: true, preparedAt: true, alreadyDesired: true, state: true, intentTags: true };
const intentPreparedKeys: Record<keyof AwsAdapterIntentPreparedV1, true> = { token: true, preparedAt: true, intentTags: true };
const intentObservedKeys: Record<keyof AwsAdapterIntentObservedV1, true> = { intentTags: true, state: true, observedAt: true };
const dispatchKeys: Record<keyof AwsAdapterDispatchV1, true> = { outcome: true, state: true, reason: true };
const tagKeys: Record<keyof AwsAdapterTagV1, true> = { key: true, value: true };
const costPreparedKeys: Record<keyof AwsAdapterCostPreparedV1, true> = { token: true, preparedAt: true };
const costDispatchKeys: Record<keyof AwsAdapterCostDispatchV1, true> = { outcome: true, reason: true, response: true };
const powerFactKeys: Record<keyof NonNullable<AwsAdapterVmV1['powerFacts']>, true> = { spotRequestType: true, spotRequestState: true, stopProtection: true };

interface Fixture { file: string; keys: string[] }
const FIXTURES: Fixture[] = [
  { file: 'health-ok.json', keys: Object.keys(healthKeys) },
  { file: 'health-degraded.json', keys: Object.keys(healthKeys) },
  { file: 'vendor-configured.json', keys: Object.keys(vendorKeys) },
  { file: 'names-tables.json', keys: Object.keys(namesKeys) },
  { file: 'error-vendor-unconfigured.json', keys: Object.keys(errorKeys) },
  { file: 'error-unauthenticated.json', keys: Object.keys(errorKeys) },
  { file: 'error-adapter-unconfigured.json', keys: Object.keys(errorKeys) },
  { file: 'error-identity-binding-invalid.json', keys: Object.keys(errorKeys) },
  { file: 'read-inventory.json', keys: Object.keys(inventoryKeys) },
  { file: 'read-vm.json', keys: Object.keys(vmKeys) },
  { file: 'control-power-prepared.json', keys: Object.keys(powerPreparedKeys) },
  { file: 'control-intent-prepared.json', keys: Object.keys(intentPreparedKeys) },
  { file: 'control-intent-observed.json', keys: Object.keys(intentObservedKeys) },
  { file: 'control-dispatch-accepted.json', keys: Object.keys(dispatchKeys) },
  { file: 'control-dispatch-not-sent.json', keys: Object.keys(dispatchKeys) },
  { file: 'control-dispatch-duplicate.json', keys: Object.keys(dispatchKeys) },
  { file: 'error-billing-trust-unverified.json', keys: Object.keys(errorKeys) },
  { file: 'cost-trust-verified.json', keys: ['verified'] },
  { file: 'cost-prepared.json', keys: Object.keys(costPreparedKeys) },
  { file: 'cost-dispatch-accepted.json', keys: Object.keys(costDispatchKeys) },
  { file: 'cost-dispatch-not-sent.json', keys: Object.keys(costDispatchKeys) },
];

const read = (file: string): string => readFileSync(join(FIXTURE_DIR, file), 'utf8');

describe('aws-adapter wire contract fixtures', () => {
  it('names the credential header in lower case', () => {
    expect(AWS_ADAPTER_CREDENTIAL_HEADER).toBe('x-adapter-credential');
  });

  it('has a test entry for every fixture file in the folder', () => {
    expect(readdirSync(FIXTURE_DIR).sort()).toEqual(FIXTURES.map((f) => f.file).sort());
  });

  describe.each(FIXTURES)('$file', ({ file, keys }) => {
    it('parses and has exactly the keys of its type', () => {
      const parsed = JSON.parse(read(file)) as Record<string, unknown>;
      expect(Object.keys(parsed).sort()).toEqual([...keys].sort());
    });

    it('round-trips to the same object', () => {
      const raw = read(file);
      const parsed: unknown = JSON.parse(raw);
      expect(JSON.parse(JSON.stringify(parsed))).toEqual(parsed);
      // Compact form with the same key order: what the C# side must also produce byte for byte.
      expect(JSON.stringify(parsed)).toBe(raw.trim());
    });
  });

  it('error fixtures carry a code that is a member of AwsAdapterErrorCode and a non-empty message', () => {
    const errorFiles = FIXTURES.filter((f) => f.file.startsWith('error-'));
    expect(errorFiles).toHaveLength(5);
    for (const { file } of errorFiles) {
      const err = JSON.parse(read(file)) as AwsAdapterError;
      expect(Object.keys(ERROR_CODES)).toContain(err.code);
      expect(typeof err.message).toBe('string');
      expect(err.message.length).toBeGreaterThan(0);
    }
  });

  it('health fixtures carry a status that is a member of the status union', () => {
    for (const file of ['health-ok.json', 'health-degraded.json']) {
      const health = JSON.parse(read(file)) as AwsAdapterHealthV1;
      expect(Object.keys(HEALTH_STATUSES)).toContain(health.status);
    }
  });

  it('the vendor fixture says configured', () => {
    expect((JSON.parse(read('vendor-configured.json')) as AwsAdapterVendorStatusV1).vendor).toBe('configured');
  });

  it('the names fixture lists every name generation this API knows', () => {
    expect((JSON.parse(read('names-tables.json')) as AwsAdapterNamesV1).namesTables).toEqual([...NAME_GENERATIONS]);
  });

  it('the read answers carry exactly the nested keys of their types', () => {
    const vm = JSON.parse(read('read-vm.json')) as AwsAdapterVmV1;
    expect(Object.keys(vm.instance).sort()).toEqual(Object.keys(vmInstanceKeys).sort());
    expect(Object.keys(vm.powerFacts!).sort()).toEqual(Object.keys(powerFactKeys).sort());
    const inventory = JSON.parse(read('read-inventory.json')) as AwsAdapterInventoryV1;
    expect(Object.keys(inventory.resources[0]).sort()).toEqual(['id', 'location', 'name', 'spot', 'state']);
    expect(Object.keys(inventory.errors[0]).sort()).toEqual(['code', 'scope']);
  });

  it('the control answers carry their nested tag keys and a known dispatch outcome', () => {
    for (const file of ['control-power-prepared.json', 'control-intent-prepared.json', 'control-intent-observed.json']) {
      const tags = (JSON.parse(read(file)) as { intentTags: AwsAdapterTagV1[] }).intentTags;
      expect(tags.length).toBeGreaterThan(0);
      for (const tag of tags) expect(Object.keys(tag).sort()).toEqual(Object.keys(tagKeys).sort());
    }
    for (const file of FIXTURES.map(f => f.file).filter(f => f.startsWith('control-dispatch-'))) {
      expect(Object.keys(OUTCOMES)).toContain((JSON.parse(read(file)) as AwsAdapterDispatchV1).outcome);
    }
  });

  it('the cost answers carry a known outcome, and the accepted response satisfies the unchanged snapshot rule', () => {
    for (const file of ['cost-dispatch-accepted.json', 'cost-dispatch-not-sent.json']) {
      expect(Object.keys(OUTCOMES)).toContain((JSON.parse(read(file)) as AwsAdapterCostDispatchV1).outcome);
    }
    expect(JSON.parse(read('cost-trust-verified.json'))).toEqual({ verified: true });
    const accepted = JSON.parse(read('cost-dispatch-accepted.json')) as AwsAdapterCostDispatchV1;
    const snapshot = awsManagedCostSnapshot({ accountId: '987654321098', ownershipNonce: 'n' + 'a'.repeat(24) },
      { start: '2026-11-01', endExclusive: '2026-11-26' }, new Date('2026-11-26T10:00:00.000Z'), accepted.response);
    expect(snapshot).toMatchObject({ status: 'available', code: 'tagged-slice-coverage-unverified', amount: '12.34', currency: 'USD', estimated: true });
  });

  it('the billing session policy the API builds equals the shared fixture the C# adapter builds byte for byte', () => {
    const connection = { provider: 'aws', scopeId: '987654321098' } as CloudConnectionDoc;
    expect(JSON.stringify(awsBillingPolicy(connection))).toBe(readFileSync(join(POLICY_DIR, 'billing-987654321098.json'), 'utf8').trim());
  });
});
