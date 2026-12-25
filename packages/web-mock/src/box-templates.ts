// Mock parity for REQ-BOX-TEMPLATE (design/BOX-TEMPLATES-DESIGN.md §3.2, §5): box templates saved at delete, the
// `templateReceipt` binding on a delete, and the journaled create (`requestId` + the create-attempt status read).
//
// Every status code, refusal and body here follows the design's route table — the real api module does not exist yet
// (build step T3), so THIS is the executable form of the contract the web is built against (global §4.0: the real
// components behind the mock layer). What the mock decides on its own is only WHICH outcome a request reaches: the
// scenario switch (scenarios.ts) — never how an outcome is shaped.
//
// Nothing here contacts Azure. Imports: @idlezero/contracts and this package's own modules only (isolation, §4.0).
import type {
  CreateAttemptCompletionV1, BoxTemplateSettingsV1, BoxTemplateV1, CreateAttemptLeftoverV1, CreateAttemptResolvedByV1, CreateAttemptStateV1, CreateAttemptStatusResolvedV1,
  CreateBoxRequestV1, KeptDiskV1, KeptDisksViewV1, MarkAttemptCheckedResultV1, ScheduleInput, TemplateDataDiskV1, TemplateSettingV1, Vm,
} from '@idlezero/contracts';
import type { MockResult } from './handlers';
import { audit, db, MOCK_SUBSCRIPTION_ID } from './data';
import { diskArmId, disksFor, resourceGroupOf } from './disks';
import { getRole } from './roles';
import { getScenario, type Scenario } from './scenarios';

const ok = (body: unknown): MockResult => ({ status: 200, body });
const err = (status: number, error: string, extra: Record<string, unknown> = {}): MockResult => ({ status, body: { error, message: error, ...extra } });
const noContent = (): MockResult => ({ status: 204, body: null });
const badRequest = (message: string[]): MockResult => ({ status: 400, body: { message, error: 'Bad Request', statusCode: 400 } });
const isoAgo = (mins: number) => new Date(Date.now() - mins * 60_000).toISOString();

const ORG_ADMIN_REQUIRED = 'requires org role: org-admin'; // OrgRolesGuard
const NAME_RE = /^[a-z0-9-]{1,64}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OFFERED_SKUS = ['Standard_LRS', 'StandardSSD_LRS', 'Premium_LRS'];

/** What handlers.ts lends this module: the per-box state it owns. */
export interface TemplateDeps {
  /** The box's public-IP fact, or null when the mirror does not know. */
  publicIp(vmId: string): boolean | null;
  /** The box's active-hours window from its tags: a schedule, `null` = none, `undefined` = the mirror is absent/stale. */
  schedule(vmId: string): ScheduleInput | null | undefined;
  /** A saved SSH key the CALLER may see (personal keys are the caller's own), else null. */
  sshKey(keyId: string): { id: string; fingerprint: string; scope: 'user' | 'org' } | null;
  /** The fingerprints of the keys assigned to the box. */
  boxFingerprints(vmId: string): string[];
}

// ── scenario facts ───────────────────────────────────────────────────────────────────────────────────────────────

const HOLD_SCENARIOS_ARR: Scenario[] = ['kept-disk-hold-release-offered', 'kept-disk-hold-confirm-gone', 'kept-disk-hold-refused'];

/** The seeded `reaped-unresolved` create attempt of `create-attempt-reaped-unresolved` (exported for the visual harness's journal fixture). */
export const SEED_REAPED_ATTEMPT = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

/** Scenarios whose server has the live-create switches ON (simulated: the mock still creates no cloud resource). */
const LIVE_GATE_SCENARIOS: Scenario[] = ['templates-two', 'template-reference-consumed', 'template-disk-replaced', 'template-disk-held', ...HOLD_SCENARIOS_ARR, 'create-journal-lost-answer', 'create-failed-safely', 'create-attempt-reaped-unresolved'];
/** The mock's "live create" answer: provision-config reports it and a `live` create is accepted (still no cloud). */
export const templatesLiveGateOn = (sc: Scenario = getScenario()): boolean => LIVE_GATE_SCENARIOS.includes(sc);

/** Scenarios in which the template seed's kept disk is listed by the kept-disk read (its absence is the "gone" branch). */
const KEPT_LISTED_SCENARIOS: Scenario[] = ['templates-two', 'template-reference-consumed', 'template-disk-replaced', 'template-disk-held', ...HOLD_SCENARIOS_ARR];

// ── stores ───────────────────────────────────────────────────────────────────────────────────────────────────────

const SEED_A = 'tpl_old-ci';
const SEED_B = 'tpl_build-box';
const SEED_C = 'tpl_legacy-dev';
/** The id of the seeded lost-answer attempt (see `seed`); exported for the visual harness's journal fixture. */
export const SEED_LOST_ATTEMPT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const A_DISK_NAME = 'old-ci-data-0';
const A_DISK_ID = diskArmId('ac1', A_DISK_NAME);
/** The template remembers this instance of the disk; under `template-disk-replaced` Azure lists ANOTHER one at the same id. */
const A_INSTANCE = '5e1d0000-0000-4000-8000-00000000a001';
const A_INSTANCE_REPLACED = '5e1d0000-0000-4000-8000-00000000a002';

/** The parts the reaped attempt could have created, by identity (the api lists every intended resource of the record, status `unknown`). */
const REAPED_LEFTOVERS = (): CreateAttemptLeftoverV1[] => [
  { kind: 'vm', id: `/subscriptions/mock/resourceGroups/${resourceGroupOf('ac1')}/providers/Microsoft.Compute/virtualMachines/build-lost`, name: 'build-lost', status: 'unknown' },
  { kind: 'data-disk', id: diskArmId('ac1', 'build-lost-data-0'), name: 'build-lost-data-0', status: 'unknown' },
  { kind: 'public-ip', id: `/subscriptions/mock/resourceGroups/${resourceGroupOf('ac1')}/providers/Microsoft.Network/publicIPAddresses/build-lost-ip`, name: 'build-lost-ip', status: 'unknown' },
];

interface AttemptDoc {
  requestId: string;
  hash: string;
  name: string;
  state: CreateAttemptStateV1;
  boxId: string | null;
  leftovers: CreateAttemptLeftoverV1[];
  /** `create-journal-lost-answer`: how many status reads still answer `pending` before the attempt shows `succeeded`. */
  pendingReads: number;
  /** `reaped-unresolved` only (the api's tombstone `resolved` + the kind of its closing append): closed by evidence or the operator's check. */
  resolved?: boolean;
  resolvedBy?: CreateAttemptResolvedByV1;
  completion?: CreateAttemptCompletionV1;
  confirmedRevision?: string;
}

let templates: BoxTemplateV1[] = [];
let templateSeq = 0;
let saves = new Map<string, { hash: string; templateId: string }>();
let attempts = new Map<string, AttemptDoc>();
/** Create identity carried onto the box row (`MtVm.createRequestId` / `fromTemplate`). */
let createMeta = new Map<string, { createRequestId?: string; fromTemplate?: { templateId: string; versionId: string } }>();
let tplDiskAttachedTo: string | null = null;
/** Holds an operator action cleared this session (`<scenario>|<diskId>`): the world below is rebuilt from the scenario, this is what the person changed. */
let clearedHolds = new Set<string>();
/** Template-world kept disks the person deleted this session (`<scenario>|<diskId>`): they leave the kept list (the world is rebuilt from the scenario). */
let deletedDisks = new Set<string>();
let deleteSeq = 0;

