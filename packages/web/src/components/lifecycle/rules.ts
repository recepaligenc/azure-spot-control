import {
  isOpen, opGroup, placementFits,
  type BoxOperationGroupV1, type BoxOperationStepV1, type BoxOperationV1, type KeptDiskV1, type VmDisk,
} from '@idlezero/contracts';
import type { MtVm } from '../../api';
import { formatMoney } from '../../lib/money';

/**
 * PURE rules for the box-lifecycle screens (LIFE-1 W6, design/BOX-LIFECYCLE-UI.md). The cards, the dialogs and the
 * tests read the same answers from here, so a wording or eligibility change reaches every screen at once.
 */

/** A box created in demo mode: there is no Azure VM behind it, so Delete only removes the record. */
export const isMockBox = (vm: Pick<MtVm, 'azureId'>): boolean => (vm.azureId ?? '').startsWith('/subscriptions/mock/');

/**
 * Still unresolved on the server (`open`): the SAME function the server uses, from the shared contracts
 * (REQ-BOXOPS-VIEW plan §2): running or unknown whatever the acknowledgement, or partly failed and not accepted.
 */
export function isOpenOp(op: Pick<BoxOperationV1, 'state' | 'acknowledged'>): boolean {
  return isOpen(op.state, op.acknowledged);
}

/** An open operation with no action allowed is one an attempt is running right now (the server's registry). */
export function isRunningNow(op: BoxOperationV1): boolean {
  return isOpenOp(op) && !op.allowed.resume && !op.allowed.cancel && !op.allowed.acknowledge;
}

// ── one classification, one presentation (REQ-BOXOPS-VIEW plan §2, §2a, §2b) ─────────────────────────────────────

/** What THIS delete operation did — not whether a machine of that name exists today (`opGroup`, shared contracts). */
export type OpGroup = BoxOperationGroupV1;

export interface OpBadge { label: string; color: string }
/** Tone of the result box: the badge hue of the group (amber = Mantine `yellow`). */
export type OpTone = 'blue' | 'gray' | 'yellow' | 'red' | 'orange';

const vmStep = (op: BoxOperationV1): BoxOperationStepV1 | undefined => op.steps.find((s) => s.kind === 'vm');

/**
 * The parts a person cares about: every step that is an Azure resource. The app's own bookkeeping steps
 * (`decision: 'store'`, status `done`) are never parts (plan §2a).
 */
export const azureParts = (op: BoxOperationV1): BoxOperationStepV1[] =>
  op.steps.filter((s) => s.decision !== 'store' && s.status !== 'done');

/**
 * PARTS-NOT-REMOVED (plan §2) — the ONE predicate behind the amber badge, the summary and the tests: some step has
 * `kind ≠ 'vm'`, `decision ≠ 'store'` and `status ≠ 'removed'`.
 */
const isPartNotRemoved = (s: BoxOperationStepV1): boolean =>
  s.kind !== 'vm' && s.decision !== 'store' && s.status !== 'removed' && s.status !== 'done'; // `done` is bookkeeping, never a part (§2a)
export const partsNotRemoved = (op: BoxOperationV1): BoxOperationStepV1[] => op.steps.filter(isPartNotRemoved);

export const PART_KIND_LABEL: Record<BoxOperationStepV1['kind'], string> = {
  vm: 'Virtual machine', nic: 'Network card', 'public-ip': 'Public IP', nsg: 'Network security group',
  'os-disk': 'System disk', 'data-disk': 'Data disk', 'store-row': 'App record', 'store-audit': 'App audit row',
};

/**
 * What a step's STATUS proves about its part, in neutral words (plan §2a). Never the recorded reason, never a claim
 * that the part still exists or still bills.
 */
export function partLabel(op: Pick<BoxOperationV1, 'choices'>, s: Pick<BoxOperationStepV1, 'kind' | 'status' | 'decision'>): string {
  switch (s.status) {
    case 'removed': return 'removed';
    case 'kept':
      return s.kind === 'data-disk' && s.decision === 'keep-by-choice' && op.choices.dataDisks === 'keep'
        ? 'kept — you chose to keep data disks' : 'kept at deletion';
    case 'skipped': return 'removal by this delete not confirmed';
    case 'failed': return 'delete failed — removal not confirmed';
    case 'done': return 'done'; // a bookkeeping step: never listed as a part (azureParts)
    default: return 'not confirmed'; // unknown, sent, sending, planned, not-run
  }
}

