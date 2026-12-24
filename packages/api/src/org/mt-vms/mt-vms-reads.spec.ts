import { NotFoundException } from '@nestjs/common';
import { MtVmsService, scheduleResponse } from './mt-vms.service';
import type { OrgContext } from '../org.service';

/**
 * Cut-over Phase A twins — the MIRROR-ONLY reads on MtVmsService: `audit` (per-VM audit slice, twin of legacy
 * GET /vms/:id/audit) and `getPlan` (reconcile dry-run, twin of GET /vms/:id/plan). Both resolve the VM in the
 * caller's org collection (a cross-org id → 404, no live re-gate) and do NO Azure call.
 */
const ctx: OrgContext = { userId: 'u1', orgId: 'oeng', role: 'org-admin', subtreeIds: ['oeng'] };
const AZ = '/subscriptions/sub/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/box';
const baseVm = {
  _id: 'v1', orgId: 'oeng', accountId: 'a1', azureId: AZ, name: 'box', resourceGroup: 'rg', region: 'eastus',
  size: 'Standard_F8s_v2', priority: 'spot', maxPrice: -1, powerState: 'deallocated', desiredState: 'stopped',
  project: null, tagsJson: null, lastSeenAt: new Date('2026-06-30T00:00:00Z'), spotStartFailures: 0, lastStartError: null,
};

function make(over: { vm?: unknown; auditRows?: unknown[]; names?: Map<string, string> } = {}) {
  const repo = { get: jest.fn().mockResolvedValue('vm' in over ? over.vm : baseVm) };
  // An account whose power capability is ON (the admin's intent) — the dry-run asks the worker's gate (DA4).
  const accounts = { get: jest.fn().mockResolvedValue({ _id: 'a1', orgId: 'o1', capabilityIntent: { power: true } }) };
  const entitlement = { reserveServerSlot: jest.fn() };
  const auditRepo = { listByVmAzureId: jest.fn().mockResolvedValue(over.auditRows ?? []) };
  const provisioner = { provision: jest.fn() }; // unused by the read twins — the create saga has its own spec
  // `users` is the LAST constructor parameter (5 required, then 6 @Optional), so it is passed positionally
  // through the five undefineds between. `usernamesByIds` is the one method the audit slice uses.
  // If a parameter is ever inserted before it, this line fails to COMPILE (TS2554) rather than silently
  // handing the wrong object to the wrong field — which is the failure mode worth being loud about.
  const users = { usernamesByIds: jest.fn().mockResolvedValue(over.names ?? new Map<string, string>()) };
  const svc = new MtVmsService(
    repo as never, accounts as never, entitlement as never, auditRepo as never, provisioner as never,
    undefined, undefined, undefined, undefined, undefined, users as never,
  );
  return { svc, repo, auditRepo, users, accounts };
}

