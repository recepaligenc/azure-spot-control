import { BadRequestException, ConflictException, ForbiddenException, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { EC2Client, CreateTagsCommand } from '@aws-sdk/client-ec2';
import type { CloudConnectionDoc } from '../../org/mt-cloud-connections/cloud-connections.repo';
import { knownAwsOwnershipNonce } from '../../org/mt-cloud-connections/cloud-ownership-scope';
import { validateScheduleInput, type NormalizedScheduleInput } from '../../org/mt-vms/schedule-validate';
import { awsVmTarget } from '../cloud-vm-details';
import { AwsLiveSdk } from './aws-live-sdk';
import { readOwnedAwsInstance } from './aws-owned-instance';
import { AWS_OVERRIDE_KEYS, AWS_SCHEDULE_KEYS, awsScheduleIntent } from './aws-schedule-intent';
import { awsSchedulePolicy } from './aws-schedule-policy';
import { AwsDispatchNotSent } from './aws-adapter-client';
import { ec2Tags, intentObserved, intentPrepared, verified } from './aws-adapter-control';
import type { AwsRoute } from './aws-control-sdk';
import type { AwsAdapterIntentRequestV1, AwsAdapterTargetRequestV1 } from '../../../../contracts/src/aws-adapter';
import { isAwsRoleArn } from '../../azure/ownership-names';

export type AwsIntentPatch = { kind: 'schedule'; schedule: NormalizedScheduleInput; tz: string }
  | { kind: 'override'; override: 'none' | 'run' | 'stop'; requestId: string };
export class AwsIntentWriteRejected extends Error { constructor() { super('AWS rejected the intent write'); } }
export function awsIntentPatch(input: AwsIntentPatch): Record<string, string> {
  if (input?.kind === 'schedule') {
    if (!input.schedule || typeof input.schedule.enabled !== 'boolean' || validateScheduleInput(input.schedule, input.tz)) throw new BadRequestException('Invalid AWS schedule');
    return { scheduleEnabled: String(input.schedule.enabled), openUk: input.schedule.enabled ? input.schedule.openUk! : '',
      closeUk: input.schedule.enabled ? input.schedule.closeUk! : '', days: input.schedule.enabled ? [...input.schedule.days].sort((a, b) => a - b).join(',') : '', scheduleTz: input.tz };
  }
  if (input?.kind !== 'override' || !['none', 'run', 'stop'].includes(input.override) || !/^[a-f0-9]{32}$/.test(input.requestId)) throw new BadRequestException('Invalid AWS manual override');
  return { manualOverride: input.override, manualOverrideUntil: '', manualOverrideMeta: JSON.stringify({ actionId: input.requestId, source: 'manual' }) };
}

/** Separate, freshly verified tag-only role; existing verified power grants never acquire intent-write rights. */
@Injectable()
export class AwsScheduleSdk extends AwsLiveSdk {
  enabled(): boolean { return process.env.AWS_SCHEDULE_ENABLED === 'true'; }
  private binding(connection: CloudConnectionDoc, verifying: boolean): CloudConnectionDoc {
    const binding = connection.aws?.schedule;
    if (!this.enabled()) throw new ServiceUnavailableException({ code: 'schedule-disabled', message: 'AWS scheduling is disabled in this deployment.' });
    if (!binding || connection.provider !== 'aws' || !/^cc[a-f0-9]{24}$/.test(connection._id) || connection.status !== 'connected' || binding.status !== (verifying ? 'prepared' : 'verified')
        || connection.aws?.control?.status !== 'verified' || knownAwsOwnershipNonce(connection) !== binding.nonce
        || !isAwsRoleArn('schedule', binding.nonce, connection.scopeId, connection._id, binding.roleArn)
        || !/^[a-f0-9]{64}$/.test(binding.externalId) || (!verifying && (!(binding.verifiedAt instanceof Date) || !Number.isFinite(binding.verifiedAt.getTime())))) throw new ForbiddenException('A current verified AWS schedule binding is required');
    return { ...connection, aws: { ...connection.aws!, roleArn: binding.roleArn, externalId: binding.externalId } };
  }
  private async target<T>(connection: CloudConnectionDoc, resourceId: string, verifying: boolean,
    fn: (client: EC2Client, signal: AbortSignal, instance: Awaited<ReturnType<typeof readOwnedAwsInstance>>['instance'], instanceId: string) => Promise<T>): Promise<T> {
    const target = awsVmTarget(connection, resourceId), bound = this.binding(connection, verifying);
    return this.withCredentials(bound, verifying, async (credentials, signal) => {
      const client = new EC2Client({ region: target.region, credentials, maxAttempts: 1 });
      try { const { instance } = await readOwnedAwsInstance(client, connection, target.instanceId, connection.aws!.schedule!.nonce, signal); return await fn(client, signal, instance, target.instanceId); }
      finally { client.destroy(); }
    }, JSON.stringify(awsSchedulePolicy(connection, resourceId)));
  }
  /** The path a new schedule command is pinned to; the same `control` switch as power (plan §4). */
  path(): 'node' | 'csharp' { return this.adapter.controlPath(); }
  private target0(connection: CloudConnectionDoc, resourceId: string, verifying: boolean): AwsAdapterTargetRequestV1 {
    awsVmTarget(connection, resourceId);
    const bound = this.binding(connection, verifying);
    return { binding: this.adapterBinding(bound), nonce: connection.aws!.schedule!.nonce, resourceId };
  }
  async verifySchedule(connection: CloudConnectionDoc, resourceId: string): Promise<void> {
    if (this.path() === 'csharp') { verified(await this.adapter.post<unknown>('/v1/control/schedule/verify', this.target0(connection, resourceId, true)), 'schedule verification'); return; }
    await this.target(connection, resourceId, true, async (client, signal, _instance, instanceId) => {
      const tags = [...AWS_SCHEDULE_KEYS, ...AWS_OVERRIDE_KEYS].map(Key => ({ Key, Value: '' }));
      let verified = false;
      try { await client.send(new CreateTagsCommand({ Resources: [instanceId], Tags: tags, DryRun: true }), { abortSignal: signal }); }
      catch (e) { verified = (e as { name?: string })?.name === 'DryRunOperation'; }
      if (!verified) throw new ForbiddenException('AWS intent-tag permission was not verified');
    });
  }
  /** `path`: the route pinned on the record being recovered; without a record the switch decides. */
  async observe(connection: CloudConnectionDoc, resourceId: string, fallbackTz: string, path?: 'node' | 'csharp') {
    if (path === 'csharp' || (path === undefined && this.path() === 'csharp')) {
      const read = intentObserved(await this.adapter.post('/v1/control/schedule/observe', this.target0(connection, resourceId, false)));
      return { intent: awsScheduleIntent(ec2Tags(read.intentTags), fallbackTz), state: read.state, observedAt: read.observedAt };
    }
    return this.target(connection, resourceId, false, async (_client, _signal, instance) => ({ intent: awsScheduleIntent(instance.Tags!, fallbackTz), state: instance.State?.Name ?? 'unknown', observedAt: new Date().toISOString() }));
  }
  async executeIntent(connection: CloudConnectionDoc, resourceId: string, expectedRevision: string, input: AwsIntentPatch,
    fallbackTz: string, beforeSend: () => Promise<void>, route?: AwsRoute): Promise<{ status: 'accepted' | 'observed'; tags: Record<string, string> }> {
    const patch = awsIntentPatch(input);
    if (!/^[a-f0-9]{64}$/.test(expectedRevision)) throw new BadRequestException('Invalid AWS intent revision');
    if (route?.path === 'csharp') return this.adapterIntent(connection, resourceId, expectedRevision, patch, fallbackTz, beforeSend, route);
    return this.target(connection, resourceId, false, async (client, signal, instance, instanceId) => {
      const current = awsScheduleIntent(instance.Tags!, fallbackTz);
      if (current.status !== 'ready' || current.revision !== expectedRevision) throw new ConflictException('AWS intent changed or is unreadable; reload before acting');
      const customKeys = new Set(instance.Tags!.filter(t => !t.Key!.toLowerCase().startsWith('aws:')).map(t => t.Key!));
      for (const key of Object.keys(patch)) customKeys.add(key);
      if (customKeys.size > 50) throw new ConflictException('AWS intent would exceed the instance tag limit');
      await beforeSend(); // Re-prove actor, binding, approval and durable cross-command lock immediately before any write.
      if (Object.entries(patch).every(([key, value]) => current.tags[key] === value)) return { status: 'observed', tags: patch };
      try {
        await client.send(new CreateTagsCommand({ Resources: [instanceId], Tags: Object.entries(patch).map(([Key, Value]) => ({ Key, Value })) }), { abortSignal: signal });
        return { status: 'accepted', tags: patch }; // Accepted is not a later authoritative read-back.
      } catch (error) {
        const e = error as { name?: string; $metadata?: { httpStatusCode?: number } };
        if (e.$metadata?.httpStatusCode && e.$metadata.httpStatusCode >= 400 && e.$metadata.httpStatusCode < 500
            && ['UnauthorizedOperation', 'AccessDenied', 'AccessDeniedException', 'InvalidInstanceID.NotFound', 'TagLimitExceeded', 'InvalidParameterValue'].includes(e.name ?? '')) throw new AwsIntentWriteRejected();
        throw new ServiceUnavailableException({ code: 'intent-outcome-unknown', message: 'AWS intent outcome is unknown; retain this request and do not automatically retry.' });
      }
    });
  }
  /**
   * Plan §3 on the C# adapter: prepare (ownership and tag-limit checks, the exact intent tags) → today's revision check here
   * → the caller's fence → one dispatch that refuses if any intent tag changed. Intent writes get no power checks, as today.
   */
  private async adapterIntent(connection: CloudConnectionDoc, resourceId: string, expectedRevision: string, patch: Record<string, string>,
    fallbackTz: string, beforeSend: () => Promise<void>, route: AwsRoute): Promise<{ status: 'accepted' | 'observed'; tags: Record<string, string> }> {
    const request: AwsAdapterIntentRequestV1 = { ...this.target0(connection, resourceId, false), patch,
      dispatch: { orgId: route.orgId, recordId: route.recordId, phase: 'intent' }, generation: String(connection.generation) };
    const prepared = intentPrepared(await this.adapter.post('/v1/control/schedule/prepare', request));
    const current = awsScheduleIntent(ec2Tags(prepared.intentTags), fallbackTz);
    if (current.status !== 'ready' || current.revision !== expectedRevision) throw new ConflictException('AWS intent changed or is unreadable; reload before acting');
    await beforeSend(); // Re-prove actor, binding, approval and durable cross-command lock; the dispatch request is the very next action.
    const answer = await this.adapter.dispatch('/v1/control/schedule/dispatch', { ...request, token: prepared.token });
    if (answer.outcome === 'accepted' || answer.outcome === 'observed') return { status: answer.outcome, tags: patch };
    if (answer.outcome === 'rejected') throw new AwsIntentWriteRejected();
    if (answer.outcome === 'not-sent') throw new AwsDispatchNotSent(answer.reason ?? 'not-sent');
    throw new ServiceUnavailableException({ code: 'intent-outcome-unknown', message: 'AWS intent outcome is unknown; retain this request and do not automatically retry.' });
  }
}
