import { Injectable } from '@nestjs/common';
import { AwsLiveSdk } from './aws/aws-live-sdk';
import { GcpLiveTransport } from './gcp/gcp-live-transport';
import type { CloudConnectionDoc } from '../org/mt-cloud-connections/cloud-connections.repo';
import type { GcpSigningSelection } from './gcp/gcp-workload-assertion.port';
@Injectable()
export class CloudConnectionFactory {
  constructor(private readonly aws: AwsLiveSdk, private readonly gcp: GcpLiveTransport) {}
  verifyGcpSigningKey(connection: CloudConnectionDoc, candidate: GcpSigningSelection) {
    if (connection.provider !== 'gcp') throw new Error('Signing-key verification requires a Google Cloud connection');
    return this.gcp.inventory(connection, candidate);
  }
  vm(connection: CloudConnectionDoc, resourceId: string) {
    switch (connection.provider) {
      case 'aws': return this.aws.vm(connection, resourceId);
      case 'gcp': return this.gcp.vm(connection, resourceId);
      default: throw new Error('Unsupported cloud connection provider');
    }
  }
  inventory(connection: CloudConnectionDoc, checkTrust = false) {
    switch (connection.provider) {
      case 'aws': return this.aws.inventory(connection, checkTrust);
      case 'gcp': return this.gcp.inventory(connection);
      default: throw new Error('Unsupported cloud connection provider');
    }
  }
}
