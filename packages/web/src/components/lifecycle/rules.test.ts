import { beforeEach, describe, expect, it } from 'vitest';
import { handle, resetMockState, setRole, setScenario } from '@idlezero/web-mock';
import { isOpen, opGroup, type BoxOperationStateV1, type BoxOperationStepKindV1, type BoxOperationStepStatusV1, type BoxOperationStepV1, type BoxOperationV1, type KeptDiskV1 } from '@idlezero/contracts';
import type { MtVm } from '../../api';
import {
  attachEmptyMessage, boxTakesDisk, groupCost, isOpenOp, isRunningNow, keptDiskAttachBlock, newBoxFits, opBadge, opPresentation, opsInView,
  partLabel, partsNotRemoved, retryLine, reuseNote, BOOKKEEPING_LINE, PARTS_NOT_LISTED,
} from './rules';

const op = (over: Partial<BoxOperationV1> = {}): BoxOperationV1 => ({
  id: 'op_1', kind: 'delete', boxId: 'v1', boxName: 'web-eu', state: 'unknown', choices: { dataDisks: null }, steps: [],
  createdAt: '2026-10-07T10:00:00Z', updatedAt: '2026-10-07T10:00:00Z', acknowledged: false, seenAt: null,
  autoRetry: { count: 0, nextAt: null, stoppedReason: null }, allowed: { resume: true, cancel: false, acknowledge: false }, summary: 's', ...over,
});
const disk = (over: Partial<KeptDiskV1> = {}): KeptDiskV1 => ({
  id: '/subscriptions/s/resourceGroups/rg/providers/Microsoft.Compute/disks/d1', name: 'd1', instanceId: 'u1', accountId: 'ac1',
  accountName: 'acme', sizeGiB: 64, sku: 'StandardSSD_LRS', region: 'eastus', zones: [], monthlyCost: 4.8, currency: 'USD',
  fromBox: null, keptSince: null, deleting: false, ...over,
});
const box = (over: Partial<MtVm> = {}): MtVm => ({
  id: 'v1', azureId: '/subscriptions/s/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/b1', accountId: 'ac1', name: 'b1',
  region: 'eastus', size: 'F8', priority: 'spot', powerState: 'running', desiredState: 'running', project: null, zones: [], ...over,
});

describe('operation state (LIFE-1 W6 — the UI shows exactly what the server allows)', () => {
  it('open = running / unknown / partly failed and not acknowledged; running now = open with no action allowed', () => {
    expect(isOpenOp(op())).toBe(true);
    expect(isOpenOp(op({ state: 'partial-failed', acknowledged: true }))).toBe(false);
    expect(isOpenOp(op({ state: 'completed' }))).toBe(false);
    expect(isRunningNow(op({ allowed: { resume: false, cancel: false, acknowledge: false } }))).toBe(true);
    expect(isRunningNow(op())).toBe(false);
  });
  it('R2-02: an ACKNOWLEDGED running / unknown operation stays in progress (the server\'s rule), a partly failed one does not', () => {
    const none = { resume: false, cancel: false, acknowledge: false };
    expect(isOpenOp(op({ state: 'running', acknowledged: true }))).toBe(true);
    expect(isOpenOp(op({ state: 'unknown', acknowledged: true }))).toBe(true);
    expect(isOpenOp(op({ state: 'partial-failed', acknowledged: true }))).toBe(false);
    expect(opGroup(op({ state: 'running', acknowledged: true, allowed: none }))).toBe('in-progress');
    expect(opBadge(op({ state: 'running', acknowledged: true, allowed: none })).label).toBe('Running');
    expect(opBadge(op({ state: 'unknown', acknowledged: true })).label).toBe('Not finished');
  });
  it('the retry line: next try with its number, a stop with its reason, nothing for a finished one', () => {
    const now = Date.parse('2026-10-07T10:00:00Z');
    expect(retryLine(op({ autoRetry: { count: 1, nextAt: '2026-10-07T10:12:00Z', stoppedReason: null } }), now)).toBe('Next automatic try in 12 min (try 2 of 6)');
    expect(retryLine(op({ autoRetry: { count: 6, nextAt: null, stoppedReason: 'stopped after 6 automatic tries' } }), now)).toBe('Automatic retries stopped: stopped after 6 automatic tries');
    expect(retryLine(op({ state: 'completed', autoRetry: { count: 1, nextAt: '2026-10-07T10:12:00Z', stoppedReason: null } }), now)).toBeNull();
  });
});

