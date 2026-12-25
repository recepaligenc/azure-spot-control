// Mock parity for LIFE-1 W6 (design/BOX-LIFECYCLE-UI.md §7): the journaled Delete of a real box, the "Box operations"
// routes (`mt/box-operations`) and the kept disks (`mt/disks`, `POST mt/vms/:id/disks/attach-existing`).
//
// Every rule, status code and refusal text here is the REAL server's, read from: mt-vmops.controller.ts +
// mt-vmops.service.ts `deleteVm` (route, DTO, order of refusals), box-operations.service.ts (resume / cancel /
// acknowledge / seen), box-delete.executor.ts (`inventory`, `aggregate`, `toBoxOperationV1` — the `allowed` rules and
// the summary sentence), box-operations.repo.ts `listForView` (every open operation + at most 50 unseen finished ones of
// the last 7 days), and kept-disks.service.ts (list / delete / status / attach). What the mock decides on its own is
// only WHICH outcome a new Delete reaches — the scenario switch (scenarios.ts) — never how an outcome is shaped.
//
// Nothing here contacts Azure: "Azure" is the mock's own disk store (disks.ts) and this module's kept-disk store.
import {
  isOpen, placementFits,
  type BoxOperationStateV1, type BoxOperationStepKindV1, type BoxOperationStepV1, type BoxOperationV1,
  type DataDiskChoiceV1, type DeleteKeptDiskResultV1, type KeptDiskStatusV1, type KeptDiskV1, type KeptDisksViewV1, type Vm,
} from '@idlezero/contracts';
import type { MockResult } from './handlers';
import { audit, db, MOCK_SUBSCRIPTION_ID } from './data';
import { DISK_ID_SHAPE, diskArmId, diskCost, disksFor, newInstanceId, resourceGroupOf, zonesOf, type MockDisk } from './disks';
import { inHoldWorldScope, keptDiskHoldAction, templateDiskDelete } from './box-templates';
import { getScenario, type Scenario } from './scenarios';
import { getRole } from './roles';

const ok = (body: unknown): MockResult => ({ status: 200, body });
const err = (status: number, error: string): MockResult => ({ status, body: { error, message: error } });
const noContent = (): MockResult => ({ status: 204, body: null });
const isoAgo = (mins: number) => new Date(Date.now() - mins * 60_000).toISOString();

// ── the real server's words (one place each) ─────────────────────────────────────────────────────────────────────
const ORG_ADMIN_REQUIRED = 'requires org role: org-admin'; // OrgRolesGuard
/** creation-provenance.ts NOT_CREATED_BY_APP — the reason on every part the app did not create. */
export const NOT_CREATED_BY_APP = 'not created by the app — it was left in place; delete it in Azure if you want it gone';
/** BoxMutationInterceptor: every mutating box action is refused while a delete fences the box. */
const FENCED = 'this box is being deleted — the action was refused (see Operations in progress and finished)';
const NO_SUCH_OPERATION = 'no such box operation';
const FINISHED_NOTHING_TO_RESUME = 'this delete has finished — there is nothing to resume';
const FINISHED_NOTHING_TO_CANCEL = 'this delete has finished — there is nothing to cancel';
/** safeAzureMessage: the `forbidden` and `network` categories, and `auth_failed` for an unreadable account. */
const SAFE_FORBIDDEN = 'The account lacks permission for this operation';
const SAFE_NETWORK = 'Could not reach Azure, or Azure is temporarily unavailable (network, timeout or throttling) — retry shortly';
const SAFE_AUTH_FAILED = 'Azure credentials are invalid or expired — re-check the account\'s service-principal credential or WIF setup';

type MockVm = Vm & { lastStartError?: string | null };

/** What handlers.ts lends this module: the per-box state it owns. */
export interface LifecycleDeps {
  /** Remove the box row and the per-box mock state keyed by it — the real store-row step ("box record"). */
  forgetBox(vmId: string): void;
  /** The box's public IP resource name when it has one, else null (a Delete lists it as a part). */
  publicIpName(vmId: string): string | null;
}

// ── stores ───────────────────────────────────────────────────────────────────────────────────────────────────────

/** A journaled step as the mock keeps it: the wire step + whether a DELETE may already be in flight + its disk. */
type StepDoc = BoxOperationStepV1 & { reason: string | null; category: string | null; monthlyCost: number | null; uncertain?: boolean; diskId?: string };

interface OpDoc {
  id: string;
  boxId: string;
  boxName: string;
  state: BoxOperationStateV1;
  open: boolean;
  acknowledged: boolean;
  seenAt: string | null;
  /** false = the parts were never listed (Azure could not be read): only a placeholder VM step exists. */
  inventoried: boolean;
  choices: { dataDisks: DataDiskChoiceV1 | null };
  steps: StepDoc[];
  createdAt: string;
  updatedAt: string;
  autoRetry: { count: number; nextAt: string | null; stoppedReason: string | null };
  /** Seeded for ONE scenario: under any other it does not exist (not listed, not found, does not fence its box). */
  scenario?: Scenario;
  /** An attempt is running on the server right now (its in-process registry): no owner action is allowed. */
  attemptAlive?: boolean;
}

/** A kept disk as "Azure" holds it. `pendingDeleteReads` ≠ null: Azure took a delete and reports it `Deleting`. */
type KeptDoc = Omit<KeptDiskV1, 'deleting'> & {
  pendingDeleteReads: number | null; scenario?: Scenario;
  /** 'kept-disk-not-deleted': after an accepted delete Azure keeps the disk; a zone-redundant one gets attached meanwhile. */
  afterAccept?: 'stays' | 'attached';
};

let ops: OpDoc[] = [];
let kept: KeptDoc[] = [];
let opSeq = 0;

const visible = (x: { scenario?: Scenario }, sc: Scenario = getScenario()): boolean => !x.scenario || x.scenario === sc;
const visibleOps = (): OpDoc[] => ops.filter((o) => visible(o));

/** The box's open delete, if any — what the real row's delete fence stands for. */
export function openOpFor(boxId: string): OpDoc | undefined {
  return visibleOps().find((o) => o.open && o.boxId === boxId);
}
/** `MtVm.deleting`: a delete of this box is in flight. */
export const boxDeleting = (boxId: string): boolean => !!openOpFor(boxId);
/** The BoxMutationInterceptor refusal for a fenced box, or null when the action may run. */
/**
 * box-mutation.interceptor.ts: an attempt registered right now refuses without the pointer (the registry check comes
 * first); otherwise the row's fence refuses with it (review W6-J3).
 */
export const fencedRefusal = (boxId: string): MockResult | null => {
  const op = openOpFor(boxId);
  if (!op) return null;
  if (op.attemptAlive) return err(409, 'this box is being deleted — the action was refused'); // the registry, row or not
  // the durable fence lives ON THE ROW (`row?.deleting`): a box whose row the delete already removed is not fenced —
  // the request goes on to its own checks (review W6-R5-J1)
  return db.vms.some((v) => v.id === boxId) ? err(409, FENCED) : null;
};
const BUSY = 'another action is running on this box — try again when it has finished';

// ── the operation view (box-delete.executor.ts toBoxOperationV1, with no attempt running in this process) ───────

