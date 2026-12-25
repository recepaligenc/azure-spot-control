import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import type { CloudSetupArtifactV1 } from '../../../../contracts/src/cloud-connections';
import type { CloudConnectionDoc } from '../mt-cloud-connections/cloud-connections.repo';
import { GcpWorkloadAssertion } from '../../providers/gcp/gcp-workload-assertion.port';
import { awsBillingPolicy } from '../../providers/aws/aws-billing-policy';
import { awsControlPolicy } from '../../providers/aws/aws-control-policy';
import { awsSchedulePolicy } from '../../providers/aws/aws-schedule-policy';
import { gcpNameGeneration, INSTALLED_NAMES, namesFor } from '../../azure/ownership-names';
/** The two tags a customer puts on a machine to hand it to this connection, in the connection's own name generation. */
const ownerTagsText = (code: string): string => { const n = namesFor(code); return `${n.managedBy}=${n.managedValue} and ${n.owner}=${code}`; };
@Injectable()
export class ConnectionArtifactsService {
  constructor(private readonly assertion: GcpWorkloadAssertion) {}
  private async template(name: string): Promise<string> {
    // Fixed internal names only; supports the monorepo root, yarn workspace cwd and baked runtime image.
    for (const root of [resolve(process.cwd(), 'infra/onboarding'), resolve(process.cwd(), '../../infra/onboarding')]) {
      try { return await readFile(resolve(root, name), 'utf8'); } catch { /* try the other packaged root */ }
    }
    throw new ServiceUnavailableException('Connection setup templates are missing from this deployment');
  }
  async artifact(connection: CloudConnectionDoc, purpose: 'inventory' | 'power' | 'billing' | 'schedule' = 'inventory'): Promise<CloudSetupArtifactV1> {
    if (purpose !== 'inventory' && connection.provider !== 'aws') throw new ServiceUnavailableException('Power setup is only available for AWS');
    let filename: string, content: string, instructions: string[];
    if (connection.provider === 'aws' && connection.aws) {
      const template = JSON.parse(await this.template('aws/connection.yaml'));
      const control = purpose === 'power' ? connection.aws.control : undefined;
      const billing = purpose === 'billing' ? connection.aws.billing : undefined;
      const schedule = purpose === 'schedule' ? connection.aws.schedule : undefined;
      if (purpose === 'schedule' && (!schedule || schedule.status === 'revoked')) throw new ServiceUnavailableException('Prepare an active separate AWS schedule binding first');
      if (purpose === 'billing' && (!billing || billing.status === 'revoked')) throw new ServiceUnavailableException('Prepare an active separate billing binding first');
      const selected = control ?? billing ?? schedule;
      if (purpose === 'power' && (!control || control.status === 'revoked')) throw new ServiceUnavailableException('Prepare an active AWS control binding first');
      const values = { VendorPrincipal: connection.aws.vendorPrincipal, ExternalId: selected?.externalId ?? connection.aws.externalId, CustomerAccountId: connection.scopeId, RoleName: (selected?.roleArn ?? connection.aws.roleArn).split('/').pop()! };
      for (const [key, value] of Object.entries(values)) template.Parameters[key].Default = value;
      content = JSON.stringify(template, null, 2) + '\n'; filename = `${connection._id}-cloudformation.json`;
      instructions = ['Review the exact account, vendor principal and ExternalId.', 'Create a CloudFormation stack in the selected customer account with CAPABILITY_NAMED_IAM.', 'Return here and verify the connection. No application login is created by AWS.', 'To revoke provider trust, delete only the stack created for this connection. Disconnect also blocks future application requests.'];
      if (control) {
        template.Description = 'Separate tag-bound AWS power control. No create, terminate, ownership tag writes, billing or IAM management permissions.';
        template.Resources.InventoryRole.Properties.Policies = [{ PolicyName: 'ScopedPowerControl', PolicyDocument: awsControlPolicy(connection) }];
        template.Resources.ControlRole = template.Resources.InventoryRole; delete template.Resources.InventoryRole;
        template.Outputs.RoleArn.Value = { 'Fn::GetAtt': ['ControlRole', 'Arn'] };
        content = JSON.stringify(template, null, 2) + '\n'; filename = `${connection._id}-power-control-cloudformation.json`;
        instructions = ['Review and apply this separate power-control stack; keep the existing inventory stack.',
          `Only instances you explicitly adopt with ${ownerTagsText(control.nonce)} can receive power actions. This application cannot set these ownership tags.`,
          'Select one standalone persistent Spot VM with EBS and no instance-store storage to verify the setup. Verification performs permission dry runs and no power transition.',
          'Starting incurs AWS compute charges. Stopped instances retain billable EBS storage. Scheduling and cost access are separate.',
          'Revoke application control here and delete only this separate control stack to revoke its AWS trust. Already dispatched requests may still complete.'];
      }
      if (billing) {
        template.Description = 'Separate read-only AWS billing role; primary view only. No power, tag writes, opt-ins or billing settings changes.';
        template.Resources.InventoryRole.Properties.Policies = [{ PolicyName: 'PrimaryBillingRead', PolicyDocument: awsBillingPolicy(connection) }];
        template.Resources.BillingRole = template.Resources.InventoryRole; delete template.Resources.InventoryRole;
        template.Outputs.RoleArn.Value = { 'Fn::GetAtt': ['BillingRole', 'Arn'] };
        content = JSON.stringify(template, null, 2) + '\n'; filename = `${connection._id}-billing-cloudformation.json`;
        instructions = ['Review and apply this separate billing stack; keep inventory and power stacks unchanged.',
          'The role reads the primary billing view and includes the generated ViewBilling compatibility dependency. It grants account billing read access, not power or billing-setting changes. The application only requests the selected account and exact ownership-tag slice.',
          `For usage to enter this slice, adopt intended resources with ${ownerTagsText(billing.ownershipNonce)}; activate both cost allocation tags in the billing account. This application does not write tags or enable billing settings.`,
          'Trust verification only checks identity and ExternalId; it sends no billed Cost Explorer query and does not prove cost permission.',
          'Actual queries require a separate explicit request allowance. Primary-view requests cost USD 0.01 each; no automatic retries or additional pages. Hourly/resource-level opt-ins and custom billing views are excluded.',
          'Tagged usage excludes costs without matching tags and costs before tag activation/adoption. It is not the full account bill. Stopped VMs can retain billable disks and IPs.',
          'Revoke application billing access here and delete only this separate stack to revoke cloud trust.'];
      }
      if (schedule) {
        template.Description = 'Separate AWS schedule-intent role. Only exact schedule/manual-override tag keys on owned instances; no power, create, delete or ownership writes.';
        template.Resources.InventoryRole.Properties.Policies = [{ PolicyName: 'ScopedScheduleIntent', PolicyDocument: awsSchedulePolicy(connection) }];
        template.Resources.ScheduleRole = template.Resources.InventoryRole; delete template.Resources.InventoryRole;
        template.Outputs.RoleArn.Value = { 'Fn::GetAtt': ['ScheduleRole', 'Arn'] };
        content = JSON.stringify(template, null, 2) + '\n'; filename = `${connection._id}-schedule-cloudformation.json`;
        instructions = ['Review this separate schedule-intent stack; retain inventory, power and billing stacks.',
          `Only instances with ${ownerTagsText(schedule.nonce)} are writable. Only five schedule keys and three manual-override keys may change; unrelated/ownership/AWS-reserved tags cannot be written.`,
          'Verification checks trust and CreateTags dry-run permission on one eligible persistent Spot instance; no tags or power are changed.',
          'This tag-only role cannot start or stop a VM. Automation also requires the separate verified power role and an explicit per-VM ongoing compute-charge acknowledgement.',
          'EC2 has no native tag compare-and-set. Product commands are durably serialized; external tag edits may cause conflicts and must be reviewed before resuming automation.',
          'Revocation blocks future application dispatch. Already accepted writes can still complete. Delete only this separate stack to revoke its AWS trust.'];
      }
    } else if (connection.provider === 'gcp' && connection.gcp) {
      const g = connection.gcp, names = gcpNameGeneration(g);
      if (names === null) throw new ServiceUnavailableException('The stored Google Cloud names of this connection are inconsistent; create a new connection');
      if (g.issuer !== this.assertion.issuer()) throw new ServiceUnavailableException('The configured issuer changed; create a new connection');
      const config = { project_id: g.projectId, project_number: g.projectNumber, pool_id: g.poolId, provider_id: g.providerId, service_account_id: g.serviceAccount.split('@')[0], role_id: `${INSTALLED_NAMES[names].gcpRole}${connection._id.slice(2)}`, issuer: g.issuer, audience: g.audience, subject: g.subject, jwks_json: JSON.stringify(this.assertion.publicJwks()) };
      content = (await this.template('gcp/variables.tf')).replace('@@CONNECTION@@', JSON.stringify(config, null, 2)) + '\n' + await this.template('gcp/main.tf') + '\n' + await this.template('gcp/outputs.tf');
      filename = `${connection._id}-connection.tf`;
      instructions = ['Review the project identity, inventory permissions and complete public signing-key set. Keep the old key while adding its replacement.', 'Save this file in the original dedicated directory, then run terraform init, terraform plan and terraform apply with your authorized Google Cloud operator credentials. The uploaded JWKS replaces the previous set.', 'Return here and verify. For rotation, select the replacement signing key and verify it before this connection switches. No service-account key file is created or uploaded.', 'To revoke provider trust, terraform destroy only this dedicated connection configuration. Removing a signing key does not revoke already-issued Google access tokens. Do not remove the old key until every connection and API replica has completed the rotation and token drain.'];
    } else throw new ServiceUnavailableException('Unknown connection setup type');
    return { filename, content, sha256: createHash('sha256').update(content).digest('hex'), instructions };
  }
}
