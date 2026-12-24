import { BadRequestException } from '@nestjs/common';
import type { CloudConnectionDoc } from '../../org/mt-cloud-connections/cloud-connections.repo';
import { awsVmTarget } from '../cloud-vm-details';
import { AWS_CONTROL_BASELINE } from './aws-control-actions.generated';

// Product envelope intersects the generated action inventory; future SDK additions cannot widen control rights.
const envelope = new Set(['ec2:DescribeInstances', 'ec2:DescribeInstanceTypes', 'ec2:DescribeSpotInstanceRequests',
  'ec2:DescribeInstanceAttribute', 'ec2:StartInstances', 'ec2:StopInstances']);
export function awsControlPolicy(connection: CloudConnectionDoc, resourceId?: string) {
  const nonce = connection.aws?.control?.nonce;
  if (connection.provider !== 'aws' || !/^[0-9]{12}$/.test(connection.scopeId) || !/^n[a-f0-9]{24}$/.test(nonce ?? '') ||
      !connection.regions.length || connection.regions.some(r => !/^(?!cn-|us-gov-)[a-z]{2}-[a-z]+-[1-9][0-9]?$/.test(r))) throw new BadRequestException('Invalid AWS control scope');
  if (resourceId) awsVmTarget(connection, resourceId);
  const generated = new Set<string>(AWS_CONTROL_BASELINE.flatMap(row => [...row.actions]));
  if ([...envelope].some(action => !generated.has(action))) throw new Error('Generated AWS control permission inventory is incomplete');
  return { Version: '2012-10-17', Statement: AWS_CONTROL_BASELINE.map(row => ({ Effect: 'Allow',
    Action: row.actions.filter(action => envelope.has(action)),
    Resource: row.unscoped ? ['*'] : resourceId ? [resourceId] : connection.regions.map(region => `arn:aws:ec2:${region}:${connection.scopeId}:instance/*`),
    ...(!row.unscoped ? { Condition: { StringEquals: { 'aws:ResourceTag/managedBy': 'spot-gatekeeper', 'aws:ResourceTag/spotOrg': nonce! } } } : {}),
  })).filter(row => row.Action.length > 0) };
}