const UNRESOLVED = new Set<string>(['planned', 'sending', 'sent', 'unknown']);

/** box-delete.executor.ts `aggregate`, in its order (Part 2 B4). */
function aggregate(steps: StepDoc[]): BoxOperationStateV1 {
  const vm = steps[0];
  if (!vm || vm.status === 'failed' || vm.status === 'skipped') return 'failed';
  if (steps.some((s) => UNRESOLVED.has(s.status))) return 'unknown';
  if (steps.some((s) => s.status === 'failed' || s.status === 'not-run')) return 'partial-failed';
  return 'completed';
}
function toV1(op: OpDoc): BoxOperationV1 {
  const vm = op.steps[0];
  const parts = op.steps.filter((s) => s.decision !== 'store');
  const storesSettled = op.steps.filter((s) => s.decision === 'store').every((s) => s.status === 'done' || s.status === 'skipped');
  const cancellable = !!vm && (vm.status === 'planned' || (vm.status === 'unknown' && !vm.uncertain));
  const failedParts = parts.filter((s) => s.status === 'failed' || s.status === 'not-run').length;
  const storeFailed = op.steps.some((s) => s.decision === 'store' && s.status === 'failed');
  const left = parts.filter((s) => s.status === 'kept' || s.status === 'skipped').length;
  const leftNote = left ? ` ${left} part(s) were kept and may still bill — see the list.` : '';
  const registered = !!op.attemptAlive; // toBoxOperationV1's `registered`: an attempt alive allows nothing
  const allowed = {
    resume: op.open && op.state !== 'failed' && !registered,
    cancel: op.open && cancellable && !registered,
    acknowledge: op.state === 'partial-failed' && !op.acknowledged && storesSettled && !registered,
  };
  // the "what next" sentence is DERIVED from `allowed`, so the text never points at a button that is not there
  const next = (resumeText: string): string =>
    registered ? ' A try is running now.'
      : allowed.resume ? ` ${resumeText}`
      : op.acknowledged ? ' You accepted these leftovers; they keep billing until you delete them in Azure.'
      : '';
  let summary: string;
  if (op.state === 'completed') summary = `Deleted ${op.boxName}.${leftNote}${vm?.reason ? ` Note: ${vm.reason}.` : ''}`;
  else if (op.state === 'partial-failed') {
    summary = `${op.boxName}'s VM is deleted, but ${failedParts ? `${failedParts} part(s) could not be removed and may still bill` : 'the app could not update its own records'}.${next('Resume tries again.')}${leftNote}`;
    if (failedParts && storeFailed) summary += ' The app also could not update its own records.';
  } else if (op.state === 'unknown') summary = `Deleting ${op.boxName} is not finished: Azure has not confirmed every step yet.${next('Resume checks again.')}`;
  else if (op.state === 'failed') summary = `${op.boxName} was not deleted. ${vm?.reason ?? ''}`.trim();
  else summary = `Deleting ${op.boxName} in Azure…`;
  return {
    id: op.id, kind: 'delete', boxId: op.boxId, boxName: op.boxName, state: op.state,
    choices: { dataDisks: op.choices.dataDisks ?? null },
    steps: op.steps.map((s) => ({ kind: s.kind, name: s.name, decision: s.decision, status: s.status, reason: s.reason, category: s.category, monthlyCost: s.monthlyCost })),
    createdAt: op.createdAt, updatedAt: op.updatedAt,
    acknowledged: op.acknowledged, seenAt: op.seenAt,
    autoRetry: { ...op.autoRetry },
    allowed,
    summary,
  };
}

// ── building and running a delete (box-delete.executor.ts inventory + run, outcome chosen by the scenario) ──────

/** executor `newStep`: delete/store start planned, keep-by-choice starts kept, skip-for-safety starts skipped. */
function step(kind: BoxOperationStepKindV1, name: string, decision: StepDoc['decision'], extra: Partial<StepDoc> = {}): StepDoc {
  const status: StepDoc['status'] = decision === 'delete' || decision === 'store' ? 'planned' : decision === 'keep-by-choice' ? 'kept' : 'skipped';
  // monthlyCost: the real inventory never fills it (newStep sets null and nothing sets it later), so neither does this
  return { kind, name, decision, status, reason: null, category: null, monthlyCost: null, ...extra };
}

/** Patch a step in place — typed, so a misspelt status or field does not compile. */
const patch = (s: StepDoc, p: Partial<StepDoc>): void => { Object.assign(s, p); };

/** executor `inventory`, in its order: the VM; per network card the card, its public IP, its NSG; system disk; data disks; the app's records. */
function inventory(op: OpDoc, vm: MockVm, deps: LifecycleDeps): StepDoc[] {
  const steps: StepDoc[] = [step('vm', vm.name, 'delete'), step('nic', `${vm.name}-nic`, 'delete')];
  const ip = deps.publicIpName(vm.id);
  if (ip) steps.push(step('public-ip', ip, 'delete'));
  steps.push(step('nsg', `${vm.name}-nsg`, 'delete'));
  const disks = disksFor(vm.id);
  const os = disks.find((d) => d.role === 'os' && !d.ephemeral); // an ephemeral OS disk is no managed disk: nothing to list
  if (os) steps.push(step('os-disk', os.name, 'delete'));
  const choice = op.choices.dataDisks;
  for (const d of disks.filter((x) => x.role === 'data')) {
    const ours = d.createdByApp === true; // the SAME rule the dialog shows before the person chooses (isAppDataDisk)
    const decision = !ours ? 'skip-for-safety' : choice === 'delete' ? 'delete' : 'keep-by-choice';
    steps.push(step('data-disk', d.name, decision, {
      diskId: d.id,
      reason: !ours ? NOT_CREATED_BY_APP
        : decision === 'delete' ? null
          : choice === 'keep' ? 'kept as you chose — it bills until you delete it'
            : 'kept: this disk appeared after the delete started, so no choice covered it — it bills until you delete it',
    }));
  }
  steps.push(step('store-row', 'box record', 'store'), step('store-audit', 'activity log', 'store'));
  return steps;
}

/** executor `describeSteps` — the detail of the "delete result" activity row. */
const describeSteps = (op: OpDoc): string =>
  op.steps.filter((s) => s.decision !== 'store').map((s) => `${s.kind} ${s.name}: ${s.status}`).join('; ');

/** A data disk the owner chose to keep becomes a kept disk, recording the Delete that kept it (Part D2). */
function keepDisk(op: OpDoc, vm: MockVm, d: MockDisk, at: string): void {
  if (kept.some((k) => k.id.toLowerCase() === d.id.toLowerCase())) return;
  kept.push({
    id: d.id, name: d.name, instanceId: d.instanceId ?? null, accountId: vm.accountId, accountName: vm.accountName ?? vm.accountId,
    sizeGiB: d.sizeGiB, sku: d.sku, region: vm.region, zones: [...(d.zones ?? [])],
    monthlyCost: d.monthlyCost, currency: d.monthlyCost != null ? d.currency : null,
    fromBox: { name: op.boxName, operationId: op.id }, keptSince: at, pendingDeleteReads: null,
  });
}

/**
 * The app's own records, once the VM is confirmed gone (executor `runStores`): the box row goes (with it the box's
 * per-box mock state), every kept data disk becomes a kept disk, and the "delete result" activity row is written.
 */