describe('MtVmsService — per-VM audit slice (twin of GET /vms/:id/audit)', () => {
  it('resolves the org VM by id, then reads its azureId-keyed audit rows in the SAME org, newest-first, mapped', async () => {
    const rows = [
      { _id: 'e2', actorUserId: 'u1', action: 'start', detail: 'manual run', vmAzureId: AZ, createdAt: new Date('2026-06-30T10:00:00Z') },
      { _id: 'e1', actorUserId: 'u2', action: 'create', detail: null, vmAzureId: AZ, createdAt: new Date('2026-06-29T09:00:00Z') },
    ];
    const { svc, repo, auditRepo } = make({ auditRows: rows, names: new Map([['u1', 'ada'], ['u2', 'grace']]) });
    const out = await svc.audit(ctx, 'v1');
    expect(repo.get).toHaveBeenCalledWith(ctx, 'v1'); // scoped to the caller's org collection
    expect(auditRepo.listByVmAzureId).toHaveBeenCalledWith(ctx, AZ, 50);
    expect(out).toEqual([
      { id: 'e2', actorUserId: 'u1', actorName: 'ada', action: 'start', detail: 'manual run', createdAt: '2026-06-30T10:00:00.000Z' },
      { id: 'e1', actorUserId: 'u2', actorName: 'grace', action: 'create', detail: null, createdAt: '2026-06-29T09:00:00.000Z' },
    ]);
  });

  it('orders/displays by the provider event time (occurredAt) when present (M5)', async () => {
    const rows = [{ _id: 'e1', actorUserId: 'u1', action: 'evicted', detail: null, vmAzureId: AZ, occurredAt: new Date('2026-06-28T00:00:00Z'), createdAt: new Date('2026-06-30T00:00:00Z') }];
    const { svc } = make({ auditRows: rows });
    const out = await svc.audit(ctx, 'v1');
    expect(out[0].createdAt).toBe('2026-06-28T00:00:00.000Z'); // occurredAt (the fact time), not the ingestion time
  });

  it('resolves every actor on the page in ONE query, not one per row', async () => {
    const rows = [
      { _id: 'e3', actorUserId: 'u1', action: 'start', detail: null, vmAzureId: AZ, createdAt: new Date('2026-06-30T10:00:00Z') },
      { _id: 'e2', actorUserId: 'u1', action: 'stop', detail: null, vmAzureId: AZ, createdAt: new Date('2026-06-29T10:00:00Z') },
      { _id: 'e1', actorUserId: 'u2', action: 'create', detail: null, vmAzureId: AZ, createdAt: new Date('2026-06-28T10:00:00Z') },
    ];
    const { svc, users } = make({ auditRows: rows, names: new Map([['u1', 'ada'], ['u2', 'grace']]) });
    await svc.audit(ctx, 'v1');
    // The BEHAVIOUR is "one query for the page", which is what this asserts. It deliberately does NOT pin the
    // exact array: de-duplicating the ids before the call is a legitimate implementation choice (the store
    // de-duplicates internally anyway), and a test that fails on it would report a correct refactor as a
    // regression. Pinning `['u1','u1','u2']` did exactly that when it was tried.
    expect(users.usernamesByIds).toHaveBeenCalledTimes(1);
    const asked = (users.usernamesByIds.mock.calls[0] as unknown as [string[]])[0];
    expect([...new Set(asked)].sort()).toEqual(['u1', 'u2']);
  });

  it('accepts BOTH stored actor shapes — the bare id and the `user:` prefix older rows carry', async () => {
    const rows = [
      { _id: 'e2', actorUserId: 'user:u1', action: 'budget-set', detail: null, vmAzureId: AZ, createdAt: new Date('2026-06-30T10:00:00Z') },
      { _id: 'e1', actorUserId: 'u1', action: 'start', detail: null, vmAzureId: AZ, createdAt: new Date('2026-06-29T10:00:00Z') },
    ];
    const { svc } = make({ auditRows: rows, names: new Map([['u1', 'ada']]) });
    const out = await svc.audit(ctx, 'v1');
    expect(out.map((r) => r.actorName)).toEqual(['ada', 'ada']);
    expect(out[0].actorUserId).toBe('user:u1'); // the STORED value is preserved; only the display name is derived
  });

  it('a platform actor and an unknown id resolve to null — a name is never invented', async () => {
    const rows = [
      { _id: 'e2', actorUserId: 'system:reconcile', action: 'start', detail: null, vmAzureId: AZ, createdAt: new Date('2026-06-30T10:00:00Z') },
      { _id: 'e1', actorUserId: 'uGone', action: 'stop', detail: null, vmAzureId: AZ, createdAt: new Date('2026-06-29T10:00:00Z') },
    ];
    const { svc } = make({ auditRows: rows, names: new Map() });
    const out = await svc.audit(ctx, 'v1');
    expect(out.map((r) => r.actorName)).toEqual([null, null]);
    expect(out.map((r) => r.actorUserId)).toEqual(['system:reconcile', 'uGone']); // still says WHO, as recorded
  });

  it('a cross-org / unknown id → 404, no audit read', async () => {
    const { svc, auditRepo } = make({ vm: null });
    await expect(svc.audit(ctx, 'v-other')).rejects.toBeInstanceOf(NotFoundException);
    expect(auditRepo.listByVmAzureId).not.toHaveBeenCalled();
  });
});

