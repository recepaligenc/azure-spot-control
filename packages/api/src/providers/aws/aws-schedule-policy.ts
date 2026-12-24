import { BadRequestException } from '@nestjs/common';
import type { CloudConnectionDoc } from '../../org/mt-cloud-connections/cloud-connections.repo';
import { awsVmTarget } from '../cloud-vm-details';
import { AWS_SCHEDULE_BASELINE } from './aws-schedule-actions.generated';
import { AWS_OVERRIDE_KEYS, AWS_SCHEDULE_KEYS } from './aws-schedule-intent';
const reads = ['ec2:DescribeInstances', 'ec2:DescribeInstanceTypes', 'ec2:DescribeSpotInstanceRequests'];
export function awsSchedulePolicy(connection: CloudConnectionDoc, resourceId?: string) {
  const nonce = connection.aws?.schedule?.nonce;
  if (connection.provider !== 'aws' || !/^\d{12}$/.test(connection.scopeId) || !/^n[a-f0-9]{24}$/.test(nonce ?? '')
      || !connection.regions.length || connection.regions.some(r => !/^(?!cn-|us-gov-)[a-z]{2}-[a-z]+-[1-9][0-9]?$/.test(r))) throw new BadRequestException('Invalid AWS schedule scope');
  if (resourceId) awsVmTarget(connection, resourceId);
  const generated = new Set<string>(AWS_SCHEDULE_BASELINE.flatMap(row => [...row.actions]));
  if ([...reads, 'ec2:CreateTags'].some(a => !generated.has(a))) throw new Error('Generated AWS schedule inventory is incomplete');
  return { Version: '2012-10-17', Statement: [
    { Effect: 'Allow', Action: reads, Resource: ['*'] },
    { Effect: 'Allow', Action: ['ec2:CreateTags'], Resource: resourceId ? [resourceId] : connection.regions.map(region => `arn:aws:ec2:${region}:${connection.scopeId}:instance/*`),
      Condition: { StringEquals: { 'aws:ResourceTag/managedBy': 'spot-gatekeeper', 'aws:ResourceTag/spotOrg': nonce! },
        'ForAllValues:StringEquals': { 'aws:TagKeys': [...AWS_SCHEDULE_KEYS, ...AWS_OVERRIDE_KEYS] }, Null: { 'aws:TagKeys': 'false' } } },
  ] };
}