export interface PartView {
  step: BoxOperationStepV1;
  kindLabel: string;
  name: string;
  /** §2a wording for the step's status. */
  label: string;
  /** The Details table's "Per month" cell: no price from the delete record is ever shown (LIVE-F4). */
  perMonth: string;
  /** The text the server recorded at deletion — shown ONLY in the Details column "Recorded at deletion". */
  recorded: string | null;
}

const isKeptDataDisk = (s: BoxOperationStepV1): boolean => s.kind === 'data-disk' && s.status === 'kept';

function partView(op: BoxOperationV1, s: BoxOperationStepV1): PartView {
  return {
    step: s, kindLabel: PART_KIND_LABEL[s.kind], name: s.name, label: partLabel(op, s),
    perMonth: s.status === 'removed' ? '—' : isKeptDataDisk(s) ? SEE_KEPT_DISKS : 'check in Azure',
    recorded: s.reason ?? null,
  };
}
/** "Data disk web-eu-data-0 — kept at deletion" */
export const partPhrase = (p: PartView): string => `${p.kindLabel} ${p.name} — ${p.label}`;

export interface OpPresentation {
  group: OpGroup;
  badge: OpBadge;
  tone: OpTone;
  heading: string;
  /** The one summary line (a few sentences at most), built from steps only — never the server's `summary`. */
  summary: string;
  /** Only while the operation is OPEN: the app's own records are not settled yet. */
  bookkeepingLine: string | null;
  /** Every Azure part, in recorded order (the Details table). */
  parts: PartView[];
  /** The parts not removed (what the summary names; the result's part list). */
  notRemoved: PartView[];
}

export const BOOKKEEPING_LINE = 'The app has not finished updating its own records for this delete.';
export const PARTS_NOT_LISTED = "The app has not listed this box's parts yet.";

/** The link text for a data disk kept at deletion (plan §2a/§2b); the views render it as a link to the Kept disks card. */
export const SEE_KEPT_DISKS = 'see Kept disks';
/** The §2b sentence, exactly; the views render its `SEE_KEPT_DISKS` part as a link and keep the text unchanged. */
export const KEPT_DISKS_LEAD = 'Kept data disks: ';
export const KEPT_DISKS_SENTENCE = `${KEPT_DISKS_LEAD}${SEE_KEPT_DISKS}.`;
/** The Kept disks card's anchor id and its heading's id (the link's target and the focus it moves to). */
export const KEPT_DISKS_ANCHOR = 'kept-disks';
export const KEPT_DISKS_HEADING_ID = 'kept-disks-heading';
/** What the Kept disks card says when a "see Kept disks" link led there but the list is empty. */
export const KEPT_DISKS_EMPTY_LINE = 'No kept disks right now. A disk that was kept at deletion may since have been attached to a box or deleted.';
const BOOKKEEPING_OPEN = new Set(['planned', 'sending', 'sent', 'unknown', 'failed']);

/**
 * EVERYTHING a person reads about a delete operation: badge, tone, heading, summary line, bookkeeping line and part
 * list (plan §2b). Pure; used by the Box operations card, the delete result and the box page's unfinished-delete
 * view. The server's `summary` is rendered nowhere; a step's recorded `reason` only in the Details table.
 */