const known = <T>(value: T): TemplateSettingV1<T> => ({ kind: 'known', value });
const unknown = (reason: string): TemplateSettingV1<never> => ({ kind: 'unknown', reason });

function seed(): void {
  templateSeq = 0; deleteSeq = 0;
  saves = new Map(); attempts = new Map(); createMeta = new Map(); tplDiskAttachedTo = null; clearedHolds = new Set(); deletedDisks = new Set();
  // A create from an earlier visit whose answer was lost and which Azure has not confirmed yet: its status reads `timed-out`
  // (design §5). Nothing creates it — a browser holding a journal with this id (the visual harness seeds one) resumes onto it.
  attempts.set(SEED_LOST_ATTEMPT, { requestId: SEED_LOST_ATTEMPT, hash: 'seed', name: 'harness-lost', state: 'timed-out', boxId: null, leftovers: [], pendingReads: 0 });
  // `create-attempt-reaped-unresolved`: a create that was given up before Azure confirmed it; the app lists it until evidence or the operator's check
  // closes it (the api's `reaped-unresolved` tombstone). Present in every scenario's store; only that scenario LISTS it (`attemptRows`).
  attempts.set(SEED_REAPED_ATTEMPT, { requestId: SEED_REAPED_ATTEMPT, hash: payloadHash({ name: 'build-lost', accountId: 'ac1', region: 'eastus', size: 'Standard_D2as_v5' }), name: 'build-lost', state: 'reaped-unresolved', boxId: null, leftovers: REAPED_LEFTOVERS(), pendingReads: 0, resolved: false });
  attempts.set('5d0b9c77-61aa-4f3e-8e12-9b7a4c1d2e55', { requestId: '5d0b9c77-61aa-4f3e-8e12-9b7a4c1d2e55', hash: 'seed', name: 'web-retry', state: 'landed-incomplete', boxId: 'v-attempt-incomplete', pendingReads: 0,
    leftovers: [{ kind: 'data-disk', id: '', name: 'web-retry-data-0 (asked for, not confirmed attached)', status: 'unknown' }] });
  const fp1 = 'SHA256:mockPersonalLaptop0000000000000000000000000';
  const fp2 = 'SHA256:mockOrgCiDeploy0000000000000000000000000000';
  templates = [
    // A — a REAL box whose kept data disk the template points at: the re-attach question (Q3) and its failure branches.
    {
      id: SEED_A, versionId: 'tv_old-ci-1', name: 'old-ci-box', createdAt: isoAgo(60 * 26),
      createdBy: { userId: 'u-admin', label: 'Ayse K.' },
      source: { boxId: 'vm-gone-old-ci', boxName: 'spot-old-ci', kind: 'real', azureId: '/x/vm-gone-old-ci', vmId: 'vmid-old-ci', deleteOperationIds: ['op_seed-old-ci'] },
      settings: {
        accountId: known('ac1'), region: known('eastus'), size: known('Standard_D2as_v5'), priority: known('spot'), maxPrice: known(-1),
        project: known('orion'), osDiskGb: known(128), publicIp: known(true),
        dataDisk: known({ kind: 'kept', diskId: A_DISK_ID.toLowerCase(), instanceId: A_INSTANCE, sizeGb: 128, sku: 'StandardSSD_LRS' }),
        sshKey: known({ kind: 'saved', keyId: 'msk1', fingerprint: fp1, scope: 'personal' }),
        schedule: known({ enabled: true, openUk: '08:00', closeUk: '20:00', days: [1, 2, 3, 4, 5], tz: 'Europe/London' }),
      },
      os: { image: 'ubuntu-22.04', version: 'latest-at-create' },
      reference: { kind: 'kept', state: 'available' },
    },
    // B — a MOCK box, no data disk, an org key, no schedule.
    {
      id: SEED_B, versionId: 'tv_build-box-1', name: 'build-box', createdAt: isoAgo(60 * 24 * 8),
      createdBy: { userId: 'u-mert', label: 'Mert T.' },
      source: { boxId: 'v-build-01', boxName: 'build-01', kind: 'mock', azureId: '/subscriptions/mock/resourceGroups/spot-rg/providers/Microsoft.Compute/virtualMachines/v-build-01', vmId: '', deleteOperationIds: ['del_seed-1'] },
      settings: {
        accountId: known('ac1'), region: known('westeurope'), size: known('Standard_D4as_v5'), priority: known('spot'), maxPrice: known(-1),
        project: known(null), osDiskGb: known(64), publicIp: known(true), dataDisk: known({ kind: 'none' }),
        sshKey: known({ kind: 'saved', keyId: 'msk2', fingerprint: fp2, scope: 'org' }),
        schedule: known(null),
      },
      os: { image: 'ubuntu-22.04', version: 'latest-at-create' },
      reference: null,
    },
    // C — a REAL ON-DEMAND box saved while parts of it could not be read: unknown settings, an invisible personal key.
    {
      id: SEED_C, versionId: 'tv_legacy-dev-1', name: 'legacy-dev', createdAt: isoAgo(60 * 24 * 20),
      createdBy: { userId: 'u-deniz', label: 'Deniz O.' },
      source: { boxId: 'vm-gone-legacy', boxName: 'legacy-dev-01', kind: 'real', azureId: '/x/vm-gone-legacy', vmId: 'vmid-legacy', deleteOperationIds: ['op_legacy-1'] },
      settings: {
        accountId: known('ac2'), region: known('eastus'), size: known('Standard_B4ms'), priority: known('on-demand'), maxPrice: known(null),
        project: known('adl'), osDiskGb: known(64),
        publicIp: unknown('the box network could not be read when this was saved'),
        dataDisk: unknown('the box disks could not be read when this was saved'),
        sshKey: known({ kind: 'saved', keyId: 'msk-other-user', fingerprint: 'SHA256:otherUserPersonalKey000000000000000000000000', scope: 'personal' }),
        schedule: unknown('the schedule mirror was stale when this was saved'),
      },
      os: { image: 'ubuntu-22.04', version: 'latest-at-create' },
      reference: null,
    },
  ];
}

seed();

export function resetBoxTemplates(): void {
  seed();
}

const isSeed = (t: BoxTemplateV1): boolean => t.id === SEED_A || t.id === SEED_B || t.id === SEED_C;

/** The templates the current scenario shows: the seeds follow it; a template the person saved is always there. */
function visibleTemplates(sc: Scenario = getScenario()): BoxTemplateV1[] {
  return templates.filter((t) => {
    if (!isSeed(t)) return true;
    if (sc === 'templates-empty') return false;
    if (t.id === SEED_C) return sc !== 'templates-two';
    return true;
  });
}