function runStores(op: OpDoc, deps: LifecycleDeps): void {
  const vm = db.vms.find((v) => v.id === op.boxId);
  const now = new Date().toISOString();
  if (vm) {
    const disks = disksFor(vm.id);
    for (const s of op.steps) {
      const d = s.kind === 'data-disk' && s.status === 'kept' && s.decision === 'keep-by-choice' ? disks.find((x) => x.id === s.diskId) : undefined;
      if (d) keepDisk(op, vm, d, now);
    }
  }
  for (const s of op.steps) {
    if (s.decision !== 'store' || s.status === 'done' || s.status === 'skipped') continue;
    if (s.kind === 'store-row') deps.forgetBox(op.boxId);
    else audit('delete', 'user:admin', `delete result: ${describeSteps(op)}`, { vmId: op.boxId });
    patch(s, { status: 'done', reason: null, category: null });
  }
}

function finish(op: OpDoc): void {
  op.state = aggregate(op.steps);
  op.open = isOpen(op.state, op.acknowledged);
  op.updatedAt = new Date().toISOString();
}

/** Every part goes as decided: deleted, kept by choice, or left because the app did not create it. */
function runToCompletion(op: OpDoc, vm: MockVm, deps: LifecycleDeps): void {
  op.steps = inventory(op, vm, deps);
  op.inventoried = true;
  for (const s of op.steps) if (s.decision === 'delete') patch(s, { status: 'removed' });
  runStores(op, deps);
  finish(op);
}

/**
 * 'delete-partial': the VM goes, but Azure refuses the network card with 403 AuthorizationFailed, so what hangs off it
 * is "not tried" (executor `runChildren`). The automatic retry stops on a failure only a person can fix
 * (box-operations-retry.ts) — shown as it reads after the first sweep.
 */
function runPartial(op: OpDoc, vm: MockVm, deps: LifecycleDeps): void {
  op.steps = inventory(op, vm, deps);
  op.inventoried = true;
  const nicName = `${vm.name}-nic`;
  for (const s of op.steps) {
    if (s.decision !== 'delete') continue;
    if (s.kind === 'nic') patch(s, { status: 'failed', category: 'forbidden', reason: `delete the nic failed: ${SAFE_FORBIDDEN}` });
    else if (s.kind === 'public-ip' || s.kind === 'nsg') patch(s, { status: 'failed', reason: 'not tried: the network card it is attached to was not removed' });
    else patch(s, { status: 'removed' });
  }
  runStores(op, deps);
  op.autoRetry = { count: 0, nextAt: null, stoppedReason: `stopped: the nic ${nicName} needs you (forbidden, AuthorizationFailed) — fix it in Azure, then Resume` };
  finish(op);
}

/**
 * 'delete-unknown': Azure could not be read to list the box's parts (executor `tryInventory`), so nothing was sent:
 * a placeholder VM step, Cancel stays allowed, the box stays fenced, and the next automatic try is scheduled.
 */
function runUnknown(op: OpDoc, vm: MockVm): void {
  op.steps = [step('vm', vm.name, 'delete', {
    status: 'unknown', category: 'network',
    reason: 'Azure could not be read to list this box\'s parts, so nothing was deleted yet — Resume tries again',
  })];
  op.inventoried = false;
  op.autoRetry = { count: 1, nextAt: new Date(Date.now() + 12 * 60_000).toISOString(), stoppedReason: null };
  finish(op);
}

/**
 * 'delete-failed': the inventory finds Azure auto-delete settings (AC3), so the VM step fails and nothing runs:
 * every other unresolved step is `not-run`, the operation closes and the box's fence is released.
 */
function runCascadeRefusal(op: OpDoc, vm: MockVm, deps: LifecycleDeps): void {
  op.steps = inventory(op, vm, deps);
  op.inventoried = true;
  patch(op.steps[0], { status: 'failed', reason: 'this box has Azure auto-delete settings on its disks or network parts, which the app does not handle — nothing was deleted' });
  for (const s of op.steps.slice(1)) if (UNRESOLVED.has(s.status)) patch(s, { status: 'not-run' });
  finish(op);
}

/** A VM gone before its parts could be listed (executor `inventory`, `!vm`): only the app's records are settled. */
function runVmAlreadyGone(op: OpDoc, boxName: string, deps: LifecycleDeps): void {
  op.steps = [
    step('vm', boxName, 'delete', { status: 'removed', reason: 'the VM was already gone, so its disks, IP and network parts could not be listed — check the resource group in Azure' }),
    step('store-row', 'box record', 'store'), step('store-audit', 'activity log', 'store'),
  ];
  op.inventoried = true;
  runStores(op, deps);
  finish(op);
}

function newOp(vm: MockVm, dataDisks: DataDiskChoiceV1 | null): OpDoc {
  opSeq += 1;
  const now = new Date().toISOString();
  return {
    id: `op_mock-${opSeq.toString().padStart(4, '0')}`, boxId: vm.id, boxName: vm.name, state: 'running', open: true,
    acknowledged: false, seenAt: null, inventoried: false, choices: { dataDisks }, steps: [], createdAt: now, updatedAt: now,
    autoRetry: { count: 0, nextAt: null, stoppedReason: null },
  };
}

// ── DELETE /mt/vms/:id (mt-vmops.controller.ts `remove` → mt-vmops.service.ts `deleteVm`) ───────────────────────

/** Nest's ValidationPipe with forbidNonWhitelisted: every field the DTO does not declare is listed. */
const extraMessages = (b: Record<string, unknown>, allowed: string[]): string[] =>
  Object.keys(b).filter((k) => !allowed.includes(k)).map((k) => `property ${k} should not exist`);
/**
 * A query as Nest receives it: a repeated parameter is an ARRAY (and then fails a string/IsIn rule), never its last value
 * (review W6-R4-J2: `Object.fromEntries` made `state=wrong&state=kept` valid).
 */
function queryObject(query: URLSearchParams): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of new Set(query.keys())) {
    const all = query.getAll(k);
    out[k] = all.length > 1 ? all : all[0];
  }
  return out;
}
/** Nest's ValidationPipe body: every message in an array (the web joins them). */
const badRequest = (message: string[]): MockResult => ({ status: 400, body: { message, error: 'Bad Request', statusCode: 400 } });
const asObject = (body: unknown): Record<string, unknown> =>
  body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
/**
 * Nest's ValidationPipe (whitelist + forbidNonWhitelisted) over `@IsString() @MinLength(min) @MaxLength(max)` fields:
 * EVERY message, in class-validator's order — unknown properties first, then per field MaxLength, MinLength, IsString
 * (a non-string fails all three). Measured against the installed class-validator (review W6-J4); the body is Nest's
 * standard one, `{ message: string[], error: 'Bad Request', statusCode: 400 }`.
 */