export function opPresentation(op: BoxOperationV1): OpPresentation {
  const group = opGroup(op);
  const running = group === 'in-progress' && isRunningNow(op);
  const parts = azureParts(op).map((s) => partView(op, s));
  const m = parts.length;
  const n = parts.filter((p) => p.step.status === 'removed').length;
  const notRemoved = parts.filter((p) => p.step.status !== 'removed');
  const counted = `${n} of ${m} recorded parts removed`;
  const countSentence = m === 0 ? PARTS_NOT_LISTED : `${counted}.`;
  const names = (ps: PartView[]) => ps.map(partPhrase).join(', ');
  const vm = vmStep(op);
  const box = op.boxName;

  let badge: OpBadge; let tone: OpTone; let heading: string; let summary: string;
  if (group === 'in-progress') {
    tone = 'blue';
    if (running) {
      badge = { label: 'Running', color: 'blue' };
      heading = `Deleting ${box} in Azure…`;
      summary = m === 0 ? PARTS_NOT_LISTED : `${counted} so far`;
    } else {
      badge = { label: op.state === 'partial-failed' ? 'Partly failed' : 'Not finished', color: 'orange' };
      heading = `Deleting ${box} is not finished`;
      summary = m === 0 ? PARTS_NOT_LISTED
        : `${counted}.${notRemoved.length ? ` Removal not confirmed for: ${names(notRemoved)}` : ''}`;
    }
  } else if (group === 'deleted') {
    const left = partsNotRemoved(op).map((s) => partView(op, s));
    if (left.length === 0) {
      badge = { label: 'Deleted', color: 'gray' }; tone = 'gray';
      heading = `${box} is deleted`;
      summary = `All ${m} recorded parts were removed.`;
    } else {
      badge = { label: 'Deleted · check parts', color: 'yellow' }; tone = 'yellow';
      heading = `${box} is deleted — check parts`;
      summary = [
        `The machine was removed. Removal not confirmed for: ${names(left)}.`,
        left.some((p) => isKeptDataDisk(p.step)) ? KEPT_DISKS_SENTENCE : null,
        left.some((p) => !isKeptDataDisk(p.step)) ? 'Check those in Azure.' : null,
      ].filter((x): x is string => !!x).join(' ');
    }
  } else if (vm?.status === 'failed') {
    badge = { label: 'Delete failed', color: 'red' }; tone = 'red';
    heading = `Deleting ${box} failed`;
    summary = `Whether the machine is gone is not confirmed. ${countSentence}`;
  } else {
    badge = { label: 'Not confirmed', color: 'orange' }; tone = 'orange';
    heading = `${box}: result not confirmed`;
    summary = `${vm ? 'Removal of the machine by this delete is not confirmed.' : 'No record of the machine step.'} ${countSentence}`;
  }
  const bookkeepingLine = group === 'in-progress'
    && op.steps.some((s) => s.decision === 'store' && BOOKKEEPING_OPEN.has(s.status)) ? BOOKKEEPING_LINE : null;
  return { group, badge, tone, heading, summary, bookkeepingLine, parts, notRemoved };
}

/** The badge of a row (plan §2): today's three while in progress, then Deleted / Deleted · check parts / Delete failed / Not confirmed. */
export const opBadge = (op: BoxOperationV1): OpBadge => opPresentation(op).badge;

// ── the filter (plan §3: filter = the group, one choice; sort = last update newest first, tie-break by id) ──────────

export type OpView = 'in-progress' | 'deleted' | 'not-deleted' | 'all';
export const OP_VIEWS: ReadonlyArray<{ value: OpView; label: string }> = [
  { value: 'in-progress', label: 'In progress' }, { value: 'deleted', label: 'Deleted' },
  { value: 'not-deleted', label: 'Not deleted or uncertain' }, { value: 'all', label: 'All' },
];
export const DEFAULT_OP_VIEW: OpView = 'in-progress';

