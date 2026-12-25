import { ConflictException } from '@nestjs/common';
import type {
  BoxPriorityV1, BoxTemplateSettingsV1, CreateBoxTemplateDataDiskChoiceV1, ScheduleInput, TemplateDataDiskV1, TemplateSettingV1, TemplateSshKeyV1,
} from '@idlezero/contracts';
import { DATA_DISK_GB } from '../../../../contracts/src/m12-create-box';
import { TAG } from '../../azure/vm-tags';

/**
 * The settings a template remembers, built from what the SERVER read (design §3.2 "The SERVER builds the template").
 * Pure: no I/O, so every Known/Unknown decision is a table row in the spec. A setting the app could not read is
 * `unknown` with the reason in plain words — never invented as a default (DOMAIN §3 money/identity honesty).
 */

/** The only data-disk tier the create form offers (the provisioner attaches Premium SSD; m12-create-box.ts note). */
export const TEMPLATE_DATA_DISK_SKUS: readonly string[] = ['Premium_LRS'];

/** A mirrored row older than this has not been seen by the worker recently enough to speak for the live tags. */
export const MIRROR_FRESH_MS = 30 * 60_000;

export const known = <T>(value: T): TemplateSettingV1<T> => ({ kind: 'known', value });
export const unknown = <T>(reason: string): TemplateSettingV1<T> => ({ kind: 'unknown', reason });

/** The box row fields the builder reads (a subset of `VmDoc`). */
export interface BoxRowForTemplate {
  accountId: string;
  region: string;
  size: string;
  priority: string;
  maxPrice: number | null;
  project: string | null;
  tagsJson: Record<string, unknown> | null;
  lastSeenAt: Date;
  osDiskGiB?: number | null;
  hasStaticIp?: boolean | null;
  dataDiskGiB?: number | null;
  dataDiskSku?: string | null;
}

/** One data disk of a REAL box, as read from Azure by the same reads the delete executor uses. */
export interface ReadDataDisk {
  id: string;
  instanceId: string | null;
  sizeGb: number | null;
  sku: string | null;
  createdByApp: boolean;
}

export type StorageRead =
  | { kind: 'mock' }
  | { kind: 'real'; vmId: string | null; osDiskGb: number | null; publicIp: boolean | null; dataDisks: ReadDataDisk[] };

export interface BuildSettingsInput {
  row: BoxRowForTemplate;
  storage: StorageRead;
  dataDiskChoice: CreateBoxTemplateDataDiskChoiceV1;
  sshKey: TemplateSshKeyV1;
  now: Date;
}

function priorityOf(p: string): TemplateSettingV1<BoxPriorityV1> {
  return p === 'spot' || p === 'on-demand' ? known(p) : unknown(`the box's purchase model "${p}" is not one this app creates`);
}

function maxPriceOf(row: BoxRowForTemplate): TemplateSettingV1<number | null> {
  if (row.priority === 'on-demand') return known(null);
  return typeof row.maxPrice === 'number' && Number.isFinite(row.maxPrice) ? known(row.maxPrice) : unknown('the box\'s maximum spot price was not read');
}

const SCHEDULE_KEYS = [TAG.scheduleEnabled, TAG.openUk, TAG.closeUk, TAG.days, TAG.scheduleTz] as const;
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

/** Schedule from the mirrored tags: absent/stale mirror → unknown; mirror without any schedule key → null. */
export function scheduleOf(row: BoxRowForTemplate, now: Date): TemplateSettingV1<ScheduleInput | null> {
  const tags = row.tagsJson;
  if (!tags || typeof tags !== 'object') return unknown('the box\'s tags were not read yet, so its schedule is not known');
  const age = now.getTime() - new Date(row.lastSeenAt).getTime();
  if (!Number.isFinite(age) || age > MIRROR_FRESH_MS) return unknown('the box\'s tags were last read too long ago to speak for its schedule');
  const str = (k: string): string | undefined => (typeof tags[k] === 'string' ? (tags[k] as string) : undefined);
  if (!SCHEDULE_KEYS.some((k) => str(k) !== undefined && str(k) !== '')) return known(null);
  const open = str(TAG.openUk);
  const close = str(TAG.closeUk);
  const days = (str(TAG.days) ?? '').split(',').map((d) => Number(d.trim())).filter((d) => Number.isInteger(d) && d >= 1 && d <= 7);
  const tz = str(TAG.scheduleTz);
  const windowOk = !!open && !!close && HHMM.test(open) && HHMM.test(close) && open < close && days.length > 0;
  const schedule: ScheduleInput = {
    enabled: str(TAG.scheduleEnabled) === 'true' && windowOk,
    ...(open && HHMM.test(open) ? { openUk: open } : {}),
    ...(close && HHMM.test(close) ? { closeUk: close } : {}),
    ...(days.length > 0 ? { days: [...new Set(days)].sort((a, b) => a - b) } : {}),
    ...(tz ? { tz } : {}),
  };
  return known(schedule);
}