function dtoCheck(b: Record<string, unknown>, fields: Array<{ key: string; min: number; max: number }>): MockResult | null {
  const messages = Object.keys(b).filter((k) => !fields.some((f) => f.key === k)).map((k) => `property ${k} should not exist`);
  for (const { key, min, max } of fields) {
    const v = b[key];
    const str = typeof v === 'string';
    if (!str || v.length > max) messages.push(`${key} must be shorter than or equal to ${max} characters`);
    if (!str || v.length < min) messages.push(`${key} must be longer than or equal to ${min} characters`);
    if (!str) messages.push(`${key} must be a string`);
  }
  return messages.length ? badRequest(messages) : null;
}

/**
 * Delete a box. org-admin only. A box still being provisioned → 409; a MOCK box ('/subscriptions/mock/…') → the row
 * goes, 204 (no cloud resource exists); a box with an open delete → that delete is RESUMED (the real deleteVm does
 * exactly this, it never starts a second one); otherwise a new journaled operation → 200 `BoxOperationV1`.
 */
export function deleteBox(vmId: string, body: unknown, deps: LifecycleDeps): MockResult {
  if (getRole() !== 'admin') return err(403, ORG_ADMIN_REQUIRED); // guard before pipe, as in Nest
  const b = asObject(body);
  // the pre-W6 deleteDisks / deletePublicIp fields are gone from the DTO; unknown fields and a bad value are listed together
  const raw = b.dataDisks ?? null;
  const messages = [...extraMessages(b, ['dataDisks']),
    ...(raw !== null && raw !== 'delete' && raw !== 'keep' ? ['dataDisks must be one of the following values: delete, keep'] : [])];
  if (messages.length) return badRequest(messages);
  const choice = raw as DataDiskChoiceV1 | null;
  const vm = db.vms.find((v) => v.id === vmId) as MockVm | undefined;
  if (!vm) return err(404, 'vm not found');
  if (vm.azureId.startsWith('pending:')) {
    return err(409, 'box is still being provisioned — wait for it to finish (it is auto-reaped if it stalls) before deleting');
  }
  if (vm.azureId.startsWith('/subscriptions/mock/')) {
    audit('delete', 'user:admin', 'requested: delete (mock box — mirror only, no live Azure)', { vmId });
    deps.forgetBox(vmId);
    return noContent();
  }
  const open = openOpFor(vmId);
  if (open) return resumeOp(open, deps);
  const sc = getScenario();
  if (sc === 'delete-busy') return err(409, 'this box is already being deleted — see Operations in progress and finished');
  if (!choice && disksFor(vmId).some((d) => d.role === 'data' && d.createdByApp === true)) {
    return err(400, 'choose what happens to the data disks first: delete them, or keep them for later use');
  }
  const op = newOp(vm, choice);
  ops.push(op);
  audit('delete', 'user:admin', `requested: delete (operation ${op.id}; data disks: ${choice ?? 'none to choose'})`, { vmId });
  if (sc === 'delete-unknown') runUnknown(op, vm);
  else if (sc === 'delete-failed') runCascadeRefusal(op, vm, deps);
  else if (sc === 'delete-partial') runPartial(op, vm, deps);
  else runToCompletion(op, vm, deps);
  return ok(toV1(op));
}

// ── mt/box-operations (box-operations.service.ts) ───────────────────────────────────────────────────────────────

/**
 * Resume: a new attempt over the recorded choices. In the mock Azure answers this time, so an operation whose parts
 * were never listed is inventoried and finished, and an unresolved or failed part is removed.
 */
function resumeOp(op: OpDoc, deps: LifecycleDeps): MockResult {
  // the server's order (review W6-J3-R2): the finished check first, then withDelete's registry
  if (!op.open || op.state === 'failed' || op.state === 'completed') return err(409, FINISHED_NOTHING_TO_RESUME);
  if (op.attemptAlive) return err(409, BUSY);
  const vm = db.vms.find((v) => v.id === op.boxId) as MockVm | undefined;
  if (!op.inventoried) {
    if (vm) runToCompletion(op, vm, deps);
    else runVmAlreadyGone(op, op.boxName, deps);
    return ok(toV1(op));
  }
  for (const s of op.steps) {
    // executor `runStep`: a failed or unresolved part is tried again; the retry is confirmed
    if (s.decision === 'delete' && (UNRESOLVED.has(s.status) || s.status === 'failed')) {
      patch(s, { status: 'removed', reason: null, category: null, uncertain: false });
    }
  }
  runStores(op, deps);
  finish(op);
  return ok(toV1(op));
}

/** Cancel: only while nothing may have reached Azure — the VM step planned, or unknown without a DELETE in flight. */
function cancelOp(op: OpDoc): MockResult {
  if (!op.open || op.state === 'failed' || op.state === 'completed') return err(409, FINISHED_NOTHING_TO_CANCEL);
  if (op.attemptAlive) return err(409, BUSY); // then withDelete's registry, before the cancellable check
  const vmStep = op.steps[0];
  const cancellable = !op.inventoried || vmStep?.status === 'planned' || (vmStep?.status === 'unknown' && !vmStep.uncertain);
  if (!cancellable) return err(409, 'Azure may already be deleting this VM, so the delete cannot be cancelled — use Resume to finish it');
  if (!db.vms.some((v) => v.id === op.boxId)) return err(409, 'the VM is no longer as this delete found it — use Resume to settle what happened');
  const cancelledVm: StepDoc = { ...(vmStep ?? step('vm', op.boxName, 'delete')), status: 'failed', reason: 'cancelled by you — nothing was deleted' };
  op.steps = [cancelledVm, ...op.steps.slice(1).map((s) => (UNRESOLVED.has(s.status) ? { ...s, status: 'not-run' as const } : s))];
  finish(op); // failed → closed, and the box's fence goes with it
  audit('delete-cancelled', 'user:admin', `operation ${op.id} cancelled before anything was deleted`, { vmId: op.boxId });
  return ok(toV1(op));
}

/** Acknowledge: the owner accepts the leftovers of a partly failed delete, once the app's own records are settled. */
function acknowledgeOp(op: OpDoc): MockResult {
  // the server's order (review W6-J3-R2): assertAcknowledgeable first, then withDelete's registry
  if (op.state !== 'partial-failed' || op.acknowledged) return err(409, 'only a partly failed delete can be acknowledged');
  if (!op.steps.filter((s) => s.decision === 'store').every((s) => s.status === 'done' || s.status === 'skipped')) {
    return err(409, 'the app has not finished updating its own records for this delete — use Resume first');
  }
  if (op.attemptAlive) return err(409, BUSY);
  op.acknowledged = true;
  op.open = false;
  op.updatedAt = new Date().toISOString();
  const left = op.steps.filter((s) => s.status === 'failed').map((s) => `${s.kind} ${s.name}`).join(', ');
  audit('delete-acknowledged', 'user:admin', `operation ${op.id}: leftovers accepted by the owner: ${left || 'none'}`, { vmId: op.boxId });
  return ok(toV1(op));
}

/** box-operations.repo.ts `listForView`: EVERY open operation, then the 50 newest unseen finished ones of the last 7 days. */
const FINISHED_VIEW_LIMIT = 50;
function listForView(): BoxOperationV1[] {
  const since = Date.now() - 7 * 86_400_000;
  const newestFirst = (a: OpDoc, b: OpDoc) => b.updatedAt.localeCompare(a.updatedAt);
  const all = visibleOps();
  const open = all.filter((o) => o.open).sort(newestFirst);
  const finished = all.filter((o) => !o.open && o.seenAt === null && Date.parse(o.updatedAt) >= since).sort(newestFirst).slice(0, FINISHED_VIEW_LIMIT);
  return [...open, ...finished].map(toV1);
}