describe('cost honesty — an unknown price is never $0', () => {
  it('about / at least / unknown, per currency', () => {
    expect(groupCost([{ monthlyCost: 4.8, currency: 'USD' }, { monthlyCost: 1.2, currency: 'USD' }])).toBe('about $6.00 per month');
    expect(groupCost([{ monthlyCost: 4.8, currency: 'USD' }, { monthlyCost: null }])).toBe('at least $4.80 per month (some prices unknown)');
    expect(groupCost([{ monthlyCost: null }, { monthlyCost: undefined }])).toBe('cost unknown');
    expect(groupCost([{ monthlyCost: 1, currency: 'USD' }, { monthlyCost: 2, currency: 'EUR' }])).toBe('about $1.00 + 2.00 EUR per month');
  });
});

describe('placement and eligibility — the same rule the server applies', () => {
  it('reuse wording is decided before the person confirms: regional/ZRS reusable, zonal LRS may only keep its data', () => {
    expect(reuseNote({ sku: 'StandardSSD_LRS', zones: [] }, 'eastus')).toMatch(/existing box of this account in eastus, or to a new box/);
    expect(reuseNote({ sku: 'Premium_ZRS', zones: ['1'] }, 'eastus')).toMatch(/or to a new box/);
    expect(reuseNote({ sku: 'Premium_LRS', zones: ['2'] }, 'eastus')).toMatch(/zone 2: only a box in that zone .* may only keep its data/);
  });
  it('a kept disk is not attachable while deleting, without identity, region or size — each says why', () => {
    expect(keptDiskAttachBlock(disk())).toBeNull();
    expect(keptDiskAttachBlock(disk({ deleting: true }))).toMatch(/deleting/);
    expect(keptDiskAttachBlock(disk({ instanceId: null }))).toMatch(/identity/);
    expect(keptDiskAttachBlock(disk({ region: null }))).toMatch(/region/);
    expect(keptDiskAttachBlock(disk({ sizeGiB: null }))).toMatch(/size/);
  });
  it('a box takes a disk only in the same account, not deleting, with known zones, and a fitting placement', () => {
    expect(boxTakesDisk(disk(), box()).ok).toBe(true);
    expect(boxTakesDisk(disk(), box({ accountId: 'other' })).ok).toBe(false);
    expect(boxTakesDisk(disk(), box({ deleting: true })).ok).toBe(false);
    expect(boxTakesDisk(disk(), box({ zones: undefined }))).toEqual({ ok: false, reason: expect.stringMatching(/zone is not known/) });
    expect(boxTakesDisk(disk(), box({ azureId: '/subscriptions/mock/x' })).ok).toBe(false);
    expect(boxTakesDisk(disk({ zones: ['2'] }), box({ zones: ['1'] })).ok).toBe(false);
    expect(boxTakesDisk(disk({ zones: ['2'] }), box({ zones: ['2'] })).ok).toBe(true);
    expect(boxTakesDisk(disk({ sku: 'Premium_ZRS' }), box({ zones: ['3'] })).ok).toBe(true);
    expect(boxTakesDisk(disk(), box({ region: 'westeurope' })).ok).toBe(false);
  });
  it('a NEW box is regional: zonal LRS disks are never offered for it', () => {
    expect(newBoxFits(disk(), 'eastus')).toBe(true);
    expect(newBoxFits(disk({ zones: ['1'] }), 'eastus')).toBe(false);
    expect(newBoxFits(disk({ sku: 'Premium_ZRS', zones: ['1'] }), 'eastus')).toBe(true);
    expect(newBoxFits(disk(), 'westeurope')).toBe(false);
    expect(newBoxFits(disk({ deleting: true }), 'eastus')).toBe(false);
  });
  it('the empty attach list says what is actually possible', () => {
    expect(attachEmptyMessage(disk())).toMatch(/create a new box with it/);
    expect(attachEmptyMessage(disk({ zones: ['1'] }))).toMatch(/cannot be reused right now — delete it/);
  });
});