/** A's reference as the scenario sees it: `template-reference-consumed` = another start already used the disk. */
function withScenarioReference(t: BoxTemplateV1, sc: Scenario): BoxTemplateV1 {
  if (t.id === SEED_A && sc === 'template-reference-consumed') return { ...t, reference: { kind: 'kept', state: 'consumed', consumedBy: 'v-restarted-earlier' } };
  return t;
}

/** The reader's projection of a template: a saved key the reader cannot see becomes UNKNOWN, never a guess. */
function project(t: BoxTemplateV1, deps: TemplateDeps, sc: Scenario): BoxTemplateV1 {
  const base = withScenarioReference(t, sc);
  const key = base.settings.sshKey;
  if (key.kind === 'known' && key.value.kind === 'saved' && !deps.sshKey(key.value.keyId)) {
    return { ...base, settings: { ...base.settings, sshKey: unknown('the saved key belongs to another person and is not visible to you') } };
  }
  return base;
}

// ── helpers ──────────────────────────────────────────────────────────────────────────────────────────────────────

const asObject = (body: unknown): Record<string, unknown> =>
  body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
const extraMessages = (b: Record<string, unknown>, allowed: string[]): string[] =>
  Object.keys(b).filter((k) => !allowed.includes(k)).map((k) => `property ${k} should not exist`);

/** Stable payload fingerprint (sorted keys; the `requestId` itself is not part of what is compared). */
function payloadHash(b: unknown): string {
  const norm = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(norm);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v as Record<string, unknown>).filter(([k]) => k !== 'requestId').sort(([a], [c]) => (a < c ? -1 : 1)).map(([k, x]) => [k, norm(x)]));
    return v;
  };
  return JSON.stringify(norm(b));
}

const MOCK_AZURE_PREFIX = '/subscriptions/mock/';

// ── mt/box-templates ─────────────────────────────────────────────────────────────────────────────────────────────

/** Routes owned by this module; null = not ours (handlers.ts carries on). */
export function handleBoxTemplates(method: string, path: string, body: unknown, deps: TemplateDeps): MockResult | null {
  const sc = getScenario();
  if (path === '/mt/box-templates' && method === 'GET') {
    return ok([...visibleTemplates(sc)].sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1)).map((t) => project(t, deps, sc)));
  }
  if (path === '/mt/box-templates' && method === 'POST') return createTemplate(body, deps, sc);
  const one = /^\/mt\/box-templates\/([^/]+)$/.exec(path);
  if (one) {
    const id = decodeURIComponent(one[1]);
    const t = visibleTemplates(sc).find((x) => x.id === id);
    if (method === 'GET') return t ? ok(project(t, deps, sc)) : err(404, 'no such template');
    if (method === 'PATCH') {
      if (getRole() !== 'admin') return err(403, ORG_ADMIN_REQUIRED);
      const b = asObject(body);
      const messages = [...extraMessages(b, ['name'])];
      if (typeof b.name !== 'string' || !NAME_RE.test(b.name)) messages.push('name must match /^[a-z0-9-]{1,64}$/ regular expression');
      if (messages.length) return badRequest(messages);
      if (!t) return err(404, 'no such template');
      const name = b.name as string;
      if (templates.some((x) => x.id !== t.id && x.name.toLowerCase() === name.toLowerCase())) return err(409, `a template named "${name}" already exists`, { code: 'TEMPLATE_NAME_TAKEN' });
      const i = templates.findIndex((x) => x.id === t.id);
      templates[i] = { ...templates[i], name }; // a rename changes the label only: the saved version (versionId) stays
      audit('box-template-renamed', 'user:admin', `template ${t.name} → ${name}`);
      return ok(project(templates[i], deps, sc));
    }
    if (method === 'DELETE') {
      if (getRole() !== 'admin') return err(403, ORG_ADMIN_REQUIRED);
      if (!t) return err(404, 'no such template');
      templates = templates.filter((x) => x.id !== t.id);
      audit('box-template-deleted', 'user:admin', `template ${t.name} deleted — nothing in Azure changed`);
      return noContent();
    }
  }
  const attempt = /^\/mt\/vms\/attempts\/([^/]+)$/.exec(path);
  if (attempt && method === 'GET') return attemptStatus(decodeURIComponent(attempt[1]));
  const checked = /^\/mt\/vms\/attempts\/([^/]+)\/checked$/.exec(path);
  if (checked && method === 'POST') return markAttemptChecked(decodeURIComponent(checked[1]), body);
  const complete = /^\/mt\/vms\/attempts\/([^/]+)\/(verify|attest)-complete$/.exec(path);
  if (complete && method === 'POST') return completeLandedAttempt(decodeURIComponent(complete[1]), complete[2], body);
  return null;
}

