import { awsPriority } from './aws/aws-power-control';
import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import type { Instance } from '@aws-sdk/client-ec2';
import type { CloudVmDetailsV1 } from '../../../contracts/src/cloud-connections';
import type { CloudConnectionDoc } from '../org/mt-cloud-connections/cloud-connections.repo';

export const objectRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const zonePattern = /^[a-z]+-[a-z0-9]+[0-9]-[a-z]$/;
const namePattern = /^[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const uint64 = (value: unknown): value is string => typeof value === 'string' && /^[1-9][0-9]{0,19}$/.test(value) && BigInt(value) <= 18446744073709551615n;
const invalidIdentity = () => new ServiceUnavailableException('Invalid Google Cloud resource identity');
const displayName = (value: unknown, fallback: string) => typeof value === 'string' && value.length > 0 && value.length <= 256 && ![...value].some(c => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127) ? value : fallback;
const base = (connection: CloudConnectionDoc) => ({ connectionId: connection._id, generation: connection.generation, provider: connection.provider,
  asOf: new Date().toISOString(), management: { power: 'not-enabled' as const, eligibility: 'not-assessed' as const } });

/** Reject caller-selected foreign scopes before any credential exchange or provider call. */
export function awsVmTarget(connection: CloudConnectionDoc, id: string): { region: string; instanceId: string } {
  const match = typeof id === 'string' && id.length <= 512 ? /^arn:aws:ec2:([a-z0-9-]+):([0-9]{12}):instance\/(i-[0-9a-f]{1,32})$/.exec(id) : null;
  if (connection.provider !== 'aws' || !match || match[2] !== connection.scopeId || !connection.regions.includes(match[1])) throw new BadRequestException('Choose a VM in this connection scope');
  return { region: match[1], instanceId: match[3] };
}
export function gcpVmTarget(connection: CloudConnectionDoc, id: string): { zone: string; nativeId: string } {
  const match = typeof id === 'string' && id.length <= 512 ? /^projects\/([1-9][0-9]{5,29})\/zones\/([^/]+)\/instances\/([^/]+)$/.exec(id) : null;
  if (connection.provider !== 'gcp' || !match || match[1] !== connection.gcp?.projectNumber || !zonePattern.test(match[2]) || !uint64(match[3])) throw new BadRequestException('Choose a VM in this connection scope');
  return { zone: match[2], nativeId: match[3] };
}
export function awsVmDetails(connection: CloudConnectionDoc, region: string, vm: Instance): CloudVmDetailsV1 {
  const states = ['pending', 'running', 'shutting-down', 'terminated', 'stopping', 'stopped'];
  return { ...base(connection), id: `arn:aws:ec2:${region}:${connection.scopeId}:instance/${vm.InstanceId}`,
    name: displayName(vm.Tags?.find(t => t.Key === 'Name')?.Value, vm.InstanceId!), location: region,
    state: vm.State?.Name && states.includes(vm.State.Name) ? vm.State.Name : 'unknown',
    machineType: typeof vm.InstanceType === 'string' && /^[a-z0-9][a-z0-9.-]{0,79}$/.test(vm.InstanceType) ? vm.InstanceType : null,
    // AWS omits the field for an on-demand VM; awsPriority is the one rule for that (an unfamiliar value stays unknown).
    provisioning: awsPriority(vm.InstanceLifecycle),
    rootStorage: vm.RootDeviceType === 'ebs' ? 'persistent' : vm.RootDeviceType === 'instance-store' ? 'ephemeral' : 'unknown',
    // EBS boot does not prove absence of instance-store secondary devices or safe Spot stopping.
    localStorage: vm.RootDeviceType === 'instance-store' ? 'present' : 'unknown' };
}
function gcpPath(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 512) return null;
  return value.replace(/^https:\/\/(?:www|compute)\.googleapis\.com\/compute\/v1\//, '');
}
export function gcpVmDetails(connection: CloudConnectionDoc, scope: string, raw: unknown): CloudVmDetailsV1 {
  if (!scope.startsWith('zones/') || !zonePattern.test(scope.slice(6)) || !objectRecord(raw) || !uint64(raw.id) || typeof raw.name !== 'string' || !namePattern.test(raw.name)) throw invalidIdentity();
  const zone = scope.slice(6), gcp = connection.gcp!;
  if (raw.zone !== undefined && ![scope, `projects/${gcp.projectId}/${scope}`, `projects/${gcp.projectNumber}/${scope}`].includes(gcpPath(raw.zone) ?? '')) throw invalidIdentity();
  if (raw.selfLink !== undefined && ![`projects/${gcp.projectId}/${scope}/instances/${raw.name}`, `projects/${gcp.projectNumber}/${scope}/instances/${raw.name}`].includes(gcpPath(raw.selfLink) ?? '')) throw invalidIdentity();
  const states = ['PROVISIONING', 'STAGING', 'RUNNING', 'STOPPING', 'SUSPENDING', 'SUSPENDED', 'REPAIRING', 'TERMINATED'];
  const scheduling = objectRecord(raw.scheduling) ? raw.scheduling : undefined;
  let provisioning: CloudVmDetailsV1['provisioning'] = 'unknown';
  if (scheduling && (scheduling.preemptible === undefined || typeof scheduling.preemptible === 'boolean')) {
    if (scheduling.provisioningModel === 'SPOT') provisioning = 'spot';
    else if (scheduling.provisioningModel === undefined || scheduling.provisioningModel === 'STANDARD') {
      provisioning = scheduling.preemptible === true ? 'spot' : scheduling.provisioningModel === 'STANDARD' ? 'regular' : 'unknown';
    }
  }
  const disks = Array.isArray(raw.disks) ? raw.disks : null;
  const boot = disks?.filter(d => objectRecord(d) && d.boot === true) ?? [];
  const validDisks = !!disks?.length && disks.every(d => objectRecord(d) && typeof d.type === 'string' && ['PERSISTENT', 'SCRATCH'].includes(d.type) && (d.boot === undefined || typeof d.boot === 'boolean'));
  const rootStorage = validDisks && boot.length === 1 ? boot[0].type === 'PERSISTENT' ? 'persistent' : 'ephemeral' : 'unknown';
  const localStorage = disks?.some(d => objectRecord(d) && d.type === 'SCRATCH') ? 'present' : validDisks ? 'absent' : 'unknown';
  const machine = gcpPath(raw.machineType);
  const allowedPrefixes = [`${scope}/machineTypes/`, `projects/${gcp.projectId}/${scope}/machineTypes/`, `projects/${gcp.projectNumber}/${scope}/machineTypes/`];
  const prefix = machine && allowedPrefixes.find(p => machine.startsWith(p));
  const leaf = machine && prefix ? machine.slice(prefix.length) : null;
  const machineType = leaf && /^[a-z][a-z0-9-]{0,79}$/.test(leaf) ? leaf : null;
  return { ...base(connection), id: `projects/${gcp.projectNumber}/${scope}/instances/${raw.id}`, name: raw.name, location: zone,
    state: typeof raw.status === 'string' && states.includes(raw.status) ? raw.status : 'unknown', machineType, provisioning, rootStorage, localStorage };
}
