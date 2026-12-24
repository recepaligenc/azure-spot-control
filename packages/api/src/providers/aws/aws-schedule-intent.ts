import { DateTime } from 'luxon';
import { createHash } from 'node:crypto';
import { TAG } from '../../azure/vm-tags';
import { effectiveDesired } from '../../reconcile-shared/desired-state';
import { isValidTz } from '../../reconcile-shared/schedule-tz';
import { validateScheduleInput, type NormalizedScheduleInput } from '../../org/mt-vms/schedule-validate';

export const AWS_SCHEDULE_KEYS = [TAG.scheduleEnabled, TAG.openUk, TAG.closeUk, TAG.days, TAG.scheduleTz] as const;
export const AWS_OVERRIDE_KEYS = [TAG.manualOverride, TAG.manualOverrideUntil, TAG.manualOverrideMeta] as const;
const keys = [...AWS_SCHEDULE_KEYS, ...AWS_OVERRIDE_KEYS];
export type AwsScheduleIntent =
  | { status: 'invalid'; code: string }
  | { status: 'ready'; tags: Record<string, string>; revision: string; schedule: NormalizedScheduleInput; tz: string };

/** Strict EC2 boundary; unlike Azure tags, EC2 allows differently cased aliases of one intent key. */
export function awsScheduleIntent(input: readonly { Key?: string; Value?: string }[], fallbackTz: string): AwsScheduleIntent {
  const tags: Record<string, string> = {};
  for (const key of keys) {
    const found = input.filter(t => typeof t?.Key === 'string' && t.Key.toLowerCase() === key.toLowerCase());
    if (found.length > 1 || found.some(t => t.Key !== key || typeof t.Value !== 'string')) return { status: 'invalid', code: 'ambiguous-intent-tags' };
    if (found.length) tags[key] = found[0].Value!;
  }
  const flag = tags[TAG.scheduleEnabled];
  if (flag !== undefined && !['true', 'false'].includes(flag)) return { status: 'invalid', code: 'invalid-schedule-flag' };
  const tz = tags[TAG.scheduleTz] ?? fallbackTz;
  if (!isValidTz(tz)) return { status: 'invalid', code: 'invalid-schedule-timezone' };
  const rawDays = tags[TAG.days] ?? '';
  const schedule: NormalizedScheduleInput = { enabled: flag === 'true', openUk: tags[TAG.openUk] || null,
    closeUk: tags[TAG.closeUk] || null, days: rawDays ? rawDays.split(',').map(Number) : [] };
  if (schedule.enabled && (!/^[1-7](,[1-7])*$/.test(rawDays) || validateScheduleInput(schedule, tz))) return { status: 'invalid', code: 'invalid-schedule-window' };
  const override = tags[TAG.manualOverride];
  if (override !== undefined && !['none', 'run', 'stop'].includes(override)) return { status: 'invalid', code: 'invalid-manual-override' };
  const until = tags[TAG.manualOverrideUntil];
  // Never silently discard an unreadable stop override and start a machine on its schedule.
  if (until && (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(until)
      || !DateTime.fromISO(until, { setZone: true }).isValid)) return { status: 'invalid', code: 'invalid-override-deadline' };
  const revision = createHash('sha256').update(JSON.stringify(keys.map(k => [k, tags[k] ?? null]))).digest('hex');
  return { status: 'ready', tags, revision, schedule, tz };
}

/** Read-only convergence opinion. No opt-in intent means no adoption/default-stop of an existing EC2 box. */
export function awsScheduledDesired(intent: AwsScheduleIntent, nowMs: number, holidays: ReadonlySet<string>) {
  if (intent.status !== 'ready' || !Number.isFinite(nowMs)) return null;
  const now = DateTime.fromMillis(nowMs, { zone: intent.tz });
  if (!now.isValid) return null;
  const result = effectiveDesired(intent.tags, { epochMs: nowMs, weekdayIso: now.weekday,
    minutes: now.hour * 60 + now.minute, dateIso: now.toISODate()!, holidays });
  return result.source === 'default' ? null : result;
}

/** Predict only the exact owned-key merge; a later provider read must establish it actually happened. */
export function awsIntentAfter(intent: Extract<AwsScheduleIntent, { status: 'ready' }>, patch: Record<string, string>) {
  const result = awsScheduleIntent(Object.entries({ ...intent.tags, ...patch }).map(([Key, Value]) => ({ Key, Value })), intent.tz);
  if (result.status !== 'ready') throw new Error('Invalid normalized AWS intent patch'); return result;
}