function createTemplate(body: unknown, deps: TemplateDeps, sc: Scenario): MockResult {
  if (getRole() !== 'admin') return err(403, ORG_ADMIN_REQUIRED);
  const b = asObject(body);
  const messages = extraMessages(b, ['boxId', 'name', 'requestId', 'dataDiskChoice', 'sshKey']);
  if (typeof b.boxId !== 'string' || !b.boxId) messages.push('boxId must be a string');
  if (typeof b.name !== 'string' || !NAME_RE.test(b.name)) messages.push('name must match /^[a-z0-9-]{1,64}$/ regular expression');
  if (typeof b.requestId !== 'string' || !UUID_RE.test(b.requestId)) messages.push('requestId must be a UUID');
  if (b.dataDiskChoice !== 'delete' && b.dataDiskChoice !== 'keep' && b.dataDiskChoice !== 'none') messages.push('dataDiskChoice must be one of the following values: delete, keep, none');
  const ssh = asObject(b.sshKey);
  if (!(ssh.kind === 'none' && Object.keys(ssh).length === 1) && !(ssh.kind === 'saved' && typeof ssh.keyId === 'string' && ssh.keyId && Object.keys(ssh).length === 2)) messages.push('sshKey must be {kind:"saved",keyId} or {kind:"none"}');
  if (messages.length) return badRequest(messages);
  const req = b as { boxId: string; name: string; requestId: string; dataDiskChoice: 'delete' | 'keep' | 'none'; sshKey: { kind: 'saved'; keyId: string } | { kind: 'none' } };

  const prior = saves.get(req.requestId);
  const hash = payloadHash(b);
  if (prior) {
    if (prior.hash !== hash) return err(409, 'this request id was already used for a different template', { code: 'REQUEST_ID_REUSED' });
    const again = templates.find((t) => t.id === prior.templateId);
    if (again) return ok(project(again, deps, sc)); // same payload, same id → the same template
  }
  const vm = db.vms.find((v) => v.id === req.boxId) as (Vm & { lastStartError?: string | null }) | undefined;
  if (!vm) return err(404, 'no such box');
  const mock = vm.azureId.startsWith(MOCK_AZURE_PREFIX);
  if (vm.azureId.startsWith('pending:')) return err(409, 'box is still being provisioned — wait for it to finish before saving a template');
  if (!mock && sc === 'delete-unknown') return err(502, 'could not read this box’s disks from Azure — nothing was saved'); // the disk read failed: no template
  if (templates.some((t) => t.name.toLowerCase() === req.name.toLowerCase())) return err(409, `a template named "${req.name}" already exists`, { code: 'TEMPLATE_NAME_TAKEN' });

  const appData = disksFor(vm.id).filter((d) => d.role === 'data' && d.createdByApp === true);
  if (appData.length > 1) return err(409, 'this box has more than one data disk the app created — a template holds one; nothing was saved');
  if ((req.dataDiskChoice === 'none') !== (appData.length === 0)) return err(409, 'the box’s data disks changed since the dialog read them — reopen the dialog and try again');
  let dataDisk: TemplateSettingV1<TemplateDataDiskV1>;
  if (appData.length === 0) dataDisk = known({ kind: 'none' });
  else if (!OFFERED_SKUS.includes(appData[0].sku)) return err(409, `the data disk’s type (${appData[0].sku}) is not one the create form offers — nothing was saved`);
  else if (req.dataDiskChoice === 'keep') dataDisk = known({ kind: 'kept', diskId: appData[0].id.toLowerCase(), instanceId: (appData[0].instanceId ?? '').toLowerCase(), sizeGb: appData[0].sizeGiB, sku: appData[0].sku });
  else dataDisk = known({ kind: 'new', sizeGb: appData[0].sizeGiB, sku: appData[0].sku });

  let sshKey: BoxTemplateSettingsV1['sshKey'];
  if (req.sshKey.kind === 'none') sshKey = known({ kind: 'none' });
  else {
    const saved = deps.sshKey(req.sshKey.keyId);
    if (!saved || !deps.boxFingerprints(vm.id).includes(saved.fingerprint)) return err(400, 'this is not that box’s key — paste its public key again, or leave the key out');
    sshKey = known({ kind: 'saved', keyId: saved.id, fingerprint: saved.fingerprint, scope: saved.scope === 'org' ? 'org' : 'personal' });
  }

  const os = disksFor(vm.id).find((d) => d.role === 'os');
  const publicIp = deps.publicIp(vm.id);
  const schedule = deps.schedule(vm.id);
  templateSeq += 1;
  const t: BoxTemplateV1 = {
    id: `tpl_${templateSeq.toString().padStart(3, '0')}`, versionId: `tv_${templateSeq.toString().padStart(3, '0')}-1`, name: req.name, createdAt: new Date().toISOString(),
    createdBy: { userId: 'u-admin', label: 'You' },
    source: { boxId: vm.id, boxName: vm.name, kind: mock ? 'mock' : 'real', azureId: vm.azureId, vmId: mock ? '' : `vmid-${vm.id}`, deleteOperationIds: [] },
    settings: {
      accountId: known(vm.accountId), region: known(vm.region), size: known(vm.size), priority: known(vm.priority === 'on-demand' ? 'on-demand' : 'spot'),
      maxPrice: known(vm.priority === 'on-demand' ? null : (vm.maxPrice ?? null)), project: known(vm.project),
      osDiskGb: os ? known(os.sizeGiB) : unknown('the system disk could not be read'),
      publicIp: publicIp === null ? unknown('the box network could not be read') : known(publicIp),
      dataDisk, sshKey,
      schedule: schedule === undefined ? unknown('the schedule mirror is absent or stale') : known(schedule),
    },
    os: { image: 'ubuntu-22.04', version: 'latest-at-create' },
    reference: dataDisk.kind === 'known' && dataDisk.value.kind === 'kept' ? { kind: 'kept', state: 'available' } : null,
  };
  templates.push(t);
  saves.set(req.requestId, { hash, templateId: t.id });
  audit('box-template-saved', 'user:admin', `template ${t.name} saved from ${vm.name} — nothing in Azure changed`, { vmId: vm.id });
  return { status: 201, body: project(t, deps, sc) };
}

// ── the delete receipt (design §3.2 "Receipt") ──────────────────────────────────────────────────────────────────

export interface DeleteReceiptGate {
  /** A refusal to return as is (nothing is deleted), else null. */
  refusal: MockResult | null;
  /** The body to hand to the box-lifecycle delete: the template fields are this module's, not that route's. */
  rest: unknown;
  /** The template this delete is bound to, when the receipt was presented and applies. */
  receipt: { templateId: string } | null;
}

/**
 * `templateReceipt` + `dataDiskIds` on `DELETE mt/vms/:id`: a delete that presents a receipt for a template saved for
 * a DIFFERENT machine is refused 409 and nothing is removed (mock box) or fenced (real box). An open operation is
 * resumed as today and the receipt is ignored.
 */
export function deleteReceiptGate(vmId: string, body: unknown, hasOpenOperation: boolean): DeleteReceiptGate {
  const b = asObject(body);
  const hasReceipt = 'templateReceipt' in b;
  const hasIds = 'dataDiskIds' in b;
  if (!hasReceipt && !hasIds) return { refusal: null, rest: body, receipt: null };
  const { templateReceipt, dataDiskIds: _ids, ...rest } = b;
  if (getRole() !== 'admin') return { refusal: null, rest: body, receipt: null }; // the delete route answers 403 first, as in Nest
  const messages: string[] = [];
  const r = asObject(templateReceipt);
  if (hasReceipt && (typeof r.templateId !== 'string' || !r.templateId || Object.keys(r).length !== 1)) messages.push('templateReceipt must be {templateId: string}');
  if (hasIds && !(Array.isArray(b.dataDiskIds) && b.dataDiskIds.every((d) => typeof asObject(d).id === 'string' && typeof asObject(d).instanceId === 'string'))) messages.push('dataDiskIds must be an array of {id, instanceId}');
  if (messages.length) return { refusal: badRequest(messages), rest, receipt: null };
  if (!hasReceipt) return { refusal: null, rest, receipt: null };
  const vm = db.vms.find((v) => v.id === vmId);
  if (!vm || vm.azureId.startsWith('pending:')) return { refusal: null, rest, receipt: null }; // the delete route's own 404 / 409 answers
  if (hasOpenOperation) return { refusal: null, rest, receipt: null }; // resumed as today — the receipt is ignored
  const tpl = templates.find((t) => t.id === r.templateId);
  if (!tpl || tpl.source.boxId !== vm.id || tpl.source.azureId !== vm.azureId) {
    return { refusal: err(409, 'this template was saved for a different machine — nothing was deleted', { code: 'TEMPLATE_RECEIPT_MISMATCH' }), rest, receipt: null };
  }
  return { refusal: null, rest, receipt: { templateId: tpl.id } };
}

/** After an accepted delete: the audit/operation id is appended to the template, and the box's create attempt is `deleted`. */
export function afterBoxDelete(vmId: string, receipt: { templateId: string } | null, result: MockResult): void {
  if (result.status !== 200 && result.status !== 204) return;
  if (receipt) {
    const t = templates.find((x) => x.id === receipt.templateId);
    const op = result.status === 200 ? (result.body as { id?: string } | null)?.id : undefined;
    deleteSeq += 1;
    if (t) t.source.deleteOperationIds = [...t.source.deleteOperationIds, op ?? `del_${deleteSeq}`];
  }
  for (const a of attempts.values()) if (a.boxId === vmId && a.state !== 'failed-safely') a.state = 'deleted';
}

// ── the create attempt (design §3.2 "Create attempts", §5) ──────────────────────────────────────────────────────