const refuse = (message: string): never => { throw new ConflictException(message); };

/** The disk sizes/tiers the create form can reproduce — anything else is refused at save, never squeezed. */
function offeredDisk(d: { sizeGb: number | null; sku: string | null }): { sizeGb: number; sku: string } {
  if (d.sizeGb === null || !Number.isInteger(d.sizeGb)) return refuse('the data disk\'s size could not be read, so a template cannot remember it');
  if (d.sizeGb < DATA_DISK_GB.min || d.sizeGb > DATA_DISK_GB.max) {
    return refuse(`the data disk is ${d.sizeGb} GiB, which the create form does not offer (${DATA_DISK_GB.min}–${DATA_DISK_GB.max} GiB)`);
  }
  if (!d.sku || !TEMPLATE_DATA_DISK_SKUS.includes(d.sku)) {
    return refuse(`the data disk's tier ${d.sku ?? '(not read)'} is not one the create form offers — a template cannot remember it`);
  }
  return { sizeGb: d.sizeGb, sku: d.sku };
}

/** The data disk setting. Refusals (409): more than one data disk · an unreadable/unoffered size or tier · a choice that contradicts the box. */
export function dataDiskOf(input: Pick<BuildSettingsInput, 'row' | 'storage' | 'dataDiskChoice'>): TemplateSettingV1<TemplateDataDiskV1> {
  const { row, storage, dataDiskChoice } = input;
  if (storage.kind === 'mock') {
    if (row.dataDiskGiB === undefined || row.dataDiskGiB === null) return unknown('the box\'s data disk was not read yet');
    if (row.dataDiskGiB === 0) return known({ kind: 'none' });
    return known({ kind: 'new', ...offeredDisk({ sizeGb: row.dataDiskGiB, sku: row.dataDiskSku ?? 'Premium_LRS' }) });
  }
  const disks = storage.dataDisks;
  if (disks.length > 1) return refuse('this box has more than one data disk; a template remembers one — it was not saved');
  if (disks.length === 0) return known({ kind: 'none' });
  const d = disks[0];
  if (dataDiskChoice === 'none' && d.createdByApp) {
    return refuse('this box has a data disk the app created — choose to keep it or delete it before saving the template');
  }
  const { sizeGb, sku } = offeredDisk(d);
  if (dataDiskChoice === 'keep' && d.createdByApp) {
    if (!d.instanceId) return refuse('Azure did not report the data disk\'s identity, so the template cannot point at it — try again');
    return known({ kind: 'kept', diskId: d.id.toLowerCase(), instanceId: d.instanceId, sizeGb, sku });
  }
  // deleted by choice, or not a disk the app created (the app never keeps/re-attaches what it did not make): a new empty disk
  return known({ kind: 'new', sizeGb, sku });
}

/** The whole settings object. */
export function buildTemplateSettings(input: BuildSettingsInput): BoxTemplateSettingsV1 {
  const { row, storage, now } = input;
  const real = storage.kind === 'real';
  return {
    accountId: known(row.accountId),
    region: known(row.region),
    size: known(row.size),
    priority: priorityOf(row.priority),
    maxPrice: maxPriceOf(row),
    project: known(row.project ?? null),
    osDiskGb: real
      ? (storage.osDiskGb !== null && storage.osDiskGb > 0 ? known(storage.osDiskGb) : unknown('Azure did not report the system disk size'))
      : (typeof row.osDiskGiB === 'number' && row.osDiskGiB > 0 ? known(row.osDiskGiB) : unknown('the box\'s system disk size was not read yet')),
    publicIp: real
      ? (storage.publicIp === null ? unknown('Azure did not report whether the box has a public IP') : known(storage.publicIp))
      : (typeof row.hasStaticIp === 'boolean' ? known(row.hasStaticIp) : unknown('the box\'s public IP was not read yet')),
    dataDisk: dataDiskOf(input),
    sshKey: known(input.sshKey),
    schedule: scheduleOf(row, now),
  };
}

/** `source.kind` from the ARM id (design §3.2): a mock box's id lives under `/subscriptions/mock/`. */
export const sourceKindOf = (azureId: string): 'mock' | 'real' => (azureId.toLowerCase().startsWith('/subscriptions/mock/') ? 'mock' : 'real');