function handleBoxOperations(method: string, path: string, deps: LifecycleDeps): MockResult | null {
  if (path === '/mt/box-operations' && method === 'GET') {
    if (getRole() !== 'admin') return err(403, ORG_ADMIN_REQUIRED);
    if (getScenario() === 'error') return err(500, 'Internal server error'); // the read failed: the UI must not read it as "none"
    return ok(listForView());
  }
  const m = /^\/mt\/box-operations\/([^/]+)(?:\/(resume|cancel|acknowledge|seen))?$/.exec(path);
  if (!m) return null;
  const [, rawId, action] = m;
  const isGet = !action && method === 'GET';
  if (!isGet && !(action && method === 'POST')) return null;
  if (getRole() !== 'admin') return err(403, ORG_ADMIN_REQUIRED);
  const id = decodeURIComponent(rawId);
  const op = visibleOps().find((o) => o.id === id);
  if (!op) return err(404, NO_SUCH_OPERATION);
  if (isGet) return ok(toV1(op));
  if (action === 'resume') return resumeOp(op, deps);
  if (action === 'cancel') return cancelOp(op);
  if (action === 'acknowledge') return acknowledgeOp(op);
  if (op.seenAt === null) op.seenAt = new Date().toISOString(); // markSeen matches only an unseen one; never bumps updatedAt
  return noContent();
}

// ── kept disks (kept-disks.service.ts) ──────────────────────────────────────────────────────────────────────────

const toKeptV1 = (k: KeptDoc): KeptDiskV1 => {
  const { pendingDeleteReads, scenario: _scenario, ...wire } = k;
  return { ...wire, zones: [...wire.zones], deleting: pendingDeleteReads !== null };
};

/** The org accounts' resource groups — the only place a disk id may point (the real `accountForDisk` scope). */
function inOrgScope(where: RegExpExecArray): boolean {
  if (where[1].toLowerCase() !== MOCK_SUBSCRIPTION_ID.toLowerCase()) return false;
  const rgs = new Set([...db.accounts.map((a) => a.id), ...db.vms.map((v) => v.accountId)].map((a) => resourceGroupOf(a).toLowerCase()));
  return rgs.has(where[2].toLowerCase());
}

type FoundDisk = { kind: 'kept'; doc: KeptDoc } | { kind: 'attached'; disk: MockDisk; vm: MockVm };
/** What Azure holds at this id: a kept (unattached) disk, or a disk attached to one of the org's boxes. */
function findDisk(id: string): FoundDisk | null {
  const key = id.toLowerCase();
  const doc = kept.find((k) => visible(k) && k.id.toLowerCase() === key);
  if (doc) return { kind: 'kept', doc };
  for (const vm of db.vms as MockVm[]) {
    const disk = disksFor(vm.id).find((d) => d.id.toLowerCase() === key);
    if (disk) return { kind: 'attached', disk, vm };
  }
  return null;
}

function keptView(): KeptDisksViewV1 {
  const sc = getScenario();
  const disks = kept.filter((k) => visible(k, sc))
    .sort((a, b) => a.accountId.localeCompare(b.accountId) || a.name.localeCompare(b.name))
    .map(toKeptV1);
  // 'kept-disks-edge': an account that cannot be read is LISTED as unavailable, never silently dropped
  const unavailable = sc === 'kept-disks-edge'
    ? [{ accountId: 'acc3', accountName: db.accounts.find((a) => a.id === 'acc3')?.name ?? 'personal', reason: SAFE_AUTH_FAILED }]
    : [];
  return { disks, unavailable };
}

function deleteKept(rawId: string, body: unknown): MockResult {
  const b = asObject(body);
  const invalid = dtoCheck(b, [{ key: 'confirmName', min: 1, max: 80 }, { key: 'instanceId', min: 1, max: 64 }]);
  if (invalid) return invalid;
  const confirmName = b.confirmName as string;
  const instanceId = b.instanceId as string;
  const id = decodeURIComponent(rawId);
  const where = DISK_ID_SHAPE.exec(id);
  if (!where) return err(400, 'the disk id must be a disk resource id');
  if (inHoldWorldScope(where)) { // the template world's kept disk (REQ-BOX-TEMPLATE T8): deleting it marks the templates that point at it `gone`
    const templated = templateDiskDelete(id, confirmName, instanceId);
    if (templated) return templated;
  }
  if (!inOrgScope(where)) return err(404, 'no such disk');
  const found = findDisk(id);
  if (!found) return err(404, 'no such disk');
  const name = found.kind === 'kept' ? found.doc.name : found.disk.name;
  if (confirmName !== name) return err(400, 'the typed name does not match the disk — nothing was deleted');
  const seenInstance = found.kind === 'kept' ? found.doc.instanceId : found.disk.instanceId ?? null;
  if (!seenInstance || seenInstance !== instanceId) {
    return err(409, 'this is not the disk you looked at (it was replaced by another of the same name) — nothing was deleted');
  }
  if (found.kind === 'attached') {
    return err(409, found.disk.createdByApp === false ? NOT_CREATED_BY_APP : 'this disk is attached to a box (or being attached) — it was not deleted');
  }
  let result: DeleteKeptDiskResultV1;
  if (getScenario() === 'kept-disk-not-deleted') {
    // Azure took the delete, then did NOT delete: the status read says `present` (a ZRS disk: present and attached)
    found.doc.afterAccept = (found.doc.sku ?? '').toUpperCase().endsWith('_ZRS') ? 'attached' : 'stays';
    result = { state: 'accepted', note: 'Azure accepted the delete but has not confirmed it yet — refresh in a minute to check.' };
  } else if (getScenario() === 'kept-disks-edge' || getScenario() === 'kept-disk-stuck') {
    // Azure took the delete but the wait broke off: never "deleted"; the status read then says `deleting` (twice, then
    // `gone`; or forever under 'kept-disk-stuck')
    if (found.doc.pendingDeleteReads === null) found.doc.pendingDeleteReads = getScenario() === 'kept-disk-stuck' ? Number.POSITIVE_INFINITY : 2;
    result = { state: 'accepted', note: 'Azure accepted the delete but has not confirmed it yet — refresh in a minute to check.' };
  } else {
    kept = kept.filter((k) => k !== found.doc);
    result = { state: 'deleted', note: 'Azure confirmed the disk is deleted; it no longer bills.' };
  }
  audit('kept-disk-deleted', 'user:admin', `${name} (${result.state})`, {});
  return ok(result);
}