function replayFor(a: AttemptDoc): MockResult | null {
  switch (a.state) {
    case 'pending': case 'timed-out':
      return err(409, `the create of ${a.name} is still being confirmed — nothing new was started`, { code: 'CREATE_IN_PROGRESS' });
    case 'compensation-unresolved': case 'reaped-unresolved':
      return err(409, `the create of ${a.name} left parts that are not proven removed`, { code: a.state === 'reaped-unresolved' ? 'CREATE_REAPED' : 'CREATE_UNRESOLVED', leftovers: a.leftovers });
    case 'landed-incomplete':
      return err(409, `${a.name} exists but a part you asked for is not confirmed`, { code: 'CREATE_LANDED_INCOMPLETE', boxId: a.boxId });
    case 'deleted':
      return err(409, 'the box this create produced was deleted — a new id is a new machine', { code: 'CREATE_DELETED' });
    case 'failed-safely':
      return err(409, 'the earlier create failed before anything was created — submit again as a new request', { state: 'failed-safely', requestId: a.requestId });
    case 'succeeded': return null; // the caller answers 200 with the box
  }
}

/**
 * The replay check, in the server's place: after authorization and BEFORE the name gate. `null` = go on (no id, or an
 * id never seen). A dedupe of a finished attempt answers the same box with `deduplicated: true`.
 */
export function createReplay(b: Partial<CreateBoxRequestV1>, toWire: (vmId: string) => unknown | undefined): MockResult | null {
  if (b.requestId === undefined) return null;
  if (typeof b.requestId !== 'string' || !UUID_RE.test(b.requestId)) return badRequest(['requestId must be a UUID']);
  const a = attempts.get(b.requestId);
  if (!a) return null;
  if (a.hash !== payloadHash(b)) return err(409, 'this request id was already used for a different box', { code: 'REQUEST_ID_REUSED' });
  if (a.state === 'reaped-unresolved' && a.resolved) return null; // a closed record lets the id proceed (nothing exists that could land)
  const refusal = replayFor(a);
  if (refusal) return refusal;
  const box = a.boxId ? toWire(a.boxId) : undefined;
  return box ? ok({ ...(box as object), deduplicated: true }) : replayFor({ ...a, state: 'deleted' });
}

/** The marker a rejection BEFORE any reservation carries: it is the only signal (besides `failed-safely`) that ends the client's journal. */
export function withNoAttemptMarker(r: MockResult, b: Partial<CreateBoxRequestV1>): MockResult {
  if (!b.requestId) return r;
  const base = r.body && typeof r.body === 'object' ? (r.body as object) : {};
  return { ...r, body: { ...base, attempt: 'none' } };
}

/** A rejection AFTER the reservation and before any Azure write: the attempt ends `failed-safely`; the answer carries no marker. */
export function failedAfterReservation(r: MockResult, b: Partial<CreateBoxRequestV1>): MockResult {
  if (b.requestId && typeof b.requestId === 'string') {
    attempts.set(b.requestId, { requestId: b.requestId, hash: payloadHash(b), name: b.name ?? '', state: 'failed-safely', boxId: null, leftovers: [], pendingReads: 0 });
  }
  return r;
}

/**
 * The kept-disk + template check of a create that re-attaches (design §3.2 "Template check", the C4 single-use
 * reference). `null` = this create is not a template re-attach (the ordinary refusal stands). Otherwise either a
 * refusal (before any spend) or `{ ok: true }`.
 */
export function templateKeptDiskGate(b: Partial<CreateBoxRequestV1>): { refusal: MockResult } | { ok: true } | null {
  if (!b.fromTemplate || !b.existingDataDiskId || !templatesLiveGateOn()) return null;
  const sc = getScenario();
  const t = visibleTemplates(sc).find((x) => x.id === b.fromTemplate!.templateId);
  if (!t || t.versionId !== b.fromTemplate.versionId) return { refusal: err(404, 'no such template version') };
  const ref = withScenarioReference(t, sc).reference;
  if (!ref || ref.state !== 'available') {
    return { refusal: err(409, 'the data disk this template pointed at was already used — start with a new empty disk instead', { code: 'TEMPLATE_REFERENCE_CONSUMED' }) };
  }
  const dd = t.settings.dataDisk;
  if (dd.kind !== 'known' || dd.value.kind !== 'kept') return { refusal: err(400, 'this template has no kept data disk') };
  const listed = keptDiskFor(t, sc);
  if (!listed || listed.id.toLowerCase() !== b.existingDataDiskId.toLowerCase()) return { refusal: err(404, 'no such disk') };
  // the hold is checked first (design §3.2 "Held → 409 DISK_HELD {purpose}"): before the identity check, before any spend
  if (listed.heldBy) {
    return { refusal: err(409, `the data disk is held by ${listed.heldBy.purpose === 'create' ? 'a box being created with it' : listed.heldBy.purpose === 'attach' ? 'an attach to a box' : 'a delete of the disk'} right now — try again when it has finished`, { code: 'DISK_HELD', purpose: listed.heldBy.purpose }) };
  }
  if ((listed.instanceId ?? '').toLowerCase() !== dd.value.instanceId.toLowerCase()) {
    return { refusal: err(409, 'a different disk now sits at that address than the one the template saved — start with a new empty disk instead', { code: 'DISK_REPLACED' }) };
  }
  return { ok: true };
}

/** What the create did to the world, once the box row exists: identity, the kept-disk consumption, the attempt record. */
export function recordCreated(b: Partial<CreateBoxRequestV1>, vm: Vm, opts: { keptDisk: boolean }): MockResult | null {
  if (b.requestId || b.fromTemplate) createMeta.set(vm.id, { ...(b.requestId ? { createRequestId: b.requestId } : {}), ...(b.fromTemplate ? { fromTemplate: b.fromTemplate } : {}) });
  if (opts.keptDisk && b.fromTemplate) {
    const t = templates.find((x) => x.id === b.fromTemplate!.templateId);
    if (t && t.reference) t.reference = { kind: 'kept', state: 'consumed', consumedBy: vm.id };
    tplDiskAttachedTo = vm.id;
    const d = t ? keptDiskFor(t, getScenario()) : null;
    if (d) {
      const list = disksFor(vm.id);
      list.push({ id: d.id, name: d.name, role: 'data', sizeGiB: d.sizeGiB ?? 0, sku: d.sku ?? 'unknown', lun: 0, monthlyCost: d.monthlyCost, currency: d.currency ?? 'USD', encryption: 'platform', ephemeral: false, createdByApp: true, zones: [], instanceId: d.instanceId ?? undefined });
    }
  }
  if (!b.requestId) return null;
  const sc = getScenario();
  const lost = sc === 'create-journal-lost-answer';
  attempts.set(b.requestId, { requestId: b.requestId, hash: payloadHash(b), name: vm.name, state: lost ? 'pending' : 'succeeded', boxId: vm.id, leftovers: [], pendingReads: lost ? 1 : 0 });
  // `create-journal-lost-answer`: the box WAS created, the answer never arrived — a gateway timeout that carries no
  // marker, so the browser keeps its journal and resumes it from the status read.
  return lost ? err(504, 'gateway timeout') : null;
}