// ── REQ-BOXOPS-VIEW: one classification, one presentation (plan §2, §2a, §2b, §8) ────────────────────────────────────

const STATES: BoxOperationStateV1[] = ['running', 'completed', 'partial-failed', 'failed', 'unknown'];
// A Record over the contract's status union: a NEW status makes this fail to compile, so the generated tests below
// cannot silently skip it (plan §8, R3-03).
const STATUS_TABLE: Record<BoxOperationStepStatusV1, true> = {
  planned: true, sending: true, sent: true, removed: true, kept: true, skipped: true, failed: true, unknown: true, 'not-run': true, done: true,
};
const STATUSES = Object.keys(STATUS_TABLE) as BoxOperationStepStatusV1[];
const KIND_TABLE: Record<BoxOperationStepKindV1, true> = {
  vm: true, nic: true, 'public-ip': true, nsg: true, 'os-disk': true, 'data-disk': true, 'store-row': true, 'store-audit': true,
};
const KINDS = Object.keys(KIND_TABLE) as BoxOperationStepKindV1[];

const st = (kind: BoxOperationStepKindV1, name: string, status: BoxOperationStepV1['status'], over: Partial<BoxOperationStepV1> = {}): BoxOperationStepV1 => ({
  kind, name, status, decision: kind === 'store-row' || kind === 'store-audit' ? 'store' : 'delete', reason: null, monthlyCost: null, ...over,
});
const stores = (status: BoxOperationStepV1['status'] = 'done') => [st('store-row', 'box record', status), st('store-audit', 'activity log', status)];
const NONE = { resume: false, cancel: false, acknowledge: false };
const closed = (over: Partial<BoxOperationV1>) => op({ state: 'completed', allowed: NONE, ...over });

describe('the classification (plan §2 / §8): every state x acknowledgement x VM-step evidence falls in exactly one group', () => {
  const vmCases: Array<BoxOperationStepStatusV1 | 'none'> = ['none', ...STATUSES];
  for (const state of STATES) for (const acknowledged of [false, true]) for (const vmStatus of vmCases) {
    const name = `${state}${acknowledged ? ' (acknowledged)' : ''} + VM step ${vmStatus}`;
    it(name, () => {
      const o = op({ state, acknowledged, steps: vmStatus === 'none' ? [] : [st('vm', 'web-eu', vmStatus), ...stores()] });
      // written out from the plan, not from the function under test
      const open = state === 'running' || state === 'unknown' || (state === 'partial-failed' && !acknowledged);
      const group = open ? 'in-progress' : vmStatus === 'removed' ? 'deleted' : 'not-deleted';
      expect(isOpen(state, acknowledged)).toBe(open); // both sides read the SAME contract function
      expect(isOpenOp(o)).toBe(open);
      expect(opGroup(o)).toBe(group);
      const p = opPresentation(o);
      expect(p.group).toBe(group);
      if (group === 'deleted') expect(['Deleted', 'Deleted · check parts']).toContain(p.badge.label);
      else expect(p.badge.label).not.toMatch(/^Deleted/); // never "Deleted" without `removed` on the VM step
      if (group === 'not-deleted') expect(p.badge.label).toBe(vmStatus === 'failed' ? 'Delete failed' : 'Not confirmed');
      if (group === 'in-progress') expect(['Running', 'Not finished', 'Partly failed']).toContain(p.badge.label);
      // never a green badge for any operation
      expect(p.badge.color).not.toBe('green');
    });
  }
});