/** `GET mt/disks/status`: Azure's word on THE instance a person deleted — gone / deleting / present (+ attachedTo). */
function keptStatus(query: URLSearchParams): MockResult {
  const q = queryObject(query);
  const invalid = dtoCheck(q, [{ key: 'id', min: 1, max: 400 }, { key: 'instanceId', min: 1, max: 64 }]);
  if (invalid) return invalid;
  const id = q.id as string;
  const instanceId = q.instanceId as string;
  const where = DISK_ID_SHAPE.exec(id);
  if (!where) return err(400, 'the disk id must be a disk resource id');
  if (!inOrgScope(where)) return err(404, 'no such disk');
  if (getScenario() === 'error') {
    // a read that fails is an HTTP error (the global filter's AzureOperationError → 502), never one of the states
    const message = `read the disk failed: ${SAFE_NETWORK}`;
    return { status: 502, body: { error: message, message, code: 'azure-network', category: 'network', step: 'read the disk' } };
  }
  const found = findDisk(id);
  if (!found) return ok({ state: 'gone', attachedTo: null } satisfies KeptDiskStatusV1);
  const seenInstance = found.kind === 'kept' ? found.doc.instanceId : found.disk.instanceId ?? null;
  // kept-disks.service.ts status (review W6-G1): a disk this org did not create is never described — only what the
  // requested instance's absence proves
  if (found.kind === 'attached' && found.disk.createdByApp === false) {
    if (seenInstance && seenInstance !== instanceId) return ok({ state: 'gone', attachedTo: null } satisfies KeptDiskStatusV1);
    return err(404, 'no such kept disk in this organization');
  }
  if (!seenInstance) return err(409, 'Azure did not report this disk\'s identity, so whether it was deleted cannot be told yet');
  if (seenInstance !== instanceId) return ok({ state: 'gone', attachedTo: null } satisfies KeptDiskStatusV1); // a new disk holds the id
  if (found.kind === 'kept' && found.doc.afterAccept === 'attached') {
    // someone attached it to a box of its region meanwhile (any box takes a ZRS disk): present AND attached
    const box = db.vms.find((v) => v.accountId === found.doc.accountId && v.region === found.doc.region) as MockVm | undefined;
    if (box) {
      moveKeptOnto(box, found.doc);
      return ok({ state: 'present', attachedTo: box.azureId } satisfies KeptDiskStatusV1);
    }
  }
  if (found.kind === 'kept' && found.doc.pendingDeleteReads !== null) {
    if (found.doc.pendingDeleteReads > 0) {
      found.doc.pendingDeleteReads -= 1;
      return ok({ state: 'deleting', attachedTo: null } satisfies KeptDiskStatusV1);
    }
    kept = kept.filter((k) => k !== found.doc); // Azure finished the delete
    return ok({ state: 'gone', attachedTo: null } satisfies KeptDiskStatusV1);
  }
  return ok({ state: 'present', attachedTo: found.kind === 'attached' ? found.vm.azureId : null } satisfies KeptDiskStatusV1);
}

function handleKeptDisks(method: string, path: string, query: URLSearchParams, body: unknown): MockResult | null {
  if (path === '/mt/disks' && method === 'GET') {
    if (getRole() !== 'admin') return err(403, ORG_ADMIN_REQUIRED);
    const q = queryObject(query);
    // every refusal at once, as the ValidationPipe lists them (review W6-J4-R2)
    const messages = [...extraMessages(q, ['state']), ...(q.state !== 'kept' ? ['state must be one of the following values: kept'] : [])];
    if (messages.length) return badRequest(messages);
    if (getScenario() === 'error') return err(500, 'Internal server error');
    return ok(keptView());
  }
  if (path === '/mt/disks/status' && method === 'GET') {
    if (getRole() !== 'admin') return err(403, ORG_ADMIN_REQUIRED);
    return keptStatus(query);
  }
  // REQ-BOX-TEMPLATE T6: the two ways out of a stuck hold. The server's order: role guard, DTO pipe, then the tenant scope, then the hold.
  const hold = /^\/mt\/disks\/([^/]+)\/holds\/(release|confirm-gone)$/.exec(path);
  if (hold && method === 'POST') {
    if (getRole() !== 'admin') return err(403, ORG_ADMIN_REQUIRED);
    const b = asObject(body);
    const invalid = dtoCheck(b, [{ key: 'instanceId', min: 1, max: 64 }]);
    if (invalid) return invalid;
    const id = decodeURIComponent(hold[1]);
    const where = DISK_ID_SHAPE.exec(id);
    if (!where) return err(400, 'the disk id must be a disk resource id');
    if (!inOrgScope(where) && !inHoldWorldScope(where)) return err(404, 'no such disk');
    return keptDiskHoldAction(hold[2] as 'release' | 'confirm-gone', id, b.instanceId as string);
  }
  const m = /^\/mt\/disks\/([^/]+)$/.exec(path);
  if (m && method === 'DELETE') {
    if (getRole() !== 'admin') return err(403, ORG_ADMIN_REQUIRED);
    return deleteKept(m[1], body);
  }
  return null;
}

/**
 * `POST mt/vms/:id/disks/attach-existing` after the role guard and the fence (handlers.ts). The server's order (review
 * W6-R4-J1): the DTO is validated BEFORE the box is looked up — a missing box with a bad body is a 400, not a 404.
 */
export function attachExistingDisk(vmId: string, body: unknown): MockResult {
  const b = asObject(body);
  const invalid = dtoCheck(b, [{ key: 'diskId', min: 1, max: 512 }]);
  if (invalid) return invalid;
  const vm = db.vms.find((v) => v.id === vmId) as MockVm | undefined;
  if (!vm) return err(404, 'vm not found'); // mt-vmops.service resolveLive
  const diskId = b.diskId as string;
  const where = DISK_ID_SHAPE.exec(diskId);
  if (!where) return err(400, 'diskId must be a disk resource id');
  if (where[1].toLowerCase() !== MOCK_SUBSCRIPTION_ID.toLowerCase() || where[2].toLowerCase() !== resourceGroupOf(vm.accountId).toLowerCase()) {
    return err(404, 'no such disk in this account\'s resource group');
  }
  const found = findDisk(diskId);
  if (!found) return err(404, 'no such disk');
  if (found.kind !== 'kept') return err(409, 'that disk is not a kept disk the app created, or it is attached');
  const d = found.doc;
  const fit = placementFits({ location: d.region, zones: d.zones, sku: d.sku }, { location: vm.region, zones: zonesOf(vm.id) });
  if (!fit.ok) return err(409, `that disk cannot be attached to this box: ${fit.reason}`);
  if (d.pendingDeleteReads !== null) {
    // Azure refuses to attach a disk it is deleting; the route surfaces the step's failure (surfacingRefusals → 502)
    const message = 'attach the kept disk failed: Azure operation failed';
    return { status: 502, body: { error: message, message, code: 'azure-unknown', category: 'unknown', step: 'attach the kept disk' } };
  }
  moveKeptOnto(vm, d);
  audit('disk-attached-existing', 'user:admin', `kept disk ${d.name}`, { vmId: vm.id });
  return noContent();
}

/** A kept disk becomes this box's data disk (it leaves the kept list; it keeps billing as the box's disk). */
function moveKeptOnto(vm: MockVm, d: KeptDoc): void {
  kept = kept.filter((k) => k !== d);
  const list = disksFor(vm.id);
  const lun = list.filter((x) => x.role === 'data').reduce((max, x) => Math.max(max, (x.lun ?? -1) + 1), 0);
  list.push({
    id: d.id, name: d.name, role: 'data', sizeGiB: d.sizeGiB ?? 0, sku: d.sku ?? 'unknown', lun, monthlyCost: d.monthlyCost, currency: d.currency ?? 'USD',
    encryption: 'platform', ephemeral: false, createdByApp: true, zones: [...d.zones], instanceId: d.instanceId ?? undefined,
  });
}