describe('MtVmsService — reconcile dry-run plan (twin of GET /vms/:id/plan)', () => {
  it('a stopped VM with no intent → steady scale-to-zero (willAct false), asOf the mirror', async () => {
    const { svc } = make(); // desiredState stopped, powerState deallocated, no override/schedule
    const plan = await svc.getPlan(ctx, 'v1');
    expect(plan.action).toBe('none');
    expect(plan.willAct).toBe(false);
    expect(plan.asOf).toBe('2026-06-30T00:00:00.000Z'); // the mirror timestamp (lastSeenAt)
  });

  it('derives desired from the EFFECTIVE intent tags (manual override run) — willAct start, not the stale desiredState', async () => {
    // the mirrored desiredState scalar still says 'stopped', but the override tag flips the TRUE intent to run:
    const vm = { ...baseVm, desiredState: 'stopped', powerState: 'deallocated', tagsJson: { manualOverride: 'run' } };
    const { svc } = make({ vm });
    const plan = await svc.getPlan(ctx, 'v1');
    expect(plan.desired).toBe('running'); // effectiveDesired(tags) wins over the stale mirror scalar (codex fix)
    expect(plan.action).toBe('start');
    expect(plan.willAct).toBe(true);
    expect(plan.reason).toContain('manual override: run');
  });

  /** Domain pass DA4 (2026-09-22): the dry-run asks the worker's own power gate for this box's account. */
  it('power switched off for the box\'s account → HELD, not "will start"', async () => {
    const vm = { ...baseVm, desiredState: 'stopped', powerState: 'deallocated', tagsJson: { manualOverride: 'run' } };
    const { svc, accounts } = make({ vm });
    accounts.get.mockResolvedValue({ _id: 'a1', orgId: 'o1', capabilityIntent: { power: false } });
    const plan = await svc.getPlan(ctx, 'v1');
    expect(plan).toMatchObject({ action: 'start', willAct: false });
    expect(plan.reason).toMatch(/power control is off/);
  });

  it('the account is not in the org → HELD, the worker never reaches the box', async () => {
    const vm = { ...baseVm, desiredState: 'stopped', powerState: 'deallocated', tagsJson: { manualOverride: 'run' } };
    const { svc, accounts } = make({ vm });
    accounts.get.mockResolvedValue(null);
    const plan = await svc.getPlan(ctx, 'v1');
    expect(plan.willAct).toBe(false);
    expect(plan.reason).toMatch(/no longer in this organization/);
  });

  it('F4: an account whose sign-in is failing is not "on" — stored evidence the worker will run into is not discarded', async () => {
    const vm = { ...baseVm, desiredState: 'stopped', powerState: 'deallocated', tagsJson: { manualOverride: 'run' } };
    const { svc, accounts } = make({ vm });
    accounts.get.mockResolvedValue({ _id: 'a1', orgId: 'o1', capabilityIntent: { power: true }, lastError: 'AADSTS7000215 invalid client secret' });
    expect((await svc.getPlan(ctx, 'v1')).reason).toMatch(/failed its last sign-in or permission check/);
    accounts.get.mockResolvedValue({ _id: 'a1', orgId: 'o1', capabilityIntent: { power: true }, lastRoleErrorCategory: 'forbidden' });
    expect((await svc.getPlan(ctx, 'v1')).willAct).toBe(false);
  });

  it('F3: a reservation not created yet, and a quarantined box, are not promised anything', async () => {
    const creating = { ...baseVm, azureId: 'pending:v1', powerState: 'creating', desiredState: 'stopped', tagsJson: null };
    expect((await make({ vm: creating }).svc.getPlan(ctx, 'v1')).reason).toMatch(/^being created/);
    const quarantined = { ...baseVm, quarantinedAt: new Date(), powerState: 'running', tagsJson: null };
    expect((await make({ vm: quarantined }).svc.getPlan(ctx, 'v1')).reason).toMatch(/^not managed/);
  });

  it('the account cannot be read → UNKNOWN, never a promise', async () => {
    const vm = { ...baseVm, desiredState: 'stopped', powerState: 'deallocated', tagsJson: { manualOverride: 'run' } };
    const { svc, accounts } = make({ vm });
    accounts.get.mockRejectedValue(new Error('db down'));
    const plan = await svc.getPlan(ctx, 'v1');
    expect(plan.willAct).toBe(false);
    expect(plan.reason).toMatch(/^unknown — /);
  });

  it('a cross-org / unknown id → 404', async () => {
    const { svc } = make({ vm: null });
    await expect(svc.getPlan(ctx, 'v-other')).rejects.toBeInstanceOf(NotFoundException);
  });
});