/** The kept-disk-related fields the box row carries (`MtVm.createRequestId` / `fromTemplate`). */
export function createMetaFor(vmId: string): { createRequestId?: string; fromTemplate?: { templateId: string; versionId: string } } {
  return createMeta.get(vmId) ?? {};
}

function attemptStatus(requestId: string): MockResult {
  if (getRole() !== 'admin') return err(403, ORG_ADMIN_REQUIRED);
  const a = attempts.get(requestId);
  if (!a) {
    // `create-failed-safely`: the reservation was rejected before any Azure write, so the attempt reads failed-safely.
    return err(404, 'no such create attempt');
  }
  let state = a.state;
  if (a.pendingReads > 0) { a.pendingReads -= 1; } else if (state === 'pending') { a.state = 'succeeded'; state = 'succeeded'; }
  const closed = state === 'reaped-unresolved' && a.resolved === true;
  const body: CreateAttemptStatusResolvedV1 = {
    requestId: a.requestId, state, boxId: a.boxId, leftovers: closed ? [] : a.leftovers,
    ...(state === 'landed-incomplete' ? { completionRevision: '1'.repeat(64) } : {}),
    ...(a.completion ? { completion: a.completion, resolvedBy: a.completion.kind } : {}), ...(closed && a.resolvedBy ? { resolvedBy: a.resolvedBy } : {}),
  };
  return ok(body);
}

function completeLandedAttempt(requestId: string, mode: string, body: unknown): MockResult {
  if (getRole() !== 'admin') return err(403, ORG_ADMIN_REQUIRED);
  if (!UUID_RE.test(requestId) || !body || typeof body !== 'object' || Array.isArray(body)) return err(400, 'Invalid completion confirmation');
  const b = body as Record<string, unknown>, allowed = mode === 'attest' ? ['expectedRevision', 'reason'] : ['expectedRevision'];
  if (Object.keys(b).some(k => !allowed.includes(k)) || typeof b.expectedRevision !== 'string' || !/^[a-f0-9]{64}$/.test(b.expectedRevision)
      || (mode === 'attest' && (typeof b.reason !== 'string' || !b.reason.trim() || b.reason.length > 1000))) return err(400, 'Invalid completion confirmation');
  const a = attempts.get(requestId); if (!a) return err(404, 'No such create attempt');
  if (a.completion) {
    if (a.confirmedRevision !== b.expectedRevision || mode !== 'attest' || a.completion.reason !== String(b.reason).trim()) return err(409, 'Attempt was completed with a different confirmation');
    return ok({ completed: true, already: true, boxId: a.boxId, completion: a.completion });
  }
  if (a.state !== 'landed-incomplete' || b.expectedRevision !== '1'.repeat(64)) return err(409, 'Attempt changed; review it again');
  if (mode === 'verify') return err(409, 'Fresh Azure identity and attachment evidence is incomplete; the attempt remains open');
  a.completion = { kind: 'operator-attested', at: new Date().toISOString(), actorUserId: 'u-admin', reason: String(b.reason).trim(), acceptedUnverified: [...a.leftovers] };
  a.confirmedRevision = b.expectedRevision; a.state = 'succeeded'; a.leftovers = [];
  audit('create-attempt-completed', 'user:admin', 'Operator attestation: ' + a.completion.reason);
  return ok({ completed: true, already: false, boxId: a.boxId, completion: a.completion });
}

/**
 * What the owner reads before "Mark as checked in Azure" and what the audit row records — word for word the api's
 * `CHECKED_IN_AZURE_CONSEQUENCE` (create-attempts.service.ts); the web dialog shows the same sentence.
 */
export const CHECKED_IN_AZURE_CONSEQUENCE =
  'The app stops listing this attempt and frees its own bookkeeping. Nothing in Azure changes: any resource you saw there — '
  + 'a VM, a disk, a public IP — stays yours to delete, and a disk or public IP keeps billing until you do.';

/**
 * `POST mt/vms/attempts/:requestId/checked`, in the server's guard order: org-admin (403) → the id and the empty body (400) → this org's record
 * (404 when unknown) → the kind of attempt (409) → accepted, or `already` when it is closed (by evidence or an earlier press: nothing is written).
 * Only a `reaped-unresolved` record is closable; a live attempt row (pending, timed out, unresolved, landed, succeeded) and the other tombstones are 409.
 */
function markAttemptChecked(requestId: string, body: unknown): MockResult {
  if (getRole() !== 'admin') return err(403, ORG_ADMIN_REQUIRED);
  // the api's UnsafeJsonGuard + ValidationPipe: no own key in the body at all (so a `__proto__` or any other field is refused), and the id is a UUID
  if (body !== undefined && body !== null && (typeof body !== 'object' || Array.isArray(body))) return badRequest(['the request body must be an object']);
  const keys = Object.getOwnPropertyNames(body ?? {});
  if (keys.some((k) => k === '__proto__' || k === 'constructor' || k === 'prototype')) return err(400, `the request body contains a forbidden key "${keys.find((k) => k === '__proto__' || k === 'constructor' || k === 'prototype')}"`);
  const messages = [...(UUID_RE.test(requestId) ? [] : ['requestId must be a UUID']), ...keys.map((k) => `property ${k} should not exist`)];
  if (messages.length) return badRequest(messages);
  const a = attempts.get(requestId);
  if (!a) return err(404, 'no such create attempt');
  const isTombstone = a.state === 'deleted' || a.state === 'failed-safely' || a.state === 'reaped-unresolved';
  if (!isTombstone) return err(409, 'this attempt is still in progress — only a create that was cleaned up before it was confirmed can be marked as checked');
  if (a.state !== 'reaped-unresolved') return err(409, `this attempt is not waiting for a check (it is ${a.state})`);
  const result: MarkAttemptCheckedResultV1 = { resolved: true, already: a.resolved === true };
  if (!result.already) {
    a.resolved = true; a.resolvedBy = 'operator-checked';
    audit('create-attempt-checked-by-operator', 'user:admin', `create attempt ${requestId} marked as checked in Azure. ${CHECKED_IN_AZURE_CONSEQUENCE}`);
  }
  return ok(result);
}

/** The unresolved create attempts of `templates-two`, as the box rows the list serves (design §3.1 `MtVm.createState`). */
export function attemptRows(sc: Scenario = getScenario()): Array<Record<string, unknown>> {
  if (sc === 'create-attempt-reaped-unresolved') return reapedRows();
  if (sc !== 'templates-two') return [];
  const common = { accountId: 'ac1', region: 'eastus', size: 'Standard_D2as_v5', priority: 'spot', powerState: 'creating', desiredState: 'running', project: null };
  return [
    {
      ...common, id: 'v-attempt-unresolved', name: 'build-retry', azureId: 'pending:v-attempt-unresolved', createRequestId: '8a1c6f0e-2b35-4d9e-9a41-0c7e1b2d3f40', createState: 'compensation-unresolved',
      createLeftovers: [
        { kind: 'data-disk', id: diskArmId('ac1', 'build-retry-data-0'), name: 'build-retry-data-0', status: 'unknown' },
        { kind: 'public-ip', id: `/subscriptions/mock/resourceGroups/${resourceGroupOf('ac1')}/providers/Microsoft.Network/publicIPAddresses/build-retry-ip`, name: 'build-retry-ip', status: 'failed' },
      ],
    },
    {
      ...common, id: 'v-attempt-incomplete', name: 'web-retry', azureId: '/x/v-attempt-incomplete', powerState: 'running', createRequestId: '5d0b9c77-61aa-4f3e-8e12-9b7a4c1d2e55', createState: attempts.get('5d0b9c77-61aa-4f3e-8e12-9b7a4c1d2e55')?.state === 'landed-incomplete' ? 'landed-incomplete' : undefined,
      createLeftovers: [{ kind: 'data-disk', id: '', name: 'web-retry-data-0 (asked for, not confirmed attached)', status: 'unknown' }],
    },
  ];
}