/**
 * A data disk detached and KEPT from a box (`POST mt/vms/:id/disks/detach` with deleteDisk false): an app-created disk
 * now lying unattached is a kept disk by the real list's own rule — with no recorded origin (only a Delete records one).
 */
export function keepDetachedDisk(vm: MockVm, d: MockDisk): void {
  if (d.role !== 'data' || d.createdByApp !== true || kept.some((k) => k.id.toLowerCase() === d.id.toLowerCase())) return;
  kept.push({
    id: d.id, name: d.name, instanceId: d.instanceId ?? null, accountId: vm.accountId, accountName: vm.accountName ?? vm.accountId,
    sizeGiB: d.sizeGiB, sku: d.sku, region: vm.region, zones: [...(d.zones ?? [])],
    monthlyCost: d.monthlyCost, currency: d.monthlyCost != null ? d.currency : null, fromBox: null, keptSince: null, pendingDeleteReads: null,
  });
}

/** Routes owned by this module; null = not ours (handlers.ts carries on). */
export function handleBoxLifecycle(method: string, path: string, query: URLSearchParams, body: unknown, deps: LifecycleDeps): MockResult | null {
  if (path === '/mt/box-operations' || path.startsWith('/mt/box-operations/')) return handleBoxOperations(method, path, deps);
  if (path === '/mt/disks' || path.startsWith('/mt/disks/')) return handleKeptDisks(method, path, query, body);
  return null;
}

// ── seed ────────────────────────────────────────────────────────────────────────────────────────────────────────

/** The steps of a finished, fully completed delete (seeds only): every part removed, the records settled. */
function completedSteps(boxName: string, opts: { publicIp: boolean; keptDisk?: string; osDisk?: string }): StepDoc[] {
  const done = (s: StepDoc): StepDoc => ({ ...s, status: s.decision === 'store' ? 'done' : s.decision === 'delete' ? 'removed' : s.status });
  return [
    step('vm', boxName, 'delete'), step('nic', `${boxName}-nic`, 'delete'),
    ...(opts.publicIp ? [step('public-ip', `${boxName}-ip`, 'delete')] : []),
    step('nsg', `${boxName}-nsg`, 'delete'), step('os-disk', opts.osDisk ?? `${boxName}-osdisk`, 'delete'),
    ...(opts.keptDisk ? [step('data-disk', opts.keptDisk, 'keep-by-choice', { reason: 'kept as you chose — it bills until you delete it' })] : []),
    step('store-row', 'box record', 'store'), step('store-audit', 'activity log', 'store'),
  ].map(done);
}

function finishedOp(id: string, boxId: string, boxName: string, minsAgo: number, extra: Partial<OpDoc> & { steps: StepDoc[] }): OpDoc {
  return {
    id, boxId, boxName, state: 'completed', open: false, acknowledged: false, seenAt: null, inventoried: true,
    choices: { dataDisks: null }, createdAt: isoAgo(minsAgo + 4), updatedAt: isoAgo(minsAgo),
    autoRetry: { count: 0, nextAt: null, stoppedReason: null }, ...extra,
  };
}

