import { ConflictException, ForbiddenException, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { EC2Client,
  DescribeInstanceAttributeCommand, StartInstancesCommand, StopInstancesCommand, type Instance, type InstanceStateChange } from '@aws-sdk/client-ec2';
import type { CloudConnectionDoc } from '../../org/mt-cloud-connections/cloud-connections.repo';
import { awsVmTarget } from '../cloud-vm-details';
import { AwsLiveSdk } from './aws-live-sdk';
import { awsControlPolicy } from './aws-control-policy';
import { readOwnedAwsInstance } from './aws-owned-instance';
import { awsScheduleIntent, awsScheduledDesired } from './aws-schedule-intent';
import { parseHolidays } from '../../reconcile-shared/now';
import { AwsDispatchNotSent } from './aws-adapter-client';
import { ec2Tags, powerPrepared, verified } from './aws-adapter-control';
import type { AwsAdapterPowerRequestV1 } from '../../../../contracts/src/aws-adapter';
import { isAwsRoleArn } from '../../azure/ownership-names';

/**
 * Where one safety record's AWS calls go (plan §4): `path` is pinned on the record when it is created; `orgId` and
 * `recordId` (the request id) form the dispatch identity with the phase (plan §3.1). Absent = the TypeScript path.
 */
export interface AwsRoute { path: 'node' | 'csharp'; orgId: string; recordId: string }

type Action = 'start' | 'stop';
const outcomeUnknown = () => new ServiceUnavailableException({ code: 'power-outcome-unknown', message: 'AWS power outcome is unknown; observe this request before any new action.' });
const refuse = (code: string): never => { throw new ConflictException({ code, message: 'Fresh AWS evidence does not permit this power action.' }); };
/** A definite provider rejection is distinct from an uncertain transport outcome after dispatch. */
export class AwsPowerWriteRejected extends Error {
  constructor() { super('AWS rejected the power request'); }
}
@Injectable()
export class AwsControlSdk extends AwsLiveSdk {
  enabled(): boolean { return process.env.AWS_CONTROL_ENABLED === 'true'; }
  private controlConnection(connection: CloudConnectionDoc, verifying: boolean): CloudConnectionDoc {
    const control = connection.aws?.control;
    if (connection.provider !== 'aws' || connection.status !== 'connected' || !control ||
        control.status !== (verifying ? 'prepared' : 'verified') || (connection.aws?.ownershipNonce !== undefined && connection.aws.ownershipNonce !== control.nonce) ||
        !/^[0-9]{12}$/.test(connection.scopeId) || !/^cc[a-f0-9]{24}$/.test(connection._id) ||
        !isAwsRoleArn('control', control.nonce, connection.scopeId, connection._id, control.roleArn) ||
        !/^[a-f0-9]{64}$/.test(control.externalId) || (!verifying && !control.verifiedAt)) {
      throw new ForbiddenException({ code: 'control-not-verified', message: 'An active verified AWS control binding is required.' });
    }
    return { ...connection, aws: { ...connection.aws!, roleArn: control.roleArn, externalId: control.externalId } };
  }
  private async withPower<T>(connection: CloudConnectionDoc, resourceId: string, action: Action, verifying: boolean,
    fn: (client: EC2Client, signal: AbortSignal, instanceId: string, alreadyDesired: boolean, instance: Instance) => Promise<T>): Promise<T> {
    const target = awsVmTarget(connection, resourceId), controlled = this.controlConnection(connection, verifying);
    return this.withCredentials(controlled, verifying, async (credentials, signal) => {
      // No automatic mutation retries: the durable caller owns dispatch/recovery.
      const client = new EC2Client({ region: target.region, credentials, maxAttempts: 1 });
      try {
        const { instance, request } = await readOwnedAwsInstance(client, connection, target.instanceId, connection.aws!.control!.nonce, signal);
        const state = instance.State?.Name, desired = action === 'start' ? 'running' : 'stopped';
        const alreadyDesired = state === desired;
        if (!alreadyDesired) {
          if (action === 'start' && (state !== 'stopped' || request.State !== 'disabled' || request.Status?.Code !== 'instance-stopped-by-user')) refuse('manual-stop-required');
          if (action === 'stop' && (state !== 'running' || request.State !== 'active' || request.Status?.Code !== 'fulfilled')) refuse('running-request-required');
        }
        if (action === 'stop' && !alreadyDesired) {
          const protection = await client.send(new DescribeInstanceAttributeCommand({ InstanceId: target.instanceId, Attribute: 'disableApiStop' }), { abortSignal: signal });
          if (protection.InstanceId !== target.instanceId || protection.DisableApiStop?.Value !== false) refuse('stop-protection-unverified');
        }
        return await fn(client, signal, target.instanceId, alreadyDesired, instance);
      } finally { client.destroy(); }
    }, JSON.stringify(awsControlPolicy(connection, resourceId)));
  }
  /** The path a new power record is pinned to (plan §4): the C# adapter only when `control` and `read` are both switched on. */
  path(): 'node' | 'csharp' { return this.adapter.controlPath(); }
  async verifyControl(connection: CloudConnectionDoc, resourceId: string): Promise<void> {
    if (this.path() === 'csharp') {
      awsVmTarget(connection, resourceId);
      const controlled = this.controlConnection(connection, true);
      verified(await this.adapter.post<unknown>('/v1/control/power/verify', { binding: this.adapterBinding(controlled), nonce: connection.aws!.control!.nonce, resourceId }), 'control verification');
      return;
    }
    // DryRun verifies permission on this owned VM; it is not evidence of a real power transition.
    await this.withPower(connection, resourceId, 'stop', true, async (client, signal, instanceId) => {
      for (const command of [new StartInstancesCommand({ InstanceIds: [instanceId], DryRun: true }), new StopInstancesCommand({ InstanceIds: [instanceId], DryRun: true })]) {
        let verified = false;
        try { await client.send(command, { abortSignal: signal }); }
        catch (e) { verified = (e as { name?: string })?.name === 'DryRunOperation'; }
        if (!verified) throw new ForbiddenException({ code: 'control-permission-unverified', message: 'AWS control dry-run permission was not verified.' });
      }
    });
  }
  async executePower(connection: CloudConnectionDoc, resourceId: string, action: Action, beforeSend: () => Promise<void>,
    intentGuard?: { revision: string; fallbackTz: string }, route?: AwsRoute): Promise<{ status: 'observed' | 'accepted'; state: string }> {
    if (!this.enabled()) throw new ServiceUnavailableException({ code: 'control-disabled', message: 'AWS power control is disabled in this deployment.' });
    if (route?.path === 'csharp') return this.adapterPower(connection, resourceId, action, beforeSend, intentGuard, route);
    return this.withPower(connection, resourceId, action, false, async (client, signal, instanceId, alreadyDesired, instance) => {
      if (intentGuard) {
        const intent = awsScheduleIntent(instance.Tags!, intentGuard.fallbackTz);
        if (intent.status !== 'ready' || intent.revision !== intentGuard.revision
            || awsScheduledDesired(intent, Date.now(), parseHolidays())?.desired !== (action === 'start' ? 'running' : 'stopped')) refuse('schedule-intent-changed');
      }
      if (alreadyDesired) return { status: 'observed', state: action === 'start' ? 'running' : 'stopped' };
      await beforeSend(); // Durable dispatch fence + current connection/actor checks MUST precede send.
      try {
        const input = { InstanceIds: [instanceId] };
        const result: { StartingInstances?: InstanceStateChange[]; StoppingInstances?: InstanceStateChange[] } = action === 'start' ? await client.send(new StartInstancesCommand(input), { abortSignal: signal }) : await client.send(new StopInstancesCommand(input), { abortSignal: signal });
        const rows = 'StartingInstances' in result ? result.StartingInstances : result.StoppingInstances;
        if (!Array.isArray(rows) || rows.length !== 1 || rows[0]?.InstanceId !== instanceId ||
            ![action === 'start' ? 'pending' : 'stopping', action === 'start' ? 'running' : 'stopped'].includes(rows[0].CurrentState?.Name ?? '')) {
          throw new Error('Uncertain AWS mutation receipt');
        }
        return { status: 'accepted', state: rows[0].CurrentState!.Name! };
      } catch (error) {
        const e = error as { name?: string; $metadata?: { httpStatusCode?: number } };
        if (e.$metadata?.httpStatusCode && e.$metadata.httpStatusCode >= 400 && e.$metadata.httpStatusCode < 500 &&
            ['UnauthorizedOperation', 'AccessDenied', 'AccessDeniedException', 'IncorrectInstanceState', 'InvalidInstanceID.NotFound', 'UnsupportedOperation'].includes(e.name ?? '')) throw new AwsPowerWriteRejected();
        throw new ServiceUnavailableException({ code: 'power-outcome-unknown', message: 'AWS power outcome is unknown; observe this request before any new action.' });
      }
    });
  }
  /**
   * Plan §3 on the C# adapter: prepare (fresh read and every check, no write) → the intent guard here, as today → the
   * caller's fence → one dispatch that re-runs every check and compares the prepared facts. Nothing runs between the fence
   * and the dispatch request. Only an explicit `not-sent` answer means nothing was sent.
   */
  private async adapterPower(connection: CloudConnectionDoc, resourceId: string, action: Action, beforeSend: () => Promise<void>,
    intentGuard: { revision: string; fallbackTz: string } | undefined, route: AwsRoute): Promise<{ status: 'observed' | 'accepted'; state: string }> {
    awsVmTarget(connection, resourceId);
    const controlled = this.controlConnection(connection, false);
    const request: AwsAdapterPowerRequestV1 = { binding: this.adapterBinding(controlled), nonce: connection.aws!.control!.nonce, resourceId, action,
      intentGuard: !!intentGuard, dispatch: { orgId: route.orgId, recordId: route.recordId, phase: 'power' }, generation: String(connection.generation) };
    const prepared = powerPrepared(await this.adapter.post('/v1/control/power/prepare', request), !!intentGuard, action);
    if (intentGuard) {
      const intent = awsScheduleIntent(ec2Tags(prepared.intentTags!), intentGuard.fallbackTz);
      if (intent.status !== 'ready' || intent.revision !== intentGuard.revision
          || awsScheduledDesired(intent, Date.now(), parseHolidays())?.desired !== (action === 'start' ? 'running' : 'stopped')) refuse('schedule-intent-changed');
    }
    if (prepared.alreadyDesired) return { status: 'observed', state: action === 'start' ? 'running' : 'stopped' };
    await beforeSend(); // Durable dispatch fence + current connection/actor checks; the dispatch request is the very next action.
    const answer = await this.adapter.dispatch('/v1/control/power/dispatch', { ...request, token: prepared.token });
    const states = action === 'start' ? ['pending', 'running'] : ['stopping', 'stopped'], desired = action === 'start' ? 'running' : 'stopped';
    if (answer.outcome === 'accepted' && answer.state && states.includes(answer.state)) return { status: 'accepted', state: answer.state };
    if (answer.outcome === 'observed' && answer.state === desired) return { status: 'observed', state: desired }; // any other "observed" is unknown
    if (answer.outcome === 'rejected') throw new AwsPowerWriteRejected();
    if (answer.outcome === 'not-sent') throw new AwsDispatchNotSent(answer.reason ?? 'not-sent');
    throw outcomeUnknown();
  }
}