describe('badges and tones (plan §2)', () => {
  const vmRemoved = [st('vm', 'web-eu', 'removed')];
  it('Deleted is neutral grey; Deleted · check parts is amber (Mantine yellow); failed red; not confirmed orange', () => {
    expect(opBadge(closed({ steps: [...vmRemoved, st('nic', 'n', 'removed'), ...stores()] }))).toEqual({ label: 'Deleted', color: 'gray' });
    expect(opBadge(closed({ steps: [...vmRemoved, st('nic', 'n', 'failed'), ...stores()] }))).toEqual({ label: 'Deleted · check parts', color: 'yellow' });
    expect(opBadge(closed({ state: 'failed', steps: [st('vm', 'web-eu', 'failed'), ...stores('not-run')] }))).toEqual({ label: 'Delete failed', color: 'red' });
    expect(opBadge(closed({ state: 'failed', steps: [st('vm', 'web-eu', 'skipped')] }))).toEqual({ label: 'Not confirmed', color: 'orange' });
    expect(opPresentation(closed({ steps: [...vmRemoved, st('nic', 'n', 'failed')] })).tone).toBe('yellow');
  });
  it('in progress keeps today\'s badges: Running only while an attempt is alive, else Not finished / Partly failed', () => {
    expect(opBadge(op({ state: 'running', allowed: NONE })).label).toBe('Running');
    expect(opBadge(op({ state: 'running' })).label).toBe('Not finished');
    expect(opBadge(op({ state: 'unknown' })).label).toBe('Not finished');
    expect(opBadge(op({ state: 'partial-failed' })).label).toBe('Partly failed');
    expect(opPresentation(op({ state: 'partial-failed' })).tone).toBe('blue');
  });
  it('PARTS-NOT-REMOVED: a bookkeeping step never counts, and neither does the VM step', () => {
    const o = closed({ steps: [...vmRemoved, st('nic', 'n', 'removed'), st('store-row', 'box record', 'skipped'), st('store-audit', 'activity log', 'failed')] });
    expect(partsNotRemoved(o)).toEqual([]);
    expect(opBadge(o).label).toBe('Deleted'); // a store row skipped for a replacement is plain "Deleted"
  });
  it('a NON-store step with status `done` is bookkeeping: never a part, never counted, never a part left', () => {
    const o = closed({ steps: [...vmRemoved, st('nic', 'n', 'removed'), st('nsg', 'g', 'done')] });
    expect(partsNotRemoved(o)).toEqual([]);
    const p = opPresentation(o);
    expect(p.parts.map((x) => x.name)).toEqual(['web-eu', 'n']); // the `done` nsg is not listed
    expect(p.summary).toBe('All 2 recorded parts were removed.');
    expect(p.badge.label).toBe('Deleted');
  });
});

