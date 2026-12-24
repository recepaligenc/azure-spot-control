import { ServiceUnavailableException } from '@nestjs/common';
import type { AwsAdapterCostPreparedV1, AwsAdapterIntentObservedV1, AwsAdapterIntentPreparedV1, AwsAdapterPowerPreparedV1, AwsAdapterTagV1 } from '../../../../contracts/src/aws-adapter';

// Trust-boundary checks for the slice-2 control answers (design/AWS-CSHARP-ADAPTER-PLAN.md §3). Anything malformed is
// "adapter unavailable" — never a result — and every caller reaches these checks before the durable fence, so a bad
// prepare or observe answer leaves the record as a preflight refusal with nothing sent.

const unavailable = (what: string) => new ServiceUnavailableException({ code: 'aws-adapter-unavailable', message: `AWS adapter returned an unreadable ${what}` });
const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const TOKEN = /^[A-Za-z0-9_-]{1,128}\.[A-Za-z0-9_-]{1,128}\.[A-Za-z0-9_-]{1,128}$/;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const STATES: readonly string[] = ['pending', 'running', 'shutting-down', 'terminated', 'stopping', 'stopped', 'unknown'];
const INTENT_KEYS: readonly string[] = ['scheduleEnabled', 'openUk', 'closeUk', 'days', 'scheduleTz', 'manualOverride', 'manualOverrideUntil', 'manualOverrideMeta'];

const instant = (v: unknown): v is string => typeof v === 'string' && INSTANT.test(v) && Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v;

/** Only tags whose key equals an intent key ignoring case may come back; at most two aliases per key could matter, AWS allows 50 tags. */
function tags(v: unknown, what: string): AwsAdapterTagV1[] {
  if (!Array.isArray(v) || v.length > 50) throw unavailable(what);
  return v.map(t => {
    if (!isRecord(t) || typeof t.key !== 'string' || typeof t.value !== 'string' || t.value.length > 256
        || !INTENT_KEYS.some(k => k.toLowerCase() === (t.key as string).toLowerCase())) throw unavailable(what);
    return { key: t.key, value: t.value };
  });
}

/** The EC2 shape today's awsScheduleIntent reads. */
export const ec2Tags = (list: AwsAdapterTagV1[]): { Key: string; Value: string }[] => list.map(t => ({ Key: t.key, Value: t.value }));

/** `alreadyDesired` must agree with `state` for the action (pre-review P-10): a contradicting answer is unreadable, never a skip. */
export function powerPrepared(v: unknown, guard: boolean, action: 'start' | 'stop'): AwsAdapterPowerPreparedV1 {
  const what = 'power prepare answer';
  if (!isRecord(v) || typeof v.token !== 'string' || !TOKEN.test(v.token) || !instant(v.preparedAt) || typeof v.alreadyDesired !== 'boolean'
      || typeof v.state !== 'string' || !STATES.includes(v.state)) throw unavailable(what);
  if (v.alreadyDesired !== (v.state === (action === 'start' ? 'running' : 'stopped'))) throw unavailable(what);
  if (guard ? v.intentTags === null : v.intentTags !== null) throw unavailable(what);
  return { token: v.token, preparedAt: v.preparedAt, alreadyDesired: v.alreadyDesired, state: v.state, intentTags: guard ? tags(v.intentTags, what) : null };
}

/** A verify answer promotes a grant only when it says exactly `verified: true` (review R4); anything else is unreadable. */
export function verified(v: unknown, what: string): void {
  if (!isRecord(v) || v.verified !== true) throw unavailable(what);
}

export function intentPrepared(v: unknown): AwsAdapterIntentPreparedV1 {
  const what = 'intent prepare answer';
  if (!isRecord(v) || typeof v.token !== 'string' || !TOKEN.test(v.token) || !instant(v.preparedAt)) throw unavailable(what);
  return { token: v.token, preparedAt: v.preparedAt, intentTags: tags(v.intentTags, what) };
}

export function intentObserved(v: unknown): AwsAdapterIntentObservedV1 {
  const what = 'intent observation';
  if (!isRecord(v) || typeof v.state !== 'string' || !STATES.includes(v.state) || !instant(v.observedAt)) throw unavailable(what);
  return { intentTags: tags(v.intentTags, what), state: v.state, observedAt: v.observedAt };
}

/** Slice 3: a cost prepare answer is a token and its instant, nothing else that could carry a result. */
export function costPrepared(v: unknown): AwsAdapterCostPreparedV1 {
  if (!isRecord(v) || typeof v.token !== 'string' || !TOKEN.test(v.token) || !instant(v.preparedAt)) throw unavailable('cost prepare answer');
  return { token: v.token, preparedAt: v.preparedAt };
}