/** The "next: opens Mon 08:00 (in 14h)" preview (finding next-schedule-transition-unused, 2026-09-22). */
describe('scheduleResponse — the schedule plus its next transition, one builder for read and write', () => {
  const tags = { scheduleEnabled: 'true', openUk: '08:00', closeUk: '20:00', days: '1,2,3,4,5' };
  it('inside the window the next transition is today\'s CLOSE, in the schedule\'s own zone', () => {
    const r = scheduleResponse(tags, 'Europe/London', new Date('2026-09-22T10:00:00Z'), new Set()); // Tue 11:00 BST
    expect(r).toMatchObject({ enabled: true, tz: 'Europe/London', nextTransition: { kind: 'close', atIso: '2026-09-22T19:00:00.000Z' } });
  });
  it('Friday evening → Monday\'s OPEN, and a holiday Monday is skipped', () => {
    const r = scheduleResponse(tags, 'UTC', new Date('2026-09-25T21:00:00Z'), new Set(['2026-09-28']));
    expect(r.nextTransition).toEqual({ kind: 'open', atIso: '2026-09-29T08:00:00.000Z' });
  });
  it('a schedule that is off has no next transition — null, never a guess', () => {
    expect(scheduleResponse({ scheduleEnabled: 'false' }, 'UTC', new Date('2026-09-22T10:00:00Z'), new Set()).nextTransition).toBeNull();
    expect(scheduleResponse({}, 'UTC', new Date('2026-09-22T10:00:00Z'), new Set()).nextTransition).toBeNull();
  });
});

describe('MtVmsService.list — one real clock for every row (T6 list bug)', () => {
  // `.map(toSafe)` passed the array INDEX as toSafe's `nowMs`: the box at index 0 was judged at "1970", so a backoff window that
  // ended long ago still read as OPEN (backoffActive: true, a nextRetryAt in the past). This pins the real clock per row.
  const base = { ...baseVm, priority: 'spot', desiredState: 'running', powerState: 'deallocated' };
  const longAgo = new Date(Date.now() - 24 * 3600_000);

  function listWith(rows: unknown[], reaped: unknown[] = []) {
    const repo = { list: jest.fn().mockResolvedValue(rows) };
    const journey = { reapedRows: jest.fn().mockResolvedValue(reaped) };
    const svc = new MtVmsService(
      repo as never, {} as never, {} as never, {} as never, {} as never,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, journey as never, // settingsRepo … ownership, then the journey
    );
    return svc.list(ctx);
  }

  it('a box at index 0 whose backoff window ended a day ago is NOT in backoff (fails on `.map(toSafe)`: index 0 = the epoch)', async () => {
    const failed = { ...base, _id: 'v0', lastStartError: 'capacity', spotStartFailures: 3, lastActionAt: longAgo };
    const [only] = await listWith([failed]);
    expect(only.backoffActive).toBe(false);
    expect(only.nextRetryAt).toBeNull();
  });

  it('every row of the list, not only the first, is judged at the real time; a pending start at index 0 still reads as pending', async () => {
    const pending = { ...base, _id: 'v0', name: 'pending-box', startAcceptedAt: new Date(Date.now() - 60_000), lastStartError: 'capacity', spotStartFailures: 2, lastActionAt: longAgo };
    const failedOld = { ...base, _id: 'v1', name: 'old-failure', lastStartError: 'capacity', spotStartFailures: 3, lastActionAt: longAgo };
    const failedNow = { ...base, _id: 'v2', name: 'fresh-failure', lastStartError: 'capacity', spotStartFailures: 1, lastActionAt: new Date() };
    const out = await listWith([pending, failedOld, failedNow]);
    expect(out.map((b) => b.name)).toEqual(['pending-box', 'old-failure', 'fresh-failure']);
    expect(out[0]).toMatchObject({ lastStartError: null, backoffActive: false, nextRetryAt: null, priorStartError: 'capacity' }); // pending: a PRIOR failure, no block
    expect(out[1]).toMatchObject({ backoffActive: false, nextRetryAt: null });
    expect(out[2].backoffActive).toBe(true); // the window opened just now is genuinely open
    expect(out[2].nextRetryAt).not.toBeNull();
  });

  it('the reaped create rows appended after the real ones are projected with the same clock', async () => {
    const reaped = { ...base, _id: 'r1', name: 'reaped', lastStartError: 'capacity', spotStartFailures: 3, lastActionAt: longAgo };
    const out = await listWith([], [reaped]);
    expect(out).toHaveLength(1);
    expect(out[0].backoffActive).toBe(false);
  });
});