describe('what a part may say (plan §2a): generated from every contract status x part kind', () => {
  const expectedByStatus: Record<BoxOperationStepStatusV1, string> = {
    removed: 'removed', kept: 'kept at deletion', skipped: 'removal by this delete not confirmed',
    failed: 'delete failed — removal not confirmed', done: 'done',
    unknown: 'not confirmed', sent: 'not confirmed', sending: 'not confirmed', planned: 'not confirmed', 'not-run': 'not confirmed',
  };
  for (const status of STATUSES) for (const kind of KINDS) {
    it(`${kind} / ${status}`, () => {
      const decision = kind === 'store-row' || kind === 'store-audit' ? 'store' : 'delete';
      expect(partLabel({ choices: { dataDisks: null } }, { kind, status, decision })).toBe(expectedByStatus[status]);
      // a recorded choice "keep" changes ONLY a kept data disk
      const keep = partLabel({ choices: { dataDisks: 'keep' } }, { kind, status, decision: 'keep-by-choice' });
      expect(keep).toBe(status === 'kept' && kind === 'data-disk' ? 'kept — you chose to keep data disks' : expectedByStatus[status]);
    });
  }
  it('a data disk that appeared after acceptance (no recorded choice) reads "kept at deletion", never "you chose"', () => {
    const o = closed({ choices: { dataDisks: null }, steps: [st('vm', 'web-eu', 'removed'), st('data-disk', 'd0', 'kept', { decision: 'keep-by-choice' }), ...stores()] });
    expect(opPresentation(o).parts[1].label).toBe('kept at deletion');
  });
  it('a data disk kept with the recorded choice keep, but whose decision is not keep-by-choice, reads "kept at deletion"', () => {
    for (const decision of ['delete', 'skip-for-safety'] as const) {
      const o = closed({ choices: { dataDisks: 'keep' }, steps: [st('vm', 'web-eu', 'removed'), st('data-disk', 'd0', 'kept', { decision }), ...stores()] });
      expect(opPresentation(o).parts[1].label).toBe('kept at deletion');
    }
  });
  it('the "Per month" cell shows no price from the record: see Kept disks / — / check in Azure', () => {
    const o = closed({ choices: { dataDisks: 'keep' }, steps: [
      st('vm', 'web-eu', 'removed', { monthlyCost: 9.99 }), st('data-disk', 'd0', 'kept', { decision: 'keep-by-choice', monthlyCost: 9.6 }),
      st('os-disk', 'os', 'skipped', { monthlyCost: 4.2 }), st('nic', 'n', 'failed'),
    ] });
    expect(opPresentation(o).parts.map((p) => p.perMonth)).toEqual(['—', 'see Kept disks', 'check in Azure', 'check in Azure']);
  });
});

