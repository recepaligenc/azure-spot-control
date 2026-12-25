import { Injectable, ForbiddenException, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { STSClient, AssumeRoleCommand, GetCallerIdentityCommand } from '@aws-sdk/client-sts';
import { EC2Client, type Instance, DescribeInstancesCommand, DescribeInstanceTypesCommand, DescribeInstanceAttributeCommand, DescribeSpotInstanceRequestsCommand } from '@aws-sdk/client-ec2';
import type { CloudConnectionDoc } from '../../org/mt-cloud-connections/cloud-connections.repo';
import { awsVmDetails, awsVmTarget } from '../cloud-vm-details';
import { awsRuntimeCredentials } from './aws-identity-certificate';
import { awsControlPolicy } from './aws-control-policy';
import type { CloudInventoryV1, CloudVmDetailsV1 } from '../../../../contracts/src/cloud-connections';
import type { AwsAdapterBindingV1, AwsAdapterInventoryRequestV1, AwsAdapterInventoryV1, AwsAdapterVmRequestV1, AwsAdapterVmV1 } from '../../../../contracts/src/aws-adapter';
import { AwsAdapterClient } from './aws-adapter-client';
import { generationOf, INSTALLED_NAMES, isAwsRoleArn, otherGeneration } from '../../azure/ownership-names';

const ROLE = /^arn:aws:iam::([0-9]{12}):role\/(?:[A-Za-z0-9+=,.@_-]+\/)*([A-Za-z0-9+=,.@_-]+)$/;
const denied = (e: unknown) => ['AccessDenied', 'AccessDeniedException'].includes((e as { name?: string })?.name ?? '');
const adapterUnavailable = (message: string) => new ServiceUnavailableException({ code: 'aws-adapter-unavailable', message });
const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const isString = (v: unknown): v is string => typeof v === 'string';

const INSTANCE_ARN = /^arn:aws:ec2:([a-z0-9-]+):([0-9]{12}):instance\/(i-[0-9a-f]+)$/;
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/; // the adapter writes exactly milliseconds
/**
 * Accepts only a well-formed adapter inventory for THIS connection: every resource is a canonical instance ARN of the
 * connection's account in one of its configured regions, its location is that region, every error names a configured
 * region with a known code, and asOf is a real UTC instant. Anything else is not a result (review round 1, F2).
 */
function adapterInventory(value: unknown, connection: CloudConnectionDoc): CloudInventoryV1 {
  const bad = () => adapterUnavailable('AWS adapter returned an unreadable inventory');
  if (!isRecord(value) || !Array.isArray(value.resources) || typeof value.complete !== 'boolean' || !Array.isArray(value.errors) ||
      !isString(value.asOf) || !ISO_INSTANT.test(value.asOf) || !Number.isFinite(Date.parse(value.asOf)) || new Date(value.asOf).toISOString() !== value.asOf) throw bad();
  if (value.resources.length > 10_000 || value.errors.length > connection.regions.length) throw bad();
  const resources = value.resources.map(row => {
    const arn = isRecord(row) && isString(row.id) ? INSTANCE_ARN.exec(row.id) : null;
    if (!isRecord(row) || !arn || arn[2] !== connection.scopeId || !connection.regions.includes(arn[1]) || row.location !== arn[1] ||
        !isString(row.name) || row.name.length > 256 || !isString(row.state) || row.state.length > 32 || typeof row.spot !== 'boolean') throw bad();
    return { id: row.id as string, name: row.name, location: row.location as string, state: row.state, spot: row.spot };
  });
  const errors = value.errors.map(row => {
    if (!isRecord(row) || !isString(row.scope) || !connection.regions.includes(row.scope) || (row.code !== 'permission-denied' && row.code !== 'inventory-unavailable')) throw bad();
    return { scope: row.scope, code: row.code };
  });
  if (value.complete !== (errors.length === 0)) throw bad();
  return { resources, complete: value.complete, errors, asOf: value.asOf };
}

/** True when the role's brand is that of the OTHER name generation than the connection's ownership code (where it has one). */
function otherBrandRole(roleName: string, code: string | undefined): boolean {
  if (code === undefined) return false; // connections made before the code existed: nothing to compare with
  const generation = generationOf(code);
  if (generation === null) return true;
  const other = INSTALLED_NAMES[otherGeneration(generation)];
  return [other.awsInventoryRole, other.awsControlRole, other.awsScheduleRole, other.awsBillingRole].some(prefix => roleName.startsWith(prefix));
}

const CONNECTION_ID = /^cc[a-f0-9]{24}$/;
const ADAPTER_REGION = /^(?!cn-|us-gov-)[a-z]{2}-[a-z]+-[1-9][0-9]?$/;
/** The adapter's own binding rules (IdentityChain.ValidateBinding), checked before forwarding (review round 1, F5). */
function forwardable(binding: AwsAdapterBindingV1): AwsAdapterBindingV1 {
  if (!CONNECTION_ID.test(binding.connectionId) || !/^[0-9]{12}$/.test(binding.accountId) || binding.regions.length > 32 ||
      binding.regions.some(r => !ADAPTER_REGION.test(r)) || !isString(binding.externalId) || binding.externalId.length < 2 || binding.externalId.length > 1224) {
    throw new ForbiddenException({ code: 'identity-binding-invalid', message: 'AWS connection identity does not match its configured trust' });
  }
  return binding;
}

const nullableString = (v: unknown): v is string | null => v === null || isString(v);
type PowerFacts = NonNullable<CloudVmDetailsV1['awsPowerFacts']>;
const REQUEST_TYPES: readonly string[] = ['persistent', 'one-time', 'unknown'];
const REQUEST_STATES: readonly string[] = ['open', 'active', 'disabled', 'cancelled', 'closed', 'failed', 'unknown'];
const PROTECTIONS: readonly string[] = ['enabled', 'disabled', 'unknown'];
interface AdapterVm { instance: AwsAdapterVmV1['instance']; localStorage: AwsAdapterVmV1['localStorage']; powerFacts: PowerFacts | null }
/** Accepts only a well-formed adapter VM answer for the requested region and instance. */
function adapterVm(value: unknown, target: { region: string; instanceId: string }): AdapterVm {
  const bad = () => adapterUnavailable('AWS adapter returned an unreadable VM answer');
  if (!isRecord(value) || value.region !== target.region || !isRecord(value.instance) || value.instance.instanceId !== target.instanceId) throw bad();
  const i = value.instance;
  if (!nullableString(i.name) || !nullableString(i.state) || !nullableString(i.instanceType) || !nullableString(i.instanceLifecycle) || !nullableString(i.rootDeviceType)) throw bad();
  if (value.localStorage !== null && value.localStorage !== 'present' && value.localStorage !== 'absent') throw bad();
  const p = value.powerFacts;
  let powerFacts: PowerFacts | null = null;
  if (p !== null) {
    if (!isRecord(p) || !isString(p.spotRequestType) || !REQUEST_TYPES.includes(p.spotRequestType) || !isString(p.spotRequestState) || !REQUEST_STATES.includes(p.spotRequestState) ||
        !isString(p.stopProtection) || !PROTECTIONS.includes(p.stopProtection)) throw bad();
    powerFacts = { spotRequestType: p.spotRequestType as PowerFacts['spotRequestType'], spotRequestState: p.spotRequestState as PowerFacts['spotRequestState'], stopProtection: p.stopProtection as PowerFacts['stopProtection'] };
  }
  return { instance: { instanceId: target.instanceId, name: i.name, state: i.state, instanceType: i.instanceType, instanceLifecycle: i.instanceLifecycle, rootDeviceType: i.rootDeviceType }, localStorage: value.localStorage, powerFacts };
}

@Injectable()
export class AwsLiveSdk {
  // A field, not a constructor parameter: the subclasses have no constructors and the Nest composition root stays unchanged.
  protected adapter = new AwsAdapterClient();
  configured(): boolean { return ROLE.test(process.env.AWS_VENDOR_ROLE_ARN ?? ''); }
  vendorPrincipal(): string {
    if (!this.configured()) throw new ServiceUnavailableException({ code: 'vendor-unconfigured', message: 'AWS vendor runtime identity is not configured' });
    return process.env.AWS_VENDOR_ROLE_ARN!;
  }
  /** The identity-binding check shared by the SDK path and the adapter path; it runs before any network call. */
  protected checkedBinding(connection: CloudConnectionDoc): { aws: NonNullable<CloudConnectionDoc['aws']>; expected: RegExpExecArray; vendor: RegExpExecArray; binding: AwsAdapterBindingV1 } {
    const aws = connection.aws, expected = ROLE.exec(aws?.roleArn ?? '');
    const vendor = ROLE.exec(this.vendorPrincipal())!;
    if (!aws || connection.provider !== 'aws' || !expected || expected[1] !== connection.scopeId || aws.vendorPrincipal !== this.vendorPrincipal() || !connection.regions.length ||
        otherBrandRole(expected[2], aws.ownershipNonce)) {
      throw new ForbiddenException({ code: 'identity-binding-invalid', message: 'AWS connection identity does not match its configured trust' });
    }
    return { aws, expected, vendor, binding: { connectionId: connection._id, accountId: connection.scopeId, regions: connection.regions, roleArn: aws.roleArn, externalId: aws.externalId, vendorPrincipal: aws.vendorPrincipal } };
  }
  protected async withCredentials<T>(connection: CloudConnectionDoc, checkTrust: boolean, read: (credentials: { accessKeyId: string; secretAccessKey: string; sessionToken: string; expiration: Date }, signal: AbortSignal) => Promise<T>, sessionPolicy?: string): Promise<T> {
    const { aws, expected, vendor } = this.checkedBinding(connection);
    const signal = AbortSignal.timeout(60_000);
    const sts = new STSClient({ region: connection.regions[0], credentials: awsRuntimeCredentials(), maxAttempts: 2 });
    try {
      const runtime = await sts.send(new GetCallerIdentityCommand({}), { abortSignal: signal });
      if (runtime.Account !== vendor[1] || !runtime.Arn?.startsWith(`arn:aws:sts::${vendor[1]}:assumed-role/${vendor[2]}/`)) {
        throw new ForbiddenException({ code: 'vendor-identity-mismatch', message: 'AWS runtime identity differs from the configured vendor role' });
      }
      const base = { RoleArn: aws.roleArn, RoleSessionName: connection._id, DurationSeconds: 900, ...(sessionPolicy ? { Policy: sessionPolicy } : {}) };
      const grant = await sts.send(new AssumeRoleCommand({ ...base, ExternalId: aws.externalId }), { abortSignal: signal });
      if (checkTrust) {
        for (const externalId of [undefined, `${aws.externalId}-invalid`]) {
          let refused = false;
          try { await sts.send(new AssumeRoleCommand({ ...base, ...(externalId ? { ExternalId: externalId } : {}) }), { abortSignal: signal }); }
          catch (err) { if (denied(err)) refused = true; else throw err; }
          if (!refused) throw new ForbiddenException({ code: 'external-id-not-enforced', message: 'AWS trust must reject missing and incorrect ExternalId values' });
        }
      }
      const c = grant.Credentials;
      if (!c?.AccessKeyId || !c.SecretAccessKey || !c.SessionToken || !(c.Expiration instanceof Date) || !Number.isFinite(c.Expiration.getTime()) || c.Expiration.getTime() <= Date.now()) throw new ServiceUnavailableException('AWS returned incomplete temporary credentials');
      const credentials = { accessKeyId: c.AccessKeyId, secretAccessKey: c.SecretAccessKey, sessionToken: c.SessionToken, expiration: c.Expiration };
      const customerSts = new STSClient({ region: connection.regions[0], credentials, maxAttempts: 2 });
      try {
        const who = await customerSts.send(new GetCallerIdentityCommand({}), { abortSignal: signal });
        if (who.Account !== connection.scopeId || !who.Arn?.startsWith(`arn:aws:sts::${connection.scopeId}:assumed-role/${expected[2]}/`)) throw new ForbiddenException({ code: 'customer-identity-mismatch', message: 'AWS returned a different customer identity' });
      } finally { customerSts.destroy(); }
      return await read(credentials, signal);
    } finally { sts.destroy(); }
  }
  async inventory(connection: CloudConnectionDoc, checkTrust = false): Promise<CloudInventoryV1> {
    if (this.adapter.uses('read')) {
      const request: AwsAdapterInventoryRequestV1 = { binding: forwardable(this.checkedBinding(connection).binding), checkTrust };
      return adapterInventory(await this.adapter.post<AwsAdapterInventoryV1>('/v1/read/inventory', request), connection);
    }
    return this.withCredentials(connection, checkTrust, async (credentials, signal) => {
      const result: CloudInventoryV1 = { resources: [], complete: true, errors: [], asOf: new Date().toISOString() };
      for (const region of connection.regions) {
        const ec2 = new EC2Client({ region, credentials, maxAttempts: 2 });
        try {
          let token: string | undefined;
          const seen = new Set<string>();
          for (let page = 0; ; page++) {
            if (page >= 100 || result.resources.length >= 10_000) throw new Error('page-limit');
            const response = await ec2.send(new DescribeInstancesCommand({ MaxResults: 1000, NextToken: token }), { abortSignal: signal });
            for (const reservation of response.Reservations ?? []) {
              if (reservation.OwnerId && reservation.OwnerId !== connection.scopeId) throw new Error('account-mismatch');
              for (const vm of reservation.Instances ?? []) {
                if (!vm.InstanceId || !/^i-[0-9a-f]+$/.test(vm.InstanceId)) throw new Error('invalid-resource');
                result.resources.push({ id: `arn:aws:ec2:${region}:${connection.scopeId}:instance/${vm.InstanceId}`, name: vm.Tags?.find(t => t.Key === 'Name')?.Value ?? vm.InstanceId, location: region, state: vm.State?.Name ?? 'unknown', spot: vm.InstanceLifecycle === 'spot' });
              }
            }
            token = response.NextToken;
            if (!token) break;
            if (seen.has(token)) throw new Error('repeated-page');
            seen.add(token);
          }
        } catch (err) {
          result.complete = false; result.errors.push({ scope: region, code: denied(err) ? 'permission-denied' : 'inventory-unavailable' });
        } finally { ec2.destroy(); }
      }
      return result;
    });
  }
  /** The binding the adapter receives, checked by the adapter's own shape rules before anything is sent. */
  protected adapterBinding(connection: CloudConnectionDoc): AwsAdapterBindingV1 { return forwardable(this.checkedBinding(connection).binding); }
  /**
   * `path`: the route pinned on a power record or schedule command (plan §4). A pinned record reads through its own path
   * whatever the switch says now; without one (no record involved) the `read` switch decides.
   */
  async vm(connection: CloudConnectionDoc, resourceId: string, path?: 'node' | 'csharp'): Promise<CloudVmDetailsV1> {
    const target = awsVmTarget(connection, resourceId);
    // Inventory grants DescribeInstances only; verified power access supplies safety facts.
    // Its temporary session is intersected with read-only generated permissions.
    const control = connection.aws?.control;
    let readConnection = connection, sessionPolicy: string | undefined;
    if (control?.status === 'verified') {
      if (connection.status !== 'connected' || !/^cc[a-f0-9]{24}$/.test(connection._id) ||
          !isAwsRoleArn('control', control.nonce, connection.scopeId, connection._id, control.roleArn) ||
          !/^[a-f0-9]{64}$/.test(control.externalId) ||
          (connection.aws?.ownershipNonce !== undefined && connection.aws.ownershipNonce !== control.nonce) ||
          !(control.verifiedAt instanceof Date) || !Number.isFinite(control.verifiedAt.getTime())) {
        throw new ForbiddenException({ code: 'control-not-verified', message: 'VM safety reads require the exact verified control binding.' });
      }
      readConnection = { ...connection, aws: { ...connection.aws!, roleArn: control.roleArn, externalId: control.externalId } };
      const policy = awsControlPolicy(connection, resourceId);
      sessionPolicy = JSON.stringify({ ...policy, Statement: policy.Statement.map(row => ({ ...row,
        Action: row.Action.filter(action => action.startsWith('ec2:Describe')),
      })).filter(row => row.Action.length > 0) });
    }
    if (path === 'csharp' || (path === undefined && this.adapter.uses('read'))) {
      const request: AwsAdapterVmRequestV1 = { binding: forwardable(this.checkedBinding(readConnection).binding), resourceId, sessionPolicy: sessionPolicy ?? null };
      const answer = adapterVm(await this.adapter.post<AwsAdapterVmV1>('/v1/read/vm', request), target);
      const { instance } = answer;
      const facts: Instance = { InstanceId: instance.instanceId, Tags: instance.name ? [{ Key: 'Name', Value: instance.name }] : [],
        State: instance.state ? { Name: instance.state as NonNullable<Instance['State']>['Name'] } : undefined,
        InstanceType: (instance.instanceType ?? undefined) as Instance['InstanceType'], InstanceLifecycle: (instance.instanceLifecycle ?? undefined) as Instance['InstanceLifecycle'],
        RootDeviceType: (instance.rootDeviceType ?? undefined) as Instance['RootDeviceType'] };
      const details = awsVmDetails(connection, target.region, facts);
      details.awsPowerFacts = answer.powerFacts ?? { spotRequestType: 'unknown', spotRequestState: 'unknown', stopProtection: 'unknown' };
      if (answer.localStorage) details.localStorage = answer.localStorage;
      return details;
    }
    return this.withCredentials(readConnection, false, async (credentials, signal) => {
      const ec2 = new EC2Client({ region: target.region, credentials, maxAttempts: 2 });
      try {
        // EC2 forbids MaxResults with InstanceIds; identity is not inferred from response order.
        const response = await ec2.send(new DescribeInstancesCommand({ InstanceIds: [target.instanceId] }), { abortSignal: signal });
        if (response.NextToken || (response.Reservations !== undefined && !Array.isArray(response.Reservations))) throw new Error('invalid-resource-response');
        const found = [];
        for (const reservation of response.Reservations ?? []) {
          if (!reservation || (reservation.OwnerId && reservation.OwnerId !== connection.scopeId) || (reservation.Instances !== undefined && !Array.isArray(reservation.Instances))) throw new Error('invalid-resource-response');
          for (const instance of reservation.Instances ?? []) {
            if (!instance || instance.InstanceId !== target.instanceId) throw new Error('invalid-resource-response');
            found.push(instance);
          }
        }
        if (found.length === 0) throw new NotFoundException('VM not found in this connection');
        if (found.length !== 1) throw new Error('ambiguous-resource');
        const details = awsVmDetails(connection, target.region, found[0]);
        details.awsPowerFacts = { spotRequestType: 'unknown', spotRequestState: 'unknown', stopProtection: 'unknown' };
        // EBS boot alone cannot establish that stopping preserves all storage.
        // This optional read uses the same verified account, region and deadline.
        if (details.rootStorage === 'persistent' && details.machineType && found[0].InstanceType) {
          try {
            const types = await ec2.send(new DescribeInstanceTypesCommand({ InstanceTypes: [found[0].InstanceType] }), { abortSignal: signal });
            if (!types.NextToken && Array.isArray(types.InstanceTypes) && types.InstanceTypes.length === 1) {
              const type = types.InstanceTypes[0];
              if (type?.InstanceType === details.machineType) {
                if (type.InstanceStorageSupported === true) details.localStorage = 'present';
                else if (type.InstanceStorageSupported === false && type.InstanceStorageInfo === undefined) details.localStorage = 'absent';
              }
            }
          } catch {
            // Optional permission or provider failure leaves evidence unknown;
            // it neither hides verified VM facts nor enables power operations.
          }
        }
        // These are independent optional observations, never a power eligibility decision.
        // In particular a missing permission must not be interpreted as protection=false.
        if (details.provisioning === 'spot' && details.rootStorage === 'persistent') {
          const facts = details.awsPowerFacts;
          await Promise.all([
            (async () => {
              try {
                const attribute = await ec2.send(new DescribeInstanceAttributeCommand({ InstanceId: target.instanceId, Attribute: 'disableApiStop' }), { abortSignal: signal });
                if (attribute?.InstanceId === target.instanceId && typeof attribute.DisableApiStop?.Value === 'boolean') {
                  facts.stopProtection = attribute.DisableApiStop.Value ? 'enabled' : 'disabled';
                }
              } catch { /* No verified optional observation: retain unknown. */ }
            })(),
            (async () => {
              const requestId = found[0].SpotInstanceRequestId;
              if (typeof requestId !== 'string' || !/^sir-[a-z0-9]{1,64}$/.test(requestId)) return;
              try {
                const response = await ec2.send(new DescribeSpotInstanceRequestsCommand({ SpotInstanceRequestIds: [requestId] }), { abortSignal: signal });
                if (response?.NextToken || !Array.isArray(response?.SpotInstanceRequests) || response.SpotInstanceRequests.length !== 1) return;
                const request = response.SpotInstanceRequests[0];
                if (!request || request.SpotInstanceRequestId !== requestId || request.InstanceId !== target.instanceId) return;
                if (request.Type === 'persistent' || request.Type === 'one-time') facts.spotRequestType = request.Type;
                if (request.State && ['open', 'active', 'disabled', 'cancelled', 'closed', 'failed'].includes(request.State)) facts.spotRequestState = request.State;
              } catch { /* Request absence or permission failure cannot prove a persistent active request. */ }
            })(),
          ]);
        }
        return details;
      } catch (error) {
        if (error instanceof NotFoundException || (error as { name?: string })?.name === 'InvalidInstanceID.NotFound') throw new NotFoundException('VM not found in this connection');
        if (denied(error) || (error as { name?: string })?.name === 'UnauthorizedOperation') throw new ForbiddenException({ code: 'permission-denied', message: 'AWS rejected this VM read' });
        throw new ServiceUnavailableException({ code: 'provider-unavailable', message: 'AWS could not return fresh VM details' });
      } finally { ec2.destroy(); }
    }, sessionPolicy);
  }

}