function seed(): void {
  ops = [];
  kept = [];
  opSeq = 0;
  // (1) A finished, unseen delete of a box that no longer exists — the card has something by default, and its row
  //     carries its own name and parts without the box. It KEPT its data disk, which is kept disk (a) below.
  const oldCiAt = 60 * 26;
  ops.push(finishedOp('op_seed-old-ci', 'vm-gone-old-ci', 'spot-old-ci', oldCiAt, {
    choices: { dataDisks: 'keep' }, steps: completedSteps('spot-old-ci', { publicIp: true, keptDisk: 'spot-old-ci-data-0' }),
  }));
  // (2) An older delete the owner has already seen: not listed, but its id resolves (kept disk (c) names it).
  ops.push(finishedOp('op_seed-gpu-trial', 'vm-gone-gpu-trial', 'spot-gpu-trial', 60 * 24 * 12, {
    choices: { dataDisks: 'keep' }, seenAt: isoAgo(60 * 24 * 11),
    steps: completedSteps('spot-gpu-trial', { publicIp: false, keptDisk: 'gpu-scratch-z1' }),
  }));

  // 'box-ops-many': 55 unseen finished results (the card shows the 50 newest) plus ONE open delete older than 7 days
  // for a box that still exists (vm2) — only the "every open operation" rule finds it for the box page.
  for (let i = 1; i <= 55; i++) {
    const n = i.toString().padStart(2, '0');
    ops.push(finishedOp(`op_many-${n}`, `vm-gone-retired-${n}`, `retired-box-${n}`, i * 100, {
      scenario: 'box-ops-many', steps: completedSteps(`retired-box-${n}`, { publicIp: false }),
    }));
  }
  const vm2 = db.vms.find((v) => v.id === 'vm2');
  if (vm2) {
    // a DELETE of the VM went out and was never confirmed (uncertain): Resume only — Cancel could race Azure
    const steps = completedSteps(vm2.name, { publicIp: true, osDisk: `${vm2.id}-osdisk` }).map((s): StepDoc =>
      s.kind === 'vm' ? { ...s, status: 'unknown', category: 'network', uncertain: true }
        : { ...s, status: s.decision === 'delete' || s.decision === 'store' ? 'planned' : s.status });
    ops.push({
      id: 'op_many-open', boxId: vm2.id, boxName: vm2.name, state: 'unknown', open: true, acknowledged: false, seenAt: null,
      inventoried: true, choices: { dataDisks: null }, steps, createdAt: isoAgo(60 * 24 * 9), updatedAt: isoAgo(60 * 24 * 8),
      autoRetry: { count: 6, nextAt: null, stoppedReason: 'stopped after 6 automatic tries — use Resume, Cancel or Acknowledge' },
      scenario: 'box-ops-many',
    });
  }

  // 'box-ops-finished': FINISHED results only — one of every outcome the card's filter separates (REQ-BOXOPS-VIEW). No
  // delete is open, so the default view (In progress) shows the one-line "No deletion in progress" state and the
  // boxes table is back near the top. Shapes are the executor's: a cancelled / refused delete leaves the VM step
  // `failed` and every unresolved step `not-run`; a replacement found after the delete was accepted leaves the VM
  // step `skipped`. (op_seed-old-ci, in every scenario, is the "Deleted · check parts" row: it kept a data disk.)
  const fin = (id: string, name: string, minsAgo: number, extra: Partial<OpDoc> & { steps: StepDoc[] }): OpDoc =>
    finishedOp(id, `vm-gone-${name}`, name, minsAgo, { scenario: 'box-ops-finished', ...extra });
  /** The VM step ended `failed`/`skipped`; every other step was never reached (executor: `not-run`, the app's records too). */
  const failedVm = (name: string, reason: string, status: 'failed' | 'skipped' = 'failed'): StepDoc[] => {
    const [vmStep, ...rest] = completedSteps(name, { publicIp: false });
    return [{ ...vmStep, status, reason }, ...rest.map((x): StepDoc => ({ ...x, status: 'not-run' }))];
  };
  ops.push(
    // Deleted — every recorded part removed
    fin('op_fin-deleted', 'spot-clean-delete', 25, { steps: completedSteps('spot-clean-delete', { publicIp: true }) }),
    // Deleted — the VM was already gone when checked, so its parts could not be listed
    fin('op_fin-gone', 'spot-already-gone', 40, {
      steps: [
        step('vm', 'spot-already-gone', 'delete', { status: 'removed', reason: 'the VM was already gone, so its disks, IP and network parts could not be listed — check the resource group in Azure' }),
        { ...step('store-row', 'box record', 'store'), status: 'done' }, { ...step('store-audit', 'activity log', 'store'), status: 'done' },
      ],
    }),
    // Deleted · check parts — the VM went, the network card was refused, the owner accepted the leftovers
    fin('op_fin-parts-left', 'spot-parts-left', 55, {
      state: 'partial-failed', acknowledged: true,
      steps: completedSteps('spot-parts-left', { publicIp: true }).map((x): StepDoc =>
        x.kind === 'nic' ? { ...x, status: 'failed', category: 'forbidden', reason: `delete the nic failed: ${SAFE_FORBIDDEN}` }
          : x.kind === 'public-ip' || x.kind === 'nsg' ? { ...x, status: 'failed', reason: 'not tried: the network card it is attached to was not removed' } : x),
    }),
    // Delete failed — cancelled by the owner before anything was sent
    fin('op_fin-cancelled', 'spot-cancelled', 70, {
      state: 'failed', steps: failedVm('spot-cancelled', 'cancelled by you — nothing was deleted'),
    }),
    // Delete failed — the app's safety check refused (Azure auto-delete settings), nothing was sent
    fin('op_fin-refused', 'spot-refused', 85, {
      state: 'failed', steps: failedVm('spot-refused', 'this box has Azure auto-delete settings on its disks or network parts, which the app does not handle — nothing was deleted'),
    }),
    // Not confirmed — a resource of the same name replaced the box after the delete was accepted
    fin('op_fin-replaced', 'spot-replaced', 100, {
      state: 'failed', steps: failedVm('spot-replaced', 'it was replaced by another resource of the same name since the delete started — not deleted', 'skipped'),
    }),
    // Not confirmed — synthetic, legacy shape: a record that lists no machine step at all (only the app's own records).
    // A real executor run ends `failed` with no VM step, so the seed says `failed` too.
    fin('op_fin-no-vm', 'spot-no-vm-step', 115, {
      state: 'failed', steps: [{ ...step('store-row', 'box record', 'store'), status: 'done' }, { ...step('store-audit', 'activity log', 'store'), status: 'done' }],
    }),
  );

  // 'delete-running': a delete of vm1 that an attempt is running RIGHT NOW (sent, waiting for Azure) — no action allowed
  const vm1 = db.vms.find((v) => v.id === 'vm1');
  if (vm1) {
    const steps = completedSteps(vm1.name, { publicIp: true, osDisk: `${vm1.id}-osdisk` }).map((s): StepDoc =>
      s.kind === 'vm' ? { ...s, status: 'sent', uncertain: false } : { ...s, status: 'planned' });
    ops.push({
      id: 'op_running', boxId: vm1.id, boxName: vm1.name, state: 'running', open: true, acknowledged: false, seenAt: null,
      inventoried: true, choices: { dataDisks: 'keep' }, steps, createdAt: isoAgo(2), updatedAt: isoAgo(1),
      autoRetry: { count: 0, nextAt: null, stoppedReason: null }, scenario: 'delete-running', attemptAlive: true,
    });
  }
  // …and a second one whose box ROW the attempt already removed while it finishes its bookkeeping (the executor removes
  // the row before the audit step): still refused as running — the registry needs no row (review W6-R6-J1)
  ops.push({
    id: 'op_running-rowless', boxId: 'vm-gone-tear-down', boxName: 'spot-tear-down', state: 'running', open: true, acknowledged: false,
    seenAt: null, inventoried: true, choices: { dataDisks: 'delete' },
    steps: completedSteps('spot-tear-down', { publicIp: false }).map((s): StepDoc => (s.kind === 'store-audit' ? { ...s, status: 'planned' } : s)),
    createdAt: isoAgo(3), updatedAt: isoAgo(1), autoRetry: { count: 0, nextAt: null, stoppedReason: null }, scenario: 'delete-running', attemptAlive: true,
  });

  // Kept disks. (a) regional LRS in eastus of orion-dev — fits vm1/vm2 (same account, region, regional);
  // (b) ZRS in westeurope of adl-sandbox — fits ANY box of that region, zonal vm4 included; its price is unknown and its
  //     origin was not recorded; (c) zonal LRS in westeurope zone 1 — no box is in zone 1, so nothing can take it.
  const acct = (id: string) => db.accounts.find((a) => a.id === id)?.name ?? id;
  kept.push(
    { id: diskArmId('acc1', 'spot-old-ci-data-0'), name: 'spot-old-ci-data-0', instanceId: newInstanceId(), accountId: 'acc1', accountName: acct('acc1'),
      sizeGiB: 128, sku: 'StandardSSD_LRS', region: 'eastus', zones: [], monthlyCost: diskCost(128, 'StandardSSD_LRS'), currency: 'USD',
      fromBox: { name: 'spot-old-ci', operationId: 'op_seed-old-ci' }, keptSince: isoAgo(oldCiAt), pendingDeleteReads: null },
    { id: diskArmId('acc2', 'adl-datasets-zrs'), name: 'adl-datasets-zrs', instanceId: newInstanceId(), accountId: 'acc2', accountName: acct('acc2'),
      sizeGiB: 256, sku: 'Premium_ZRS', region: 'westeurope', zones: [], monthlyCost: null, currency: null,
      fromBox: null, keptSince: null, pendingDeleteReads: null },
    { id: diskArmId('acc2', 'gpu-scratch-z1'), name: 'gpu-scratch-z1', instanceId: newInstanceId(), accountId: 'acc2', accountName: acct('acc2'),
      sizeGiB: 512, sku: 'Premium_LRS', region: 'westeurope', zones: ['1'], monthlyCost: diskCost(512, 'Premium_LRS'), currency: 'USD',
      fromBox: { name: 'spot-gpu-trial', operationId: 'op_seed-gpu-trial' }, keptSince: isoAgo(60 * 24 * 12), pendingDeleteReads: null },
    // 'kept-disks-edge' only: a disk Azure reported WITHOUT its instance id — it can only be listed, never deleted here
    { id: diskArmId('acc2', 'adl-imported-noid'), name: 'adl-imported-noid', instanceId: null, accountId: 'acc2', accountName: acct('acc2'),
      sizeGiB: 32, sku: 'Standard_LRS', region: 'eastus', zones: [], monthlyCost: diskCost(32, 'Standard_LRS'), currency: 'USD',
      fromBox: null, keptSince: null, pendingDeleteReads: null, scenario: 'kept-disks-edge' },
  );
}

/** Re-seed the operations and kept disks (resetMockState). Call AFTER resetDb, so the seeded box ids exist. */
export function resetBoxLifecycle(): void {
  seed();
}

seed();
