import { BadRequestException } from '@nestjs/common';
import type { CloudConnectionDoc } from '../../org/mt-cloud-connections/cloud-connections.repo';
import { AWS_BILLING_BASELINE } from './aws-billing-actions.generated';
const envelope = new Set(['ce:GetCostAndUsage', 'aws-portal:ViewBilling']);
/** The generator includes ViewBilling as a GetCostAndUsage authorization dependency; never add writes/opt-ins. */
export function awsBillingPolicy(connection: CloudConnectionDoc) {
  if (connection.provider !== 'aws' || !/^\d{12}$/.test(connection.scopeId)) throw new BadRequestException('Invalid billing scope');
  const generated = new Set<string>(AWS_BILLING_BASELINE.flatMap(row => [...row.actions]));
  if ([...envelope].some(action => !generated.has(action))) throw new Error('Generated billing permission inventory is incomplete');
  return { Version: '2012-10-17', Statement: AWS_BILLING_BASELINE.map(row => ({ Effect: 'Allow',
    Action: row.actions.filter(action => envelope.has(action)),
    Resource: row.unscoped ? ['*'] : [`arn:aws:billing::${connection.scopeId}:billingview/primary`],
  })).filter(row => row.Action.length > 0) };
}