/**
 * The unresolved `reaped-unresolved` records, served on the box list the way the api serves them (`reapedRows`): `id` `reaped:<requestId>`,
 * `pending:` azureId, `createState: 'compensation-unresolved'` and every intended part with status `unknown`. A closed record leaves the list.
 */
function reapedRows(): Array<Record<string, unknown>> {
  return [...attempts.values()].filter((a) => a.state === 'reaped-unresolved' && !a.resolved).map((a) => ({
    id: `reaped:${a.requestId}`, accountId: 'ac1', name: a.name, azureId: `pending:reaped:${a.requestId}`, region: 'eastus', size: 'Standard_D2as_v5', priority: 'spot',
    powerState: 'creating', desiredState: 'running', project: null, createRequestId: a.requestId, createState: 'compensation-unresolved', createLeftovers: a.leftovers,
  }));
}

// ── the kept-disk read (template scenarios only) ─────────────────────────────────────────────────────────────────

function keptDiskFor(t: BoxTemplateV1, sc: Scenario): KeptDiskV1 | null {
  if (t.id !== SEED_A || !KEPT_LISTED_SCENARIOS.includes(sc) || tplDiskAttachedTo || deletedDisks.has(`${sc}|${A_DISK_ID}`)) return null;
  const world = holdWorld(sc).find((h) => h.id === A_DISK_ID);
  if (world && world.cleared && world.hold.purpose === 'delete') return null; // confirmed gone in Azure: the disk no longer exists
  const heldBy = world && !world.cleared ? heldByOf(world) : null;
  return {
    id: A_DISK_ID, name: A_DISK_NAME, instanceId: sc === 'template-disk-replaced' ? A_INSTANCE_REPLACED : A_INSTANCE,
    accountId: 'ac1', accountName: 'acme-prod', sizeGiB: 128, sku: 'StandardSSD_LRS', region: 'eastus', zones: [],
    monthlyCost: 9.6, currency: 'USD', fromBox: { name: 'spot-old-ci', operationId: 'op_seed-old-ci' }, keptSince: isoAgo(60 * 26), deleting: false,
    ...(heldBy ? { heldBy } : {}),
  };
}

// ── the stuck-hold way out (REQ-BOX-TEMPLATE T6/T7; design §3.2 (e)) ───────────────────────────────────────────────
// What a hold on a kept disk looks like, and the SAME two rules the api applies (kept-disk-reservation.service.ts `operatorReleaseOffer`,
// `confirmDeleteGone`; kept-disks.service.ts `operatorActionOffered`). The mock decides only WHICH world a scenario is; the answers follow
// from the rule, never from a hand-written status.

/** The abort window a late request is given before an unconfirmed attach hold may be released (hold-fence.ts FENCE_ABORT_MS). */
export const FENCE_ABORT_MS = 30_000;
/** The consequence an operator release shows and its audit row records — word for word the api's `OPERATOR_RELEASE_RESIDUAL`. */
export const OPERATOR_RELEASE_RESIDUAL =
  'If the earlier attach request reached Azure and Azure completes it late, the disk can still end up attached to the box it was aimed at. '
  + 'Nothing is lost and no new charge starts (the disk already bills); the Kept disks card shows where it ended up.';

/** What a fresh, identity-bound read of the disk says (the api's `DiskReading`). */
export type MockDiskReading = { state: 'gone' } | { state: 'unreadable' } | { state: 'present'; deleting: boolean; attachedTo: string | null };
export interface MockHold { purpose: 'create' | 'attach' | 'delete'; submittedAt: Date | null; operations: number; doNotReuse: boolean }
export type OperatorReleaseVerdict = { offered: true } | { offered: false; reason: string };

/** The release rule (`operatorReleaseOffer`): an UNCONFIRMED attach hold past its abort window on a disk that reads unattached and not Deleting. */
export function operatorReleaseVerdict(hold: MockHold, now: Date, disk: MockDiskReading): OperatorReleaseVerdict {
  if (hold.purpose === 'delete' || hold.doNotReuse) return { offered: false, reason: 'a possibly-pending delete is never released for reuse; it clears when Azure reads the disk gone' };
  if (!hold.submittedAt || hold.operations > 0) return { offered: false, reason: 'this hold is not unconfirmed' };
  if (now.getTime() - hold.submittedAt.getTime() < FENCE_ABORT_MS) return { offered: false, reason: 'the request may still be in flight — wait for the abort window to pass' };
  if (disk.state !== 'present') return { offered: false, reason: disk.state === 'gone' ? 'the disk is gone' : 'the disk could not be read' };
  if (disk.deleting) return { offered: false, reason: 'Azure reports the disk Deleting' };
  if (disk.attachedTo) return { offered: false, reason: 'the disk is attached' };
  return { offered: true };
}

/** The confirm-gone rule (`confirmDeleteGone`): a DELETE hold, cleared only when the fresh read shows the disk gone. `null` = accepted. */
export function confirmGoneRefusal(hold: MockHold, disk: MockDiskReading): string | null {
  if (hold.purpose !== 'delete') return 'this is not a delete hold';
  if (disk.state === 'unreadable') return 'the disk could not be read just now, so it is not offered for reuse yet — try again';
  if (disk.state !== 'gone') return 'Azure still shows the disk — it is not offered for reuse until it reads gone';
  return null;
}

/** Which way out the list offers (`operatorActionOffered`): from the hold and the list's own read, which shows a kept disk — present, unattached. */
export function operatorActionFor(hold: MockHold, now: Date): 'release' | 'confirm-gone' | null {
  if (hold.purpose === 'delete') return hold.doNotReuse ? 'confirm-gone' : null;
  return operatorReleaseVerdict(hold, now, { state: 'present', deleting: false, attachedTo: null }).offered ? 'release' : null;
}

interface WorldHold { id: string; instanceId: string; name: string; hold: MockHold; since: string; fresh: MockDiskReading; cleared: boolean; listed: boolean }
const B_DISK_NAME = 'old-ci-scratch-0';
const B_DISK_ID = diskArmId('ac1', B_DISK_NAME);
const B_INSTANCE = '5e1d0000-0000-4000-8000-00000000b001';

