import type { Instance } from '@aws-sdk/client-ec2';
import { awsVmDetails, gcpVmDetails, gcpVmTarget } from './cloud-vm-details';
import type { CloudConnectionDoc } from '../org/mt-cloud-connections/cloud-connections.repo';

const connection: CloudConnectionDoc = { _id: 'cc' + '1'.repeat(24), orgId: 'org1', provider: 'gcp', name: 'test', scopeId: 'customer-project', regions: [], generation: 3,
  status: 'connected', createdAt: new Date(), verifiedAt: null, firstInventoryAt: null, errorCode: null,
  gcp: { projectId: 'customer-project', projectNumber: '123456789012', issuer: '', audience: '', subject: '', serviceAccount: '', poolId: '', providerId: '' } };
const zone = 'zones/europe-west1-b';
const raw = { id: '18446744073709551610', name: 'vm-one' };
describe('allowlisted VM facts never imply a power permission or managed admission', () => {
  it.each([
    [{}, 'unknown'], [{ scheduling: null }, 'unknown'], [{ scheduling: { provisioningModel: 'SPOT' } }, 'spot'],
    [{ scheduling: { preemptible: true } }, 'spot'], [{ scheduling: { provisioningModel: 'STANDARD' } }, 'regular'],
    [{ scheduling: { preemptible: false } }, 'unknown'], [{ scheduling: { provisioningModel: 'NEW_MODEL', preemptible: true } }, 'unknown'],
    [{ scheduling: { provisioningModel: 'STANDARD', preemptible: 'false' } }, 'unknown'],
  ])('preserves missing, legacy and explicit GCP provisioning evidence', (fields, expected) => {
    expect(gcpVmDetails(connection, zone, { ...raw, ...fields })).toMatchObject({ provisioning: expected, management: { power: 'not-enabled', eligibility: 'not-assessed' } });
  });
  it.each([
    [undefined, 'unknown', 'unknown'], [[], 'unknown', 'unknown'], [[{ boot: true }], 'unknown', 'unknown'],
    [[{ boot: true, type: 'PERSISTENT' }], 'persistent', 'absent'], [[{ boot: true, type: 'SCRATCH' }], 'ephemeral', 'present'],
    [[{ boot: true, type: 'PERSISTENT' }, { type: 'SCRATCH' }], 'persistent', 'present'],
    [[{ boot: true, type: 'PERSISTENT' }, { boot: true, type: 'PERSISTENT' }], 'unknown', 'absent'],
    [[{ boot: true, type: 'PERSISTENT' }, null], 'unknown', 'unknown'],
    [[{ type: 'PERSISTENT' }], 'unknown', 'absent'],
  ])('does not infer GCP root/storage defaults from absent or malformed fields', (disks, rootStorage, localStorage) => {
    expect(gcpVmDetails(connection, zone, { ...raw, disks })).toMatchObject({ rootStorage, localStorage });
  });
  it.each([{ type: ['PERSISTENT'] }, { type: ['SCRATCH'] }, { type: { value: 'PERSISTENT' } }, { type: null }])('does not coerce malformed disk type %j into storage evidence', ({ type }) => {
    expect(gcpVmDetails(connection, zone, { ...raw, disks: [{ boot: true, type }] })).toMatchObject({ rootStorage: 'unknown', localStorage: 'unknown' });
  });
  it('keeps unknown state and foreign/malformed machine type unknown without following URLs', () => {
    expect(gcpVmDetails(connection, zone, { ...raw, status: 'NEW_STATE', machineType: 'https://attacker.test/machineTypes/e2-medium' })).toMatchObject({ state: 'unknown', machineType: null });
    expect(gcpVmDetails(connection, zone, { ...raw, status: 'TERMINATED', machineType: `${zone}/machineTypes/e2-medium` })).toMatchObject({ state: 'TERMINATED', machineType: 'e2-medium' });
  });
  it.each([Number('18446744073709551610'), '18446744073709551616', '00123', '-1', 'vm-name', null])('rejects unsafe or noncanonical GCP native id %s', id => {
    expect(() => gcpVmDetails(connection, zone, { ...raw, id })).toThrow('Invalid Google Cloud resource identity');
  });
  it('retains full uint64 digits and rejects foreign provider zone or selfLink', () => {
    const id = `projects/123456789012/${zone}/instances/${raw.id}`;
    expect(gcpVmTarget(connection, id)).toEqual({ zone: 'europe-west1-b', nativeId: raw.id });
    expect(gcpVmDetails(connection, zone, raw).id).toBe(id);
    expect(() => gcpVmDetails(connection, zone, { ...raw, zone: 'https://www.googleapis.com/compute/v1/projects/foreign/zones/europe-west1-b' })).toThrow();
    expect(() => gcpVmDetails(connection, zone, { ...raw, selfLink: `https://www.googleapis.com/compute/v1/projects/customer-project/${zone}/instances/different-name` })).toThrow();
  });
  it.each([
    [{ InstanceId: 'i-123abc' }, 'regular', 'unknown', 'unknown'],
    [{ InstanceId: 'i-123abc', InstanceLifecycle: 'spot', RootDeviceType: 'ebs' }, 'spot', 'persistent', 'unknown'],
    [{ InstanceId: 'i-123abc', RootDeviceType: 'instance-store' }, 'regular', 'ephemeral', 'present'],
    [{ InstanceId: 'i-123abc', InstanceLifecycle: 'future-kind', State: { Name: 'future-state' }, RootDeviceType: 'future-root' }, 'unknown', 'unknown', 'unknown'],
  ])('derives AWS facts from the current response; an omitted lifecycle is an on-demand VM', (vm, provisioning, rootStorage, localStorage) => {
    expect(awsVmDetails({ ...connection, provider: 'aws', scopeId: '123456789012' }, 'eu-west-1', vm as Instance)).toMatchObject({ provisioning, rootStorage, localStorage, state: 'unknown' });
  });
});