describe('opPresentation (plan §2b): heading, summary, bookkeeping line and parts of every situation', () => {
  const vmRemoved = st('vm', 'web-eu', 'removed');
  it('in progress, an attempt running now', () => {
    const p = opPresentation(op({ state: 'running', allowed: NONE, steps: [vmRemoved, st('nic', 'n', 'sent'), st('nsg', 'g', 'planned'), ...stores('planned')] }));
    expect(p.heading).toBe('Deleting web-eu in Azure…');
    expect(p.summary).toBe('1 of 3 recorded parts removed so far');
  });
  it('FIXTURE empty steps: right after acceptance the app has not listed the parts yet', () => {
    expect(opPresentation(op({ state: 'running', allowed: NONE, steps: [] })).summary).toBe(PARTS_NOT_LISTED);
    expect(opPresentation(op({ state: 'unknown', steps: [] })).summary).toBe(PARTS_NOT_LISTED);
    expect(PARTS_NOT_LISTED).toBe("The app has not listed this box's parts yet.");
  });
  it('FIXTURE placeholder VM step only (Azure could not be read): not finished, nothing confirmed', () => {
    const p = opPresentation(op({ state: 'unknown', steps: [st('vm', 'web-eu', 'unknown', { reason: 'Azure could not be read' })] }));
    expect(p.heading).toBe('Deleting web-eu is not finished');
    expect(p.summary).toBe('0 of 1 recorded parts removed. Removal not confirmed for: Virtual machine web-eu — not confirmed');
  });
  it('in progress, not running: counts, and names each part not removed with its §2a label', () => {
    const p = opPresentation(op({ state: 'partial-failed', steps: [vmRemoved, st('nic', 'web-eu-nic', 'failed'), st('nsg', 'web-eu-nsg', 'not-run'), ...stores()] }));
    expect(p.heading).toBe('Deleting web-eu is not finished');
    expect(p.summary).toBe('1 of 3 recorded parts removed. Removal not confirmed for: Network card web-eu-nic — delete failed — removal not confirmed, Network security group web-eu-nsg — not confirmed');
  });
  it('FIXTURE all Azure parts removed with a store step pending: open, so it never reads as finished', () => {
    const p = opPresentation(op({ state: 'unknown', steps: [vmRemoved, st('nic', 'n', 'removed'), st('store-row', 'box record', 'failed'), st('store-audit', 'activity log', 'planned')] }));
    expect(p.group).toBe('in-progress');
    expect(p.summary).toBe('2 of 2 recorded parts removed.');
    expect(p.bookkeepingLine).toBe(BOOKKEEPING_LINE);
    expect(BOOKKEEPING_LINE).toBe('The app has not finished updating its own records for this delete.');
  });
  it('Deleted, all recorded parts removed', () => {
    const p = opPresentation(closed({ steps: [vmRemoved, st('nic', 'n', 'removed'), st('os-disk', 'o', 'removed'), ...stores()] }));
    expect(p.heading).toBe('web-eu is deleted');
    expect(p.summary).toBe('All 3 recorded parts were removed.');
    expect(p.bookkeepingLine).toBeNull();
  });
  it('Deleted · check parts: kept data disk only → points to Kept disks, no "check in Azure"', () => {
    const p = opPresentation(closed({ choices: { dataDisks: 'keep' }, steps: [vmRemoved, st('data-disk', 'web-eu-data-0', 'kept', { decision: 'keep-by-choice' }), ...stores()] }));
    expect(p.heading).toBe('web-eu is deleted — check parts');
    expect(p.summary).toBe('The machine was removed. Removal not confirmed for: Data disk web-eu-data-0 — kept — you chose to keep data disks. Kept data disks: see Kept disks.');
  });
  it('Deleted · check parts: another part listed → "Check those in Azure."; both together keep both sentences', () => {
    const other = opPresentation(closed({ steps: [vmRemoved, st('os-disk', 'web-eu-os', 'skipped', { decision: 'skip-for-safety' }), ...stores()] }));
    expect(other.summary).toBe('The machine was removed. Removal not confirmed for: System disk web-eu-os — removal by this delete not confirmed. Check those in Azure.');
    const both = opPresentation(closed({ choices: { dataDisks: 'keep' }, steps: [vmRemoved, st('nic', 'n', 'failed'), st('data-disk', 'd', 'kept', { decision: 'keep-by-choice' }), ...stores()] }));
    expect(both.summary).toMatch(/Kept data disks: see Kept disks\. Check those in Azure\.$/);
  });
  it('Delete failed — a send-time "not found" and a terminal failure read the same, and claim nothing more', () => {
    const p = opPresentation(closed({ state: 'failed', steps: [st('vm', 'web-eu', 'failed', { reason: 'not found' }), st('nic', 'n', 'not-run'), ...stores('not-run')] }));
    expect(p.heading).toBe('Deleting web-eu failed');
    expect(p.summary).toBe('Whether the machine is gone is not confirmed. 0 of 2 recorded parts removed.');
    expect(p.bookkeepingLine).toBeNull(); // FIXTURE VM failure with store steps not-run: a closed operation shows no bookkeeping line
  });
  it('FIXTURE cancelled delete: failed VM step, every other step not-run → Delete failed, no bookkeeping line', () => {
    const p = opPresentation(closed({ state: 'failed', steps: [st('vm', 'web-eu', 'failed', { reason: 'cancelled by you' }), st('nic', 'n', 'not-run'), ...stores('not-run')] }));
    expect(p.badge.label).toBe('Delete failed');
    expect(p.bookkeepingLine).toBeNull();
  });
  it('Not confirmed: a replacement (VM skipped) and a missing VM step', () => {
    const replaced = opPresentation(closed({ state: 'failed', steps: [st('vm', 'web-eu', 'skipped'), st('nic', 'n', 'skipped'), ...stores('not-run')] }));
    expect(replaced.heading).toBe('web-eu: result not confirmed');
    expect(replaced.summary).toBe('Removal of the machine by this delete is not confirmed. 0 of 2 recorded parts removed.');
    const noVm = opPresentation(closed({ steps: [st('nic', 'n', 'removed'), ...stores()] }));
    expect(noVm.summary).toBe('No record of the machine step. 1 of 1 recorded parts removed.');
    expect(opPresentation(closed({ steps: [] })).summary).toBe(`No record of the machine step. ${PARTS_NOT_LISTED}`);
  });
  it('counts recorded Azure steps only: the VM counts, bookkeeping steps never do', () => {
    const p = opPresentation(closed({ steps: [vmRemoved, st('nic', 'n', 'removed'), ...stores('done')] }));
    expect(p.parts).toHaveLength(2);
  });
});