/** The holds that exist in a scenario, with the read Azure would give at the press. Cleared ones stay in the list (marked) so the list can tell. */
function holdWorld(sc: Scenario): WorldHold[] {
  const unattached: MockDiskReading = { state: 'present', deleting: false, attachedTo: null };
  const mk = (id: string, instanceId: string, name: string, purpose: MockHold['purpose'], minsAgo: number, over: Partial<MockHold>, fresh: MockDiskReading): WorldHold => {
    const since = isoAgo(minsAgo);
    return {
      id, instanceId, name, since, fresh, listed: true, cleared: clearedHolds.has(`${sc}|${id}`),
      hold: { purpose, submittedAt: new Date(since), operations: 0, doNotReuse: false, ...over },
    };
  };
  if (sc === 'template-disk-held') return [mk(A_DISK_ID, A_INSTANCE, A_DISK_NAME, 'attach', 1, { operations: 1 }, unattached)]; // in flight: it clears itself
  if (sc === 'kept-disk-hold-release-offered') return [mk(A_DISK_ID, A_INSTANCE, A_DISK_NAME, 'attach', 10, {}, unattached)];
  if (sc === 'kept-disk-hold-confirm-gone') return [mk(A_DISK_ID, A_INSTANCE, A_DISK_NAME, 'delete', 10, { doNotReuse: true }, { state: 'gone' })];
  if (sc === 'kept-disk-hold-refused') {
    return [
      mk(A_DISK_ID, A_INSTANCE, A_DISK_NAME, 'attach', 10, {}, { state: 'present', deleting: false, attachedTo: `/subscriptions/mock/resourceGroups/${resourceGroupOf('ac1')}/providers/Microsoft.Compute/virtualMachines/spot-old-ci-2` }),
      mk(B_DISK_ID, B_INSTANCE, B_DISK_NAME, 'delete', 12, { doNotReuse: true }, unattached),
    ];
  }
  return [];
}

const heldByOf = (w: WorldHold): NonNullable<KeptDiskV1['heldBy']> => ({ purpose: w.hold.purpose, since: w.since, operatorAction: operatorActionFor(w.hold, new Date()) });

/** The template world's disks live in the resource group of its account `ac1` (not one of the seeded accounts): that address is in this org's scope too. */
export function inHoldWorldScope(where: RegExpExecArray): boolean {
  return where[1].toLowerCase() === MOCK_SUBSCRIPTION_ID.toLowerCase() && where[2].toLowerCase() === resourceGroupOf('ac1').toLowerCase();
}

/**
 * `POST mt/disks/:id/holds/release` and `…/holds/confirm-gone`, after the role guard, the DTO check and the tenant scope (box-lifecycle.ts).
 * 404 when this org holds nothing on THAT instance; the fresh read then decides (409 with the reason, nothing changes); success is audited.
 */
export function keptDiskHoldAction(action: 'release' | 'confirm-gone', diskId: string, instanceId: string): MockResult {
  const sc = getScenario();
  const w = holdWorld(sc).find((x) => x.id.toLowerCase() === diskId.toLowerCase() && x.instanceId === instanceId && !x.cleared);
  if (!w) return err(404, 'no such hold on that disk');
  if (action === 'release') {
    const v = operatorReleaseVerdict(w.hold, new Date(), w.fresh);
    if (!v.offered) return err(409, v.reason);
    clearedHolds.add(`${sc}|${w.id}`);
    audit('kept-disk-hold-released-by-operator', 'user:admin', `${w.hold.purpose} hold on ${w.id.toLowerCase()} released after the owner checked in Azure. ${OPERATOR_RELEASE_RESIDUAL}`);
    return ok({ released: true, residual: OPERATOR_RELEASE_RESIDUAL });
  }
  const refusal = confirmGoneRefusal(w.hold, w.fresh);
  if (refusal) return err(409, refusal);
  clearedHolds.add(`${sc}|${w.id}`);
  audit('kept-disk-delete-confirmed-gone', 'user:admin', `delete hold on ${w.id.toLowerCase()} cleared: Azure reads the disk gone`);
  return ok({ cleared: true });
}

/**
 * `DELETE mt/disks/:id` for the template world's kept disk (`old-ci-data-0`), after the role guard, the DTO check and before the generic kept list:
 * `null` = not that disk (the caller carries on). The api's order: the disk must exist (404) → the typed name (400) → the instance the person
 * looked at (409) → one holder per instance (409 DISK_HELD). Once Azure confirmed it deleted, every template whose `available` reference points at
 * exactly this id + instance reads `gone` (api `BoxTemplatesRepo.markReferencesGoneForDisk`); another instance, a `reserved` / `consumed`
 * reference and another disk are untouched.
 */
export function templateDiskDelete(diskId: string, confirmName: string, instanceId: string): MockResult | null {
  const sc = getScenario();
  if (diskId.toLowerCase() !== A_DISK_ID.toLowerCase()) return null;
  const a = templates.find((t) => t.id === SEED_A);
  const d = a ? keptDiskFor(a, sc) : null;
  if (!d) return null;
  if (confirmName !== d.name) return err(400, 'the typed name does not match the disk — nothing was deleted');
  if (!d.instanceId || d.instanceId !== instanceId) return err(409, 'this is not the disk you looked at (it was replaced by another of the same name) — nothing was deleted');
  if (d.heldBy) return err(409, `this disk is held by a ${d.heldBy.purpose} — try again when it has finished`, { code: 'DISK_HELD', purpose: d.heldBy.purpose });
  deletedDisks.add(`${sc}|${A_DISK_ID}`);
  templates = templates.map((t) => {
    const dd = t.settings.dataDisk;
    const refers = dd.kind === 'known' && dd.value.kind === 'kept' && dd.value.diskId.toLowerCase() === diskId.toLowerCase() && dd.value.instanceId === instanceId;
    return refers && t.reference && t.reference.state === 'available' ? { ...t, reference: { ...t.reference, state: 'gone' as const } } : t;
  });
  audit('kept-disk-deleted', 'user:admin', `${d.name} (deleted)`, {});
  return ok({ state: 'deleted', note: 'Azure confirmed the disk is deleted; it no longer bills.' });
}

/** `GET mt/disks?state=kept` in the template scenarios: the template's disk is listed beside the box-lifecycle seeds. */
export function withTemplateKeptDisks(result: MockResult): MockResult {
  const sc = getScenario();
  if (!KEPT_LISTED_SCENARIOS.includes(sc) || result.status !== 200) return result;
  const view = result.body as KeptDisksViewV1 | null;
  if (!view || !Array.isArray(view.disks)) return result;
  const a = templates.find((t) => t.id === SEED_A);
  const d = a ? keptDiskFor(a, sc) : null;
  // the second held disk of 'kept-disk-hold-refused' (not a template's disk — a lone held one)
  const b = holdWorld(sc).find((w) => w.id === B_DISK_ID && !w.cleared);
  const extra: KeptDiskV1[] = b ? [{
    id: B_DISK_ID, name: B_DISK_NAME, instanceId: B_INSTANCE, accountId: 'ac1', accountName: 'acme-prod', sizeGiB: 32, sku: 'StandardSSD_LRS', region: 'eastus', zones: [],
    monthlyCost: 2.4, currency: 'USD', fromBox: null, keptSince: isoAgo(60 * 30), deleting: false, heldBy: heldByOf(b),
  }] : [];
  const disks = [...view.disks, ...(d ? [d] : []), ...extra];
  return disks.length === view.disks.length ? result : { ...result, body: { ...view, disks } };
}
