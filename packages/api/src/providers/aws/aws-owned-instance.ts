import { ConflictException } from '@nestjs/common';
import { EC2Client, DescribeInstancesCommand, DescribeInstanceTypesCommand, DescribeSpotInstanceRequestsCommand, type Instance, type SpotInstanceRequest } from '@aws-sdk/client-ec2';
import type { CloudConnectionDoc } from '../../org/mt-cloud-connections/cloud-connections.repo';
import { generationOf, namesFor, otherGeneration, ownKeysOf } from '../../azure/ownership-names';
const refuse = (code: string): never => { throw new ConflictException({ code, message: 'Fresh AWS evidence does not permit this power action.' }); };
function owned(instance: Instance, nonce: string): void {
  const names = namesFor(nonce), tags = instance.Tags;
  if (!Array.isArray(tags) || tags.some(t => !t || typeof t.Key !== 'string' || typeof t.Value !== 'string')) refuse('ownership-unverified');
  for (const [key, expected] of [[names.managedBy, names.managedValue], [names.owner, nonce]]) {
    const aliases = tags!.filter(t => t.Key!.toLowerCase() === key.toLowerCase());
    if (aliases.length !== 1 || aliases[0].Key !== key || aliases[0].Value !== expected) refuse('ownership-unverified');
  }
  // Any key of the other name generation means two claims on one machine: refused for everybody, equal owners included.
  const others = new Set(ownKeysOf(otherGeneration(generationOf(nonce)!)).map(k => k.toLowerCase()));
  if (tags!.some(t => others.has(t.Key!.toLowerCase()))) refuse('ownership-unverified');
  // Reserved AWS controller tags cannot be removed by this runtime. Fleet/ASG/group-owned boxes stay outside it.
  if (tags!.some(t => /^aws:/i.test(t.Key!) && /fleet|autoscaling|eks:cluster/i.test(t.Key!))) refuse('controller-managed');
  if (instance.InstanceLifecycle !== 'spot' || instance.RootDeviceType !== 'ebs') refuse('persistent-spot-required');
  if (!instance.InstanceType || !/^[a-z0-9][a-z0-9-]*\.[a-z0-9]+$/.test(instance.InstanceType)) refuse('instance-type-unverified');
}

/** Shared fresh eligibility facts; these reads do not grant permission to mutate power or intent. */
export async function readOwnedAwsInstance(client: EC2Client, connection: CloudConnectionDoc, instanceId: string, nonce: string, signal: AbortSignal): Promise<{ instance: Instance; request: SpotInstanceRequest }> {
  if (generationOf(nonce) === null) refuse('ownership-unverified');
  const out = await client.send(new DescribeInstancesCommand({ InstanceIds: [instanceId] }), { abortSignal: signal });
  if (out.NextToken || !Array.isArray(out.Reservations) || out.Reservations.length !== 1 ||
      out.Reservations[0]?.OwnerId !== connection.scopeId || !Array.isArray(out.Reservations[0].Instances) ||
      out.Reservations[0].Instances.length !== 1 || out.Reservations[0].Instances[0]?.InstanceId !== instanceId) refuse('instance-identity-unverified');
  const instance = out.Reservations![0].Instances![0]; owned(instance, nonce);
  const type = await client.send(new DescribeInstanceTypesCommand({ InstanceTypes: [instance.InstanceType!] }), { abortSignal: signal });
  if (type.NextToken || !Array.isArray(type.InstanceTypes) || type.InstanceTypes.length !== 1 ||
      type.InstanceTypes[0]?.InstanceType !== instance.InstanceType || type.InstanceTypes[0].InstanceStorageSupported !== false ||
      type.InstanceTypes[0].InstanceStorageInfo !== undefined) refuse('local-storage-unverified');
  const requestId = instance.SpotInstanceRequestId;
  if (typeof requestId !== 'string' || !/^sir-[a-z0-9]{1,64}$/.test(requestId)) refuse('spot-request-unverified');
  const requests = await client.send(new DescribeSpotInstanceRequestsCommand({ SpotInstanceRequestIds: [requestId!] }), { abortSignal: signal });
  if (requests.NextToken || !Array.isArray(requests.SpotInstanceRequests) || requests.SpotInstanceRequests.length !== 1) refuse('spot-request-unverified');
  const request = requests.SpotInstanceRequests![0];
  if (!request || request.SpotInstanceRequestId !== requestId || request.InstanceId !== instanceId || request.Type !== 'persistent' ||
      !['active', 'disabled'].includes(request.State ?? '') ||
      (request.LaunchGroup !== undefined && request.LaunchGroup !== '') ||
      (request.AvailabilityZoneGroup !== undefined && request.AvailabilityZoneGroup !== '')) refuse('standalone-persistent-request-required');
  return { instance, request };
}