describe('evidence-safe wording (AC2): no server summary, no recorded reason, no claim that a part exists or bills', () => {
  const SENTINEL_SUMMARY = 'SENTINEL-SUMMARY web-eu was not deleted. 2 part(s) were kept';
  const SENTINEL_REASON = 'SENTINEL-REASON it is kept — it bills until you delete it in Azure';
  const forbidden = /still exists|still bills?|bills until|keeps? billing|should be removed|delete it in Azure|was not deleted|were kept|\(not deleted\)|\$\d/i;
  const fixtures: Record<string, BoxOperationV1> = {
    running: op({ state: 'running', allowed: NONE, steps: [st('vm', 'web-eu', 'sent', { reason: SENTINEL_REASON })] }),
    emptySteps: op({ state: 'unknown', steps: [] }),
    openNicFailed: op({ state: 'partial-failed', steps: [st('vm', 'web-eu', 'removed'), st('nic', 'n', 'failed', { reason: SENTINEL_REASON, monthlyCost: 3.5 }), ...stores('planned')] }),
    deleted: closed({ steps: [st('vm', 'web-eu', 'removed'), st('nic', 'n', 'removed'), ...stores()] }),
    deletedKeptDisk: closed({ choices: { dataDisks: 'keep' }, steps: [st('vm', 'web-eu', 'removed'), st('data-disk', 'd', 'kept', { decision: 'keep-by-choice', reason: SENTINEL_REASON, monthlyCost: 9.6 }), ...stores()] }),
    deletedOsDiskUnproven: closed({ steps: [st('vm', 'web-eu', 'removed'), st('os-disk', 'o', 'skipped', { decision: 'skip-for-safety', reason: SENTINEL_REASON, monthlyCost: 4 }), ...stores()] }),
    cancelled: closed({ state: 'failed', steps: [st('vm', 'web-eu', 'failed', { reason: SENTINEL_REASON }), ...stores('not-run')] }),
    replaced: closed({ state: 'failed', steps: [st('vm', 'web-eu', 'skipped', { reason: SENTINEL_REASON }), st('nic', 'n', 'skipped', { reason: SENTINEL_REASON }), ...stores('not-run')] }),
    sendTimeNotFound: closed({ state: 'failed', steps: [st('vm', 'web-eu', 'removed'), st('os-disk', 'o', 'failed', { reason: SENTINEL_REASON }), ...stores()] }),
    noVm: closed({ steps: [...stores()] }),
  };
  for (const [name, o] of Object.entries(fixtures)) {
    it(`${name}`, () => {
      const p = opPresentation({ ...o, summary: SENTINEL_SUMMARY });
      const words = [p.heading, p.summary, p.bookkeepingLine ?? '', p.badge.label, ...p.parts.flatMap((x) => [x.kindLabel, x.name, x.label, x.perMonth])].join('\n');
      expect(words).not.toContain('SENTINEL');
      expect(words).not.toMatch(forbidden);
      // the recorded reason is carried only in `recorded`, which the Details table shows under "Recorded at deletion"
      expect(p.parts.some((x) => x.recorded === SENTINEL_REASON)).toBe(o.steps.some((s) => s.reason === SENTINEL_REASON));
    });
  }
});