const updatedMs = (op: BoxOperationV1): number => { const t = Date.parse(op.updatedAt); return Number.isFinite(t) ? t : 0; };
const newestFirst = (a: BoxOperationV1, b: BoxOperationV1): number => updatedMs(b) - updatedMs(a) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** The rows of one view, in order. In `all`, the in-progress rows come first (the server's own merge), then the rest. */
export function opsInView(ops: readonly BoxOperationV1[], view: OpView): BoxOperationV1[] {
  const sorted = [...ops].sort(newestFirst);
  if (view === 'all') return [...sorted.filter((o) => opGroup(o) === 'in-progress'), ...sorted.filter((o) => opGroup(o) !== 'in-progress')];
  return sorted.filter((o) => opGroup(o) === view);
}

/** "Next automatic try in 12 min (try 2 of 6)" / "Automatic retries stopped: …" / null when nothing to say. */
export function retryLine(op: BoxOperationV1, now = Date.now(), maxTries = 6): string | null {
  if (!isOpenOp(op)) return null;
  if (op.autoRetry.stoppedReason) return `Automatic retries stopped: ${op.autoRetry.stoppedReason}`;
  if (!op.autoRetry.nextAt) return null;
  const at = new Date(op.autoRetry.nextAt).getTime();
  if (Number.isNaN(at)) return null;
  const min = Math.max(0, Math.round((at - now) / 60_000));
  const when = min < 1 ? 'in under a minute' : `in ${min} min`;
  return `Next automatic try ${when} (try ${op.autoRetry.count + 1} of ${maxTries})`;
}

export const LOCKED_LINE = 'The box stays locked until this finishes; it may still be running and billing.';

/**
 * A group's monthly cost, never $0 for an unknown price: "about $X per month", "at least $X per month (some prices
 * unknown)" or "cost unknown". Several currencies are listed side by side, never summed.
 */
export function groupCost(items: ReadonlyArray<{ monthlyCost: number | null | undefined; currency?: string | null }>): string {
  if (items.length === 0) return '';
  const known = new Map<string, number>();
  let unknown = 0;
  for (const i of items) {
    if (typeof i.monthlyCost !== 'number' || !Number.isFinite(i.monthlyCost)) { unknown += 1; continue; }
    const c = i.currency || 'USD';
    known.set(c, (known.get(c) ?? 0) + i.monthlyCost);
  }
  if (known.size === 0) return 'cost unknown';
  const sum = [...known].map(([c, n]) => formatMoney(n, c)).join(' + ');
  return unknown ? `at least ${sum} per month (some prices unknown)` : `about ${sum} per month`;
}

const isZrs = (sku: string | null | undefined) => (sku ?? '').toUpperCase().endsWith('_ZRS');
/** A zonal, locally redundant disk: only a box in its zone can take it, and new boxes are created without a zone. */
export const isZonalLrs = (d: { sku: string | null | undefined; zones?: string[] | null }) => (d.zones ?? []).length > 0 && !isZrs(d.sku);

/** What keeping this data disk makes possible, decided before the person confirms (design §1 step 3). */
export function reuseNote(d: Pick<VmDisk, 'sku' | 'zones'>, region: string): string {
  if (isZonalLrs(d)) {
    return `It is in zone ${(d.zones ?? []).join(', ')}: only a box in that zone can take it, and new boxes are created without a zone — keeping it may only keep its data, not make it reusable.`;
  }
  return `It can be attached to an existing box of this account in ${region}, or to a new box.`;
}

/** Why this kept disk cannot be attached or reused right now, or null. Delete has its own rule (identity only). */
export function keptDiskAttachBlock(d: KeptDiskV1): string | null {
  if (d.deleting) return 'Azure is deleting this disk';
  if (!d.instanceId) return 'Azure did not report this disk’s identity — refresh';
  if (!d.region) return 'Azure did not report this disk’s region — it can only be deleted here';
  if (d.sizeGiB == null) return 'Azure did not report this disk’s size — it can only be deleted here';
  return null;
}

export const NO_IDENTITY = 'Azure did not report this disk’s identity — refresh';

/** Can this existing box take this kept disk? The SAME placement rule the server applies (placementFits). */
export function boxTakesDisk(d: KeptDiskV1, box: MtVm): { ok: true } | { ok: false; reason: string } {
  if (isMockBox(box)) return { ok: false, reason: 'a demo box has no Azure VM to attach to' };
  if (box.accountId !== d.accountId) return { ok: false, reason: 'another Azure account' };
  if (box.deleting) return { ok: false, reason: 'this box is being deleted' };
  if (!box.zones) return { ok: false, reason: 'this box’s zone is not known yet — try again shortly' };
  return placementFits({ location: d.region, zones: d.zones, sku: d.sku }, { location: box.region, zones: box.zones });
}

/**
 * Could a NEW box (created regional, in `region`) take this kept disk, identity aside? The wizard lists such a disk —
 * one without an instance id DISABLED with the reason — and submits only one that also has its identity.
 */
export function newBoxFits(d: KeptDiskV1, region: string): boolean {
  return !d.deleting && !!d.region && d.sizeGiB != null
    && placementFits({ location: d.region, zones: d.zones, sku: d.sku }, { location: region, zones: [] }).ok;
}

/** The attach list's empty state, by what is actually possible for this disk (design §3). */
export function attachEmptyMessage(d: KeptDiskV1): string {
  if (isZonalLrs(d)) {
    return `Only a box in zone ${d.zones.join(', ')} of ${d.region} can take this disk, and there is none. New boxes are created without a zone, so this disk cannot be reused right now — delete it if you no longer need it.`;
  }
  return `No box of ${d.accountName} in ${d.region} can take this disk — create a new box with it (Create box → Kept disk).`;
}

/** The last segment of an ARM id (the VM's name), for "It is now attached to the VM <name>". */
export const armName = (id: string | null | undefined): string => (id ?? '').split('/').filter(Boolean).pop() ?? '';