describe('the filter model (plan §3): one choice, newest update first, ties by id, in-progress first in All', () => {
  const at = (id: string, updatedAt: string, over: Partial<BoxOperationV1> = {}) => closed({ id, updatedAt, steps: [st('vm', id, 'removed')], ...over });
  const rows = [
    at('b', '2026-10-07T10:00:00Z'), at('a', '2026-10-07T10:00:00Z'), at('c', '2026-10-08T10:00:00Z'),
    closed({ id: 'f', updatedAt: '2026-10-09T10:00:00Z', steps: [st('vm', 'f', 'failed')] }),
    op({ id: 'o1', updatedAt: '2026-10-01T10:00:00Z' }),
  ];
  it('each view holds its group; the order is newest first, then id', () => {
    expect(opsInView(rows, 'in-progress').map((o) => o.id)).toEqual(['o1']);
    expect(opsInView(rows, 'deleted').map((o) => o.id)).toEqual(['c', 'a', 'b']);
    expect(opsInView(rows, 'not-deleted').map((o) => o.id)).toEqual(['f']);
  });
  it('All = every loaded operation, in-progress rows first (even the oldest), then the rest', () => {
    expect(opsInView(rows, 'all').map((o) => o.id)).toEqual(['o1', 'f', 'c', 'a', 'b']);
  });
});


// ── AC8 mock parity: every group, badge and empty state is reachable in mock mode ───────────────────────────────────
describe('mock seeds (AC8): the Box operations card can show every group and badge', () => {
  beforeEach(() => { resetMockState(); setRole('admin'); setScenario('healthy'); });
  const list = () => handle('GET', '/mt/box-operations', undefined).body as BoxOperationV1[];

  it("scenario 'box-ops-finished': finished results only — one of every outcome — and nothing in progress", () => {
    setScenario('box-ops-finished');
    const ops = list();
    expect(ops.filter((o) => opGroup(o) === 'in-progress')).toEqual([]);
    const byName = Object.fromEntries(ops.map((o) => [o.boxName, opPresentation(o)]));
    expect(byName['spot-clean-delete'].badge.label).toBe('Deleted');
    expect(byName['spot-already-gone'].badge.label).toBe('Deleted'); // the VM was already gone
    expect(byName['spot-parts-left'].badge.label).toBe('Deleted · check parts'); // accepted leftovers
    expect(byName['spot-old-ci'].badge.label).toBe('Deleted · check parts'); // a data disk was kept
    expect(byName['spot-cancelled'].badge.label).toBe('Delete failed');
    expect(byName['spot-refused'].badge.label).toBe('Delete failed'); // safety refusal
    expect(byName['spot-replaced'].badge.label).toBe('Not confirmed'); // replaced by a same-name resource
    expect(byName['spot-no-vm-step'].badge.label).toBe('Not confirmed');
    expect(byName['spot-no-vm-step'].summary).toMatch(/^No record of the machine step\./);
    // the seeds' recorded shapes are the executor's: a cancelled / refused delete never reached its other steps
    const cancelled = ops.find((o) => o.boxName === 'spot-cancelled')!;
    expect(cancelled.steps.filter((x) => x.kind !== 'vm').every((x) => x.status === 'not-run')).toBe(true);
    expect(cancelled.allowed).toEqual(NONE_ALLOWED);
  });
  it('the default scenario has no delete in progress, so the card shows its one-line state', () => {
    expect(list().filter((o) => opGroup(o) === 'in-progress')).toEqual([]);
    expect(list().map((o) => opPresentation(o).badge.label)).toEqual(['Deleted · check parts']);
  });
  it('In progress is reachable through the existing delete scenarios', () => {
    for (const sc of ['box-ops-many', 'delete-running'] as const) {
      setScenario(sc);
      expect(list().some((o) => opGroup(o) === 'in-progress')).toBe(true);
    }
  });
});
const NONE_ALLOWED = { resume: false, cancel: false, acknowledge: false };
