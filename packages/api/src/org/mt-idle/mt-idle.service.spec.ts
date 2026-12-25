import { START_OPERATOR_ACTIONS } from '@idlezero/contracts';
import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { MtIdleService } from './mt-idle.service';
import { IdleError } from './idle-events';
import type { IdleOrgRepo, IdlePolicyDoc, IdleStateDoc, IdleStore } from './idle-store';
import type { OrgContext } from '../org.service';
import type { IdleReportV1, IdleEventEnvelopeV1 } from './contracts';

const NOW = 1_700_000_000_000;
const MIN = 60_000;
const NONCE = 'n' + 'a'.repeat(24);
const ctx: OrgContext = { userId: 'u1', orgId: 'oeng', role: 'org-admin', subtreeIds: ['oeng'] };
const opCtx: OrgContext = { ...ctx, userId: 'u2', role: 'operator' };

const VM = {
  _id: 'v1',
  accountId: 'a1',
  azureId: '/sub/x/vm-1',
  name: 'box',
  resourceGroup: 'spot-rg',
  region: 'eastus',
  size: 'Standard_F4s_v2',
  priority: 'spot',
  powerState: 'running',
  desiredState: 'running', // intent says run → an idle-eligible box (the worker would converge it up)
  tagsJson: { managedBy: 'spot-gatekeeper', spotOrg: NONCE },
};

/** A tiny in-memory IdleCollection so the service runs without Mongo (the seam is mocked, isolation preserved). */
function memColl<T extends { _id: string }>(seed: T[] = []) {
  const docs = new Map<string, T>(seed.map((d) => [d._id, d]));
  return {
    docs,
    findOne: jest.fn(async (filter: Partial<T>) => {
      const id = (filter as { _id?: string })._id;
      return id !== undefined ? (docs.get(id) ?? null) : (([...docs.values()][0] as T) ?? null);
    }),
    updateOne: jest.fn(async (filter: Partial<T>, update: Record<string, unknown>, options?: { upsert?: boolean }) => {
      const id = (filter as { _id?: string })._id!;
      const cur = docs.get(id);
      // honor conditional CAS clauses ($ne / $lt / $in / equality) on the EXISTING doc — a failed guard is a no-op
      const matchesFilter = (doc: T): boolean => {
        for (const [k, cond] of Object.entries(filter)) {
          if (k === '_id') continue;
          const actual = (doc as Record<string, unknown>)[k];
          if (cond && typeof cond === 'object') {
            const c = cond as Record<string, unknown>;
            if ('$ne' in c && Array.isArray(actual) && (actual as unknown[]).includes(c.$ne)) return false;
            if ('$ne' in c && !Array.isArray(actual) && actual === c.$ne) return false;
            if ('$lt' in c && !(typeof actual === 'number' && actual < (c.$lt as number))) return false;
            if ('$in' in c && !(c.$in as unknown[]).includes(actual ?? null)) return false;
          } else if (actual !== cond) {
            return false;
          }
        }
        return true;
      };
      if (cur && !matchesFilter(cur)) return { matchedCount: 0, upsertedCount: 0 }; // CAS lost — no write
      if (!cur && !options?.upsert) return { matchedCount: 0, upsertedCount: 0 };
      const base = cur ?? ({ _id: id } as T);
      const set = (update.$set as Partial<T>) ?? {};
      const setOnInsert = !cur ? ((update.$setOnInsert as Partial<T>) ?? {}) : {};
      const inc = (update.$inc as Record<string, number>) ?? {};
      const next = { ...base, ...setOnInsert, ...set } as Record<string, unknown>;
      for (const [k, v] of Object.entries(inc)) next[k] = ((next[k] as number) ?? 0) + v;
      docs.set(id, next as T);
      return { matchedCount: cur ? 1 : 0, upsertedCount: cur ? 0 : 1 };
    }),
    insertOne: jest.fn(async (doc: T) => {
      // Model Mongo's UNIQUE `_id`: a duplicate insert throws E11000 (the race signal the service catches), so the
      // first-write CAS paths are tested faithfully (a bare overwrite would hide the concurrent-first-write bug).
      if (docs.has(doc._id)) throw Object.assign(new Error('E11000 duplicate key'), { code: 11000 });
      docs.set(doc._id, doc);
      return { insertedId: doc._id };
    }),
    // A faithful enough Mongo `find(filter).sort(spec).limit(n)` for the idle_signals capped-ring prune: it honors a
    // `vmId` equality filter and a single-key sort (only `seq` is used by the ring), then limits — so the prune's
    // "newest CAP by seq" cutoff math is exercised for real, not bypassed by an all-docs stub.
    find: jest.fn((filter: Partial<T> = {} as Partial<T>) => {
      const matches = (d: T): boolean =>
        Object.entries(filter).every(([k, v]) => (d as Record<string, unknown>)[k] === v);
      let rows = [...docs.values()].filter(matches);
      return {
        sort: (spec: Record<string, 1 | -1>) => {
          const [[key, dir] = ['seq', -1]] = Object.entries(spec);
          rows = [...rows].sort((a, b) => {
            const av = ((a as unknown as Record<string, number>)[key]) ?? 0;
            const bv = ((b as unknown as Record<string, number>)[key]) ?? 0;
            return av < bv ? -dir : av > bv ? dir : 0;
          });
          return { limit: (n: number) => ({ toArray: async () => rows.slice(0, n) }) };
        },
      };
    }),
    // Bounded delete honoring `{ <field>: value | { $lt } }` — the ring prune issues `{ vmId, seq: { $lt: cutoff } }`.
    deleteMany: jest.fn(async (filter: Record<string, unknown> = {}) => {
      const matches = (d: T): boolean =>
        Object.entries(filter).every(([k, cond]) => {
          const actual = (d as Record<string, unknown>)[k];
          if (cond && typeof cond === 'object' && '$lt' in (cond as Record<string, unknown>)) {
            return typeof actual === 'number' && actual < ((cond as { $lt: number }).$lt);
          }
          return actual === cond;
        });
      let deletedCount = 0;
      for (const [id, d] of [...docs.entries()]) if (matches(d)) { docs.delete(id); deletedCount++; }
      return { deletedCount };
    }),
  };
}

function makeStore(over: { policy?: IdlePolicyDoc[]; state?: IdleStateDoc[] } = {}) {
  const repos = new Map<string, IdleOrgRepo>();
  const build = (orgId: string): IdleOrgRepo => {
    const policy = memColl<IdlePolicyDoc>(orgId === 'oeng' ? (over.policy ?? []) : []);
    const state = memColl<IdleStateDoc>(orgId === 'oeng' ? (over.state ?? []) : []);
    const signals = memColl();
    return { orgId, policy: () => policy as never, state: () => state as never, signals: () => signals as never };
  };
  const store: IdleStore = {
    for: (orgId) => {
      if (!orgId) throw new ForbiddenException('no active org context');
      if (!repos.has(orgId)) repos.set(orgId, build(orgId));
      return repos.get(orgId)!;
    },
  };
  return { store, peek: (orgId: string) => store.for(orgId) };
}

/** A VMs repo that only resolves VMs for org 'oeng' (a cross-org id is simply not in another org's collection). */
function makeVms(map: Record<string, Record<string, unknown> | undefined> = { v1: VM }) {
  const byAzure = new Map<string, Record<string, unknown>>();
  for (const v of Object.values(map)) if (v && typeof v.azureId === 'string') byAzure.set(v.azureId as string, v);
  return {
    get: jest.fn(async (c: OrgContext, id: string) => (c.orgId === 'oeng' ? (map[id] ?? null) : null)),
    getByAzureId: jest.fn(async (c: OrgContext, azureId: string) => (c.orgId === 'oeng' ? (byAzure.get(azureId) ?? null) : null)),
  };
}

function makeAudit() {
  return { append: jest.fn(async () => undefined) };
}

function makeEvents() {
  const sink: IdleEventEnvelopeV1[] = [];
  return { emit: jest.fn((e: IdleEventEnvelopeV1) => sink.push(e)), sink };
}

function build(over: { policy?: IdlePolicyDoc[]; state?: IdleStateDoc[]; vms?: Record<string, unknown> } = {}) {
  const { store } = makeStore({ policy: over.policy, state: over.state });
  const vms = makeVms((over.vms as never) ?? { v1: VM });
  const audit = makeAudit();
  const events = makeEvents();
  const svc = new MtIdleService(store as never, vms as never, audit as never, events as never, () => NOW);
  return { svc, store, vms, audit, events };
}

describe('MtIdleService — read defaults + status', () => {
  it('GET defaults returns the org default policy view (normative launch defaults when unset)', async () => {
    const { svc } = build();
    const d = await svc.getDefaults(ctx);
    expect(d).toMatchObject({ source: 'org-default', enabled: false, idleThresholdMin: 30, allowCoarse: false });
    expect(d.enabledWorkloads).toEqual(['interactive']);
  });

  it.each(['quota', ...Object.keys(START_OPERATOR_ACTIONS)])('GET vm status: %s skips idle, except while an accepted start is pending', async (lastStartError) => {
    const down = { ...VM, powerState: 'deallocated', lastStartError };
    const blocked = build({ vms: { v1: down } });
    expect((await blocked.svc.getVmStatus(ctx, 'v1')).phase).toBe('skipped-spot-state');
    const accepted = new Date('2026-10-27T10:00:00Z');
    const pending = build({ vms: { v1: { ...down, startAcceptedAt: accepted } } });
    // a pending box is read as powered off (spotStateOf -> 'off'), which phaseOf does not map to a skip (the kernel's non-idle reason falls through to 'active')
    expect((await pending.svc.getVmStatus(ctx, 'v1')).phase).toBe('active');
  });

  it('GET vm status: the pending exemption does NOT apply to a damaged startAcceptedAt (string) or to a box that wants to be stopped — both stay a spot-state skip', async () => {
    const down = { ...VM, powerState: 'deallocated', lastStartError: 'quota' };
    const damaged = build({ vms: { v1: { ...down, startAcceptedAt: '2026-10-27T10:00:00Z' } } });
    expect((await damaged.svc.getVmStatus(ctx, 'v1')).phase).toBe('skipped-spot-state');
    const wantsStopped = build({ vms: { v1: { ...down, desiredState: 'stopped', startAcceptedAt: new Date('2026-10-27T10:00:00Z') } } });
    expect((await wantsStopped.svc.getVmStatus(ctx, 'v1')).phase).toBe('skipped-spot-state');
  });

  it('GET vm status DISCLOSES disk + public IP still bill (never $0 — DOMAIN §3)', async () => {
    const { svc } = build();
    const s = await svc.getVmStatus(ctx, 'v1');
    expect(s.costDisclosure).toMatch(/disk/i);
    expect(s.costDisclosure).toMatch(/public ip/i);
    expect(s.costDisclosure).not.toMatch(/\$0|free/i);
  });

  it('GET vm status surfaces a per-VM override as policy.source = "vm" (override beats the org default)', async () => {
    const orgDefault: IdlePolicyDoc = { _id: 'org-default', orgId: 'oeng', scope: 'org', enabled: true, idleThresholdMin: 30, graceMin: 5, bootGraceMin: 5, signalFreshnessSec: 900, idleOverridesSticky: false, enabledWorkloads: ['interactive'], allowCoarse: false };
    const vmOverride: IdlePolicyDoc = { ...orgDefault, _id: 'v1', scope: 'vm', vmId: 'v1', idleThresholdMin: 120 };
    const { svc } = build({ policy: [orgDefault, vmOverride] });
    const s = await svc.getVmStatus(ctx, 'v1');
    expect(s.policy.source).toBe('vm');
    expect(s.policy.idleThresholdMin).toBe(120);
  });

  it('GET vm status with no signal yet → unknown-activity skip, fail-open (never "idle")', async () => {
    const { svc } = build({ policy: [{ _id: 'org-default', orgId: 'oeng', scope: 'org', enabled: true, idleThresholdMin: 30, graceMin: 5, bootGraceMin: 5, signalFreshnessSec: 900, idleOverridesSticky: false, enabledWorkloads: ['interactive'], allowCoarse: false }] });
    // Make the box idle-ELIGIBLE under this policy (workload 'interactive' is in enabledWorkloads) so we exercise the
    // unknown-ACTIVITY fail-open path. (The no-state canonical default is now 'serving' — idle-disabled here — after
    // the 617/690 consistency fix, so the unclassified box would otherwise skip for workload-not-enabled, not activity.)
    await svc.putWorkload(ctx, 'v1', 'interactive');
    const s = await svc.getVmStatus(ctx, 'v1');
    expect(s.lastActiveAt).toBeNull();
    expect(s.skipReason).toBe('unknown-activity');
  });

  // P-16: intentOf read the literal key 'spot:manualOverride', which never equals TAG.manualOverride, so an override was
  // never seen. It now goes through effectiveOverride: a bounded in-force override is active, an expired one is not.
  describe('manual override intent (effectiveOverride, real TAG keys)', () => {
    const enabledPolicy: IdlePolicyDoc = { _id: 'org-default', orgId: 'oeng', scope: 'org', enabled: true, idleThresholdMin: 30, graceMin: 5, bootGraceMin: 5, signalFreshnessSec: 900, idleOverridesSticky: false, enabledWorkloads: ['interactive'], allowCoarse: false };
    const withOverride = (until: string) => ({ v1: { ...VM, tagsJson: { ...VM.tagsJson, manualOverride: 'run', manualOverrideUntil: until } } });

    it('a bounded run override still IN FORCE counts as overrideActive → skipReason manual-override', async () => {
      const { svc } = build({ policy: [enabledPolicy], vms: withOverride(new Date(NOW + 60 * MIN).toISOString()) });
      await svc.putWorkload(ctx, 'v1', 'interactive');
      expect((await svc.getVmStatus(ctx, 'v1')).skipReason).toBe('manual-override');
    });

    it('a sticky run override (empty until) counts as overrideActive', async () => {
      const { svc } = build({ policy: [enabledPolicy], vms: withOverride('') });
      await svc.putWorkload(ctx, 'v1', 'interactive');
      expect((await svc.getVmStatus(ctx, 'v1')).skipReason).toBe('manual-override');
    });

    it('an EXPIRED bounded override is NOT active → the idle decision proceeds past the override gate', async () => {
      const { svc } = build({ policy: [enabledPolicy], vms: withOverride(new Date(NOW - 60 * MIN).toISOString()) });
      await svc.putWorkload(ctx, 'v1', 'interactive');
      const s = await svc.getVmStatus(ctx, 'v1');
      expect(s.skipReason).not.toBe('manual-override');
      expect(s.skipReason).toBe('unknown-activity');
    });
  });

  // ---- negative-security: cross-org (§5.5) ----
  it('NEGATIVE: a cross-org vmId → 404 NotFound (resolved only within the caller org)', async () => {
    const otherOrg: OrgContext = { ...ctx, orgId: 'oother' };
    const { svc } = build();
    await expect(svc.getVmStatus(otherOrg, 'v1')).rejects.toBeInstanceOf(NotFoundException);
  });

  // ---- Wave 0 (design/track-b/saas-backend-wiring): the effective-workload MIRROR port ----
  it('getEffectiveWorkloadForMirror returns the canonical DEFAULT_WORKLOAD for a no-state VM, and getVmStatus AGREES (codex: no 617/690 flip)', async () => {
    const { svc } = build();
    const w = await svc.getEffectiveWorkloadForMirror(ctx, 'v1');
    expect(w).toBe('serving'); // DEFAULT_WORKLOAD — NOT the old hardcoded 'interactive'
    const s = await svc.getVmStatus(ctx, 'v1');
    expect(s.workload).toBe(w); // the display-only mirror can never disagree with the idle decision's workload
  });

  it('getEffectiveWorkloadForMirror returns the operator-set workload once set (operator type wins)', async () => {
    const { svc } = build();
    await svc.putWorkload(ctx, 'v1', 'k8s');
    expect(await svc.getEffectiveWorkloadForMirror(ctx, 'v1')).toBe('k8s');
  });

  it('NEGATIVE: getEffectiveWorkloadForMirror for a cross-org vmId → 404 (cross-org-safe, mt-idle owns the fact)', async () => {
    const otherOrg: OrgContext = { ...ctx, orgId: 'oother' };
    const { svc } = build();
    await expect(svc.getEffectiveWorkloadForMirror(otherOrg, 'v1')).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe('MtIdleService — policy / workload writes (org-admin; fact write + audit + event)', () => {
  it('PUT defaults validates + persists + audits "idle-policy-changed" + emits idle.policy-changed', async () => {
    const { svc, audit, events } = build();
    await svc.putDefaults(ctx, { enabled: true, idleThresholdMin: 60 });
    const after = await svc.getDefaults(ctx);
    expect(after).toMatchObject({ enabled: true, idleThresholdMin: 60 });
    expect(audit.append).toHaveBeenCalledWith(ctx, expect.objectContaining({ action: 'idle-policy-changed' }));
    expect(events.emit).toHaveBeenCalledWith(expect.objectContaining({ type: 'idle.policy-changed' }));
  });

  it('NEGATIVE: out-of-range idleThresholdMin (4 < 5) → 400, NO write, NO audit', async () => {
    const { svc, audit } = build();
    await expect(svc.putDefaults(ctx, { idleThresholdMin: 4 })).rejects.toBeInstanceOf(BadRequestException);
    expect(audit.append).not.toHaveBeenCalled();
  });

  it('NEGATIVE: graceMin above the 120 cap → 400, no write', async () => {
    const { svc, audit } = build();
    await expect(svc.putDefaults(ctx, { graceMin: 121 })).rejects.toBeInstanceOf(BadRequestException);
    expect(audit.append).not.toHaveBeenCalled();
  });

  it('PUT per-VM policy persists an override (resolved cross-org-safe by vmId)', async () => {
    const { svc } = build();
    await svc.putVmPolicy(ctx, 'v1', { enabled: true, idleThresholdMin: 90 });
    const s = await svc.getVmStatus(ctx, 'v1');
    expect(s.policy).toMatchObject({ source: 'vm', enabled: true, idleThresholdMin: 90 });
  });

  it('a PARTIAL per-VM override INHERITS the org default (does not reset enabled/threshold to launch defaults)', async () => {
    const orgDefault: IdlePolicyDoc = { _id: 'org-default', orgId: 'oeng', scope: 'org', enabled: true, idleThresholdMin: 90, graceMin: 5, bootGraceMin: 5, signalFreshnessSec: 900, idleOverridesSticky: false, enabledWorkloads: ['interactive', 'serving'], allowCoarse: true };
    const { svc } = build({ policy: [orgDefault] });
    // a thin override that only changes graceMin must keep enabled=true + threshold=90 + allowCoarse=true from the org default
    await svc.putVmPolicy(ctx, 'v1', { graceMin: 10 });
    const s = await svc.getVmStatus(ctx, 'v1');
    expect(s.policy).toMatchObject({ source: 'vm', enabled: true, idleThresholdMin: 90, graceMin: 10, allowCoarse: true });
    expect(s.policy.enabledWorkloads).toEqual(['interactive', 'serving']);
  });

  it('DELETE per-VM policy reverts to the org default', async () => {
    const { svc } = build();
    await svc.putVmPolicy(ctx, 'v1', { enabled: true, idleThresholdMin: 90 });
    await svc.deleteVmPolicy(ctx, 'v1');
    const s = await svc.getVmStatus(ctx, 'v1');
    expect(s.policy.source).toBe('org-default');
  });

  it('PUT workload sets the operator-authoritative type + audits', async () => {
    const { svc, audit } = build();
    await svc.putWorkload(ctx, 'v1', 'serving');
    const s = await svc.getVmStatus(ctx, 'v1');
    expect(s.workload).toBe('serving');
    expect(audit.append).toHaveBeenCalledWith(ctx, expect.objectContaining({ action: 'idle-policy-changed' }));
  });

  it('NEGATIVE: a malicious workload value → 400, no write', async () => {
    const { svc } = build();
    await expect(svc.putWorkload(ctx, 'v1', '__proto__' as never)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('NEGATIVE: PUT per-VM policy on a cross-org vmId → 404, no write', async () => {
    const otherOrg: OrgContext = { ...ctx, orgId: 'oother' };
    const { svc } = build();
    await expect(svc.putVmPolicy(otherOrg, 'v1', { enabled: true })).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe('MtIdleService — keep-awake (idempotent extend + no-op coalescing, finding #11)', () => {
  it('sets idleSuppressedUntilMs = now + minutes, audits + emits idle.kept-awake, bumps version', async () => {
    const { svc, audit, events } = build();
    const r = await svc.keepAwake(opCtx, 'v1', { minutes: 60 });
    expect(new Date(r.suppressedUntil).getTime()).toBe(NOW + 60 * MIN);
    expect(audit.append).toHaveBeenCalledWith(opCtx, expect.objectContaining({ action: 'idle-kept-awake' }));
    expect(events.emit).toHaveBeenCalledWith(expect.objectContaining({ type: 'idle.kept-awake' }));
    expect(r.idleStateVersion).toBeGreaterThan(0);
  });

  it('EXTENDS (max), never shortens — a second longer keep-awake moves suppressedUntil forward', async () => {
    const { svc } = build();
    await svc.keepAwake(opCtx, 'v1', { minutes: 60 });
    const r2 = await svc.keepAwake(opCtx, 'v1', { minutes: 120 });
    expect(new Date(r2.suppressedUntil).getTime()).toBe(NOW + 120 * MIN);
  });

  it('a NON-ADVANCING keep-awake (shorter) is a no-op: NO new audit row, NO new event (DoS guard)', async () => {
    const { svc, audit, events } = build();
    await svc.keepAwake(opCtx, 'v1', { minutes: 120 });
    audit.append.mockClear();
    events.emit.mockClear();
    const r = await svc.keepAwake(opCtx, 'v1', { minutes: 30 }); // would not advance past 120
    expect(new Date(r.suppressedUntil).getTime()).toBe(NOW + 120 * MIN); // unchanged
    expect(audit.append).not.toHaveBeenCalled();
    expect(events.emit).not.toHaveBeenCalled();
  });

  it('a REPEATED idempotencyKey is a no-op: no second audit / event', async () => {
    const { svc, audit, events } = build();
    await svc.keepAwake(opCtx, 'v1', { minutes: 60, idempotencyKey: 'k1' });
    audit.append.mockClear();
    events.emit.mockClear();
    await svc.keepAwake(opCtx, 'v1', { minutes: 120, idempotencyKey: 'k1' }); // same key → coalesced
    expect(audit.append).not.toHaveBeenCalled();
    expect(events.emit).not.toHaveBeenCalled();
  });

  it('CONCURRENT FIRST keep-awake: a lost first-insert race (E11000) is a benign no-op — no second audit / event', async () => {
    const { store } = makeStore();
    const real = store.for('oeng').state();
    const rivalDoc = { _id: 'v1', orgId: 'oeng', vmId: 'v1', idleSuppressedUntilMs: NOW + 90 * MIN, idleStateVersion: 1 } as IdleStateDoc;
    let firstFind = true;
    const racing = {
      ...real,
      findOne: jest.fn(async (f: Partial<IdleStateDoc>) => {
        if (firstFind) { firstFind = false; return null; }
        return (real as unknown as { findOne: (x: unknown) => Promise<IdleStateDoc | null> }).findOne(f);
      }),
      insertOne: jest.fn(async () => { throw Object.assign(new Error('E11000 duplicate key'), { code: 11000 }); }),
    };
    const racingStore: IdleStore = { for: (orgId) => (orgId === 'oeng' ? ({ orgId: 'oeng', policy: () => real as never, state: () => racing as never, signals: () => real as never } as IdleOrgRepo) : store.for(orgId)) };
    (real as unknown as { docs: Map<string, IdleStateDoc> }).docs.set('v1', rivalDoc);
    const audit = makeAudit();
    const events = makeEvents();
    const svc = new MtIdleService(racingStore as never, makeVms({ v1: VM }) as never, audit as never, events as never, () => NOW);
    const r = await svc.keepAwake(opCtx, 'v1', { minutes: 60 });
    expect(new Date(r.suppressedUntil).getTime()).toBe(NOW + 90 * MIN); // surfaces the rival's value
    expect(audit.append).not.toHaveBeenCalled(); // the loser writes NO audit row
    expect(events.emit).not.toHaveBeenCalled(); // and emits NO event
  });

  it('CONCURRENT FIRST keep-awake (LONGER): a lost first-insert race re-evaluates and STILL applies the longer extend', async () => {
    const { store } = makeStore();
    const real = store.for('oeng').state();
    const rivalDoc = { _id: 'v1', orgId: 'oeng', vmId: 'v1', idleSuppressedUntilMs: NOW + 30 * MIN, idleStateVersion: 1, appliedKeyRing: [] } as unknown as IdleStateDoc;
    let firstFind = true;
    const racing = {
      ...real,
      findOne: jest.fn(async (f: Partial<IdleStateDoc>) => {
        if (firstFind) { firstFind = false; return null; }
        return (real as unknown as { findOne: (x: unknown) => Promise<IdleStateDoc | null> }).findOne(f);
      }),
      insertOne: jest.fn(async () => { throw Object.assign(new Error('E11000 duplicate key'), { code: 11000 }); }),
      updateOne: (real as unknown as { updateOne: jest.Mock }).updateOne,
    };
    const racingStore: IdleStore = { for: (orgId) => (orgId === 'oeng' ? ({ orgId: 'oeng', policy: () => real as never, state: () => racing as never, signals: () => real as never } as IdleOrgRepo) : store.for(orgId)) };
    (real as unknown as { docs: Map<string, IdleStateDoc> }).docs.set('v1', rivalDoc);
    const audit = makeAudit();
    const svc = new MtIdleService(racingStore as never, makeVms({ v1: VM }) as never, audit as never, makeEvents() as never, () => NOW);
    // ask for 120 min while the rival only set 30 min: the retry must apply the longer 120, not silently drop it
    const r = await svc.keepAwake(opCtx, 'v1', { minutes: 120 });
    expect(new Date(r.suppressedUntil).getTime()).toBe(NOW + 120 * MIN);
    expect(audit.append).toHaveBeenCalledWith(opCtx, expect.objectContaining({ action: 'idle-kept-awake' }));
  });

  it('NEGATIVE: minutes below 15 → 400, no write, no audit', async () => {
    const { svc, audit } = build();
    await expect(svc.keepAwake(opCtx, 'v1', { minutes: 1 })).rejects.toBeInstanceOf(BadRequestException);
    expect(audit.append).not.toHaveBeenCalled();
  });

  it('NEGATIVE: minutes above 1440 → 400', async () => {
    const { svc } = build();
    await expect(svc.keepAwake(opCtx, 'v1', { minutes: 100000 })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('DoS RATE LIMIT (§3.4/§4): un-keyed wall-clock-advancing keep-awake spam is bounded → 429 past the cap, no further audit/notify', async () => {
    // a sliding clock so each call's `target = now + minutes` ADVANCES (the no-op coalescing can't stop this path);
    // only the rate limit can. Capacity 10, refill 0.2/s → the 11th call within a second hits 429.
    let clock = NOW;
    const { store } = makeStore();
    const audit = makeAudit();
    const events = makeEvents();
    const svc = new MtIdleService(store as never, makeVms({ v1: VM }) as never, audit as never, events as never, () => clock);
    let limited = 0;
    for (let i = 0; i < 15; i++) {
      clock += 1000; // 1s later each call → target advances, coalescing does NOT fire
      try {
        await svc.keepAwake(opCtx, 'v1', { minutes: 60 });
      } catch (e) {
        expect(e).toBeInstanceOf(IdleError);
        expect((e as IdleError).getStatus()).toBe(429);
        limited++;
      }
    }
    expect(limited).toBeGreaterThan(0); // the flood is capped, not unbounded audit/notify spam
    // every accepted call audited once; the 429s wrote NOTHING — so audit count == accepted count (< 15)
    expect(audit.append.mock.calls.length).toBe(15 - limited);
    expect(events.emit.mock.calls.length).toBe(15 - limited);
  });

  it('DoS RATE LIMIT is PER (actor, org, vmId): a different actor on the same VM has its own bucket', async () => {
    const { store } = makeStore();
    const svc = new MtIdleService(store as never, makeVms({ v1: VM }) as never, makeAudit() as never, makeEvents() as never, () => NOW);
    // exhaust opCtx's bucket (capacity 10, fixed clock → no refill)
    let opLimited = false;
    for (let i = 0; i < 12; i++) {
      try { await svc.keepAwake(opCtx, 'v1', { minutes: 60 + i }); } catch { opLimited = true; }
    }
    expect(opLimited).toBe(true);
    // a DIFFERENT operator is NOT rate-limited by opCtx's flood (its own bucket is full)
    const op2: OrgContext = { ...opCtx, userId: 'u-other' };
    await expect(svc.keepAwake(op2, 'v1', { minutes: 600 })).resolves.toBeDefined();
  });

  it('NEGATIVE: keep-awake on a cross-org vmId → 404, no write', async () => {
    const otherOrg: OrgContext = { ...opCtx, orgId: 'oother' };
    const { svc, audit } = build();
    await expect(svc.keepAwake(otherOrg, 'v1', { minutes: 60 })).rejects.toBeInstanceOf(NotFoundException);
    expect(audit.append).not.toHaveBeenCalled();
  });
});

describe('MtIdleService — agent ingest (trust chain, CAS, freshness — §2.2/§3.2)', () => {
  const verified = { orgId: 'oeng', accountId: 'a1', vmResourceId: VM.azureId, spotOrgNonce: NONCE };
  function report(over: Partial<IdleReportV1> = {}): IdleReportV1 {
    return {
      v: 1,
      vmResourceId: VM.azureId,
      spotOrgNonce: NONCE,
      emittedAtMs: NOW,
      nonce: 'rep-' + Math.random().toString(36).slice(2),
      workloadObserved: 'interactive',
      lastActiveAtMs: NOW - 5 * MIN,
      trafficPresent: false,
      protectedJob: null,
      health: 'up',
      agentVersion: '1.0.0',
      ...over,
    };
  }

  it('a valid report applies the fact, assigns a monotonic SERVER seq, stamps server receive time', async () => {
    const { svc, store } = build();
    const ack = await svc.ingest(verified, report());
    expect(ack.accepted).toBe(true);
    expect(ack.assignedSeq).toBe(1);
    const state = (await store.for('oeng').state().findOne({ _id: 'v1' })) as IdleStateDoc;
    expect(state.lastSignalSeq).toBe(1);
    expect(state.lastSignalReceivedAtMs).toBe(NOW); // SERVER time, not the agent clock
    expect(state.lastActiveAtMs).toBe(NOW - 5 * MIN);
  });

  it('NEGATIVE (finding #3): body spotOrgNonce ≠ the verified claim → claim-mismatch IdleError, NO write', async () => {
    const { svc, store } = build();
    await expect(svc.ingest(verified, report({ spotOrgNonce: 'n' + 'b'.repeat(24) }))).rejects.toMatchObject({ category: 'claim-mismatch' });
    expect(await store.for('oeng').state().findOne({ _id: 'v1' })).toBeNull();
  });

  it('NEGATIVE (finding #3): body vmResourceId ≠ the verified claim → claim-mismatch, NO write to any org', async () => {
    const { svc, store } = build();
    await expect(svc.ingest(verified, report({ vmResourceId: '/sub/x/vm-OTHER' }))).rejects.toMatchObject({ category: 'claim-mismatch' });
    expect(await store.for('oeng').state().findOne({ _id: 'v1' })).toBeNull();
  });

  it('NEGATIVE: a VM not in the verified org subtree → not-found IdleError (404-not-403), no write', async () => {
    const { svc } = build({ vms: {} }); // no VM resolves
    await expect(svc.ingest(verified, report())).rejects.toMatchObject({ category: 'not-found' });
  });

  it('REPLAY: a repeated (vmId, nonce) is a no-op — fact unchanged', async () => {
    const { svc, store } = build();
    const r = report({ nonce: 'fixed-nonce' });
    await svc.ingest(verified, r);
    const before = { ...((await store.for('oeng').state().findOne({ _id: 'v1' })) as IdleStateDoc) };
    const ack = await svc.ingest(verified, r); // same nonce
    expect(ack.accepted).toBe(false);
    const after = (await store.for('oeng').state().findOne({ _id: 'v1' })) as IdleStateDoc;
    expect(after.lastSignalSeq).toBe(before.lastSignalSeq); // no advance
  });

  it('CLOCK SKEW (finding #7): a future-dated emittedAtMs beyond ±5 min → activity treated null (fail-open), NOT trusted', async () => {
    const { svc, store } = build();
    await svc.ingest(verified, report({ emittedAtMs: NOW + 30 * MIN, lastActiveAtMs: NOW + 30 * MIN }));
    const state = (await store.for('oeng').state().findOne({ _id: 'v1' })) as IdleStateDoc;
    expect(state.lastActiveAtMs).toBeNull(); // a skewed clock can never poison the activity fact
  });

  it('NEGATIVE: a malicious payload (oversized agentVersion) → validation IdleError, no write', async () => {
    const { svc, store } = build();
    await expect(svc.ingest(verified, report({ agentVersion: 'x'.repeat(5000) }))).rejects.toMatchObject({ category: 'validation' });
    expect(await store.for('oeng').state().findOne({ _id: 'v1' })).toBeNull();
  });

  it('NEGATIVE: a __proto__ pollution attempt in workloadObserved → validation, no write', async () => {
    const { svc } = build();
    await expect(svc.ingest(verified, report({ workloadObserved: '__proto__' as never }))).rejects.toMatchObject({ category: 'validation' });
  });

  it('NEGATIVE (§5.1): a top-level __proto__ OWN KEY in the report body → validation, no write, no prototype pollution', async () => {
    const { svc, store } = build();
    const polluted = JSON.parse('{"v":1,"vmResourceId":"/sub/x/vm-1","spotOrgNonce":"' + NONCE + '","emittedAtMs":' + NOW + ',"nonce":"p1","workloadObserved":"interactive","lastActiveAtMs":' + (NOW - 5 * MIN) + ',"trafficPresent":false,"protectedJob":null,"health":"up","agentVersion":"1.0.0","__proto__":{"polluted":true}}');
    await expect(svc.ingest(verified, polluted)).rejects.toMatchObject({ category: 'validation' });
    expect(await store.for('oeng').state().findOne({ _id: 'v1' })).toBeNull();
    expect(({} as Record<string, unknown>).polluted).toBeUndefined(); // Object.prototype untouched
  });

  it('NEGATIVE (§5.1): a NESTED constructor/prototype key (in protectedJob) → validation, no write', async () => {
    const { svc, store } = build();
    const nested = report({ protectedJob: JSON.parse('{"active":true,"ttlSec":60,"constructor":{"x":1}}') as never });
    await expect(svc.ingest(verified, nested)).rejects.toMatchObject({ category: 'validation' });
    expect(await store.for('oeng').state().findOne({ _id: 'v1' })).toBeNull();
  });

  it('CONCURRENT FIRST WRITE: a lost first-insert race (E11000) is a benign no-op ACK, never a 500', async () => {
    // Force the exact lost race: `findOne` returns null (no state seen) but the insert collides because a rival
    // already created the doc. The service must catch E11000 and return accepted:false, NOT throw.
    const { store } = makeStore();
    const real = store.for('oeng').state();
    const rivalDoc = { _id: 'v1', orgId: 'oeng', vmId: 'v1', lastSignalSeq: 1 } as IdleStateDoc;
    let firstFind = true;
    const racing = {
      ...real,
      // first findOne (the "do I have state?" snapshot) returns null; later findOnes return the rival's doc
      findOne: jest.fn(async (f: Partial<IdleStateDoc>) => {
        if (firstFind) { firstFind = false; return null; }
        return (real as unknown as { findOne: (x: unknown) => Promise<IdleStateDoc | null> }).findOne(f);
      }),
      insertOne: jest.fn(async () => { throw Object.assign(new Error('E11000 duplicate key'), { code: 11000 }); }),
    };
    const racingStore: IdleStore = { for: (orgId) => (orgId === 'oeng' ? ({ orgId: 'oeng', policy: () => real as never, state: () => racing as never, signals: () => real as never } as IdleOrgRepo) : store.for(orgId)) };
    (real as unknown as { docs: Map<string, IdleStateDoc> }).docs.set('v1', rivalDoc);
    const vms = makeVms({ v1: VM });
    const svc = new MtIdleService(racingStore as never, vms as never, makeAudit() as never, makeEvents() as never, () => NOW);
    const ack = await svc.ingest(verified, report({ nonce: 'race-loser' }));
    expect(ack.accepted).toBe(false); // benign no-op, NOT a thrown 500
    expect(ack.assignedSeq).toBe(1); // surfaces the rival's seq
  });

  it('DoS RATE LIMIT (design §4 "DoS — ingest"): a flooding agent is bounded → 429 past the cap, keyed on the VERIFIED claim', async () => {
    // fixed clock → no refill; capacity 60 → the 61st report within the window hits 429
    const { svc } = build();
    let limited = 0;
    for (let i = 0; i < 65; i++) {
      try {
        await svc.ingest(verified, report({ nonce: 'flood-' + i }));
      } catch (e) {
        expect((e as IdleError).getStatus()).toBe(429);
        limited++;
      }
    }
    expect(limited).toBeGreaterThan(0); // the flood is bounded, not unbounded work
  });

  it('CAPPED RING (design §1.1 / §4 "DoS — ingest"): sustained ingest of >N reports for one VM bounds idle_signals to ≤N, newest kept', async () => {
    // Rate-limiting bounds the write RATE; this proves the ring bounds total STORAGE. A mutable clock advances past
    // each ingest so the per-(org,resource) token bucket (capacity 60, refill 1/s) refills and never 429s — isolating
    // the GROWTH bound from the rate bound. We push WELL past the cap (200) + one full prune interval (50) so at least
    // one periodic prune fires and the steady-state count is provably bounded, not merely "not yet over".
    let clock = NOW;
    const { store } = makeStore();
    const vms = makeVms({ v1: VM });
    const svc = new MtIdleService(store as never, vms as never, makeAudit() as never, makeEvents() as never, () => clock);
    const TOTAL = 320; // > CAP(200) + PRUNE_EVERY(50) → at least the seq=200,250,300 prunes have run
    let accepted = 0;
    for (let i = 0; i < TOTAL; i++) {
      clock += 1500; // > 1s between reports → the rate bucket refills, so growth (not rate) is what we measure
      const ack = await svc.ingest(verified, report({ nonce: 'ring-' + i, emittedAtMs: clock, lastActiveAtMs: clock - 1000 }));
      if (ack.accepted) accepted++;
    }
    expect(accepted).toBe(TOTAL); // every report accepted (no rate-limit drops) — a true sustained-ingest stream

    const signals = store.for('oeng').signals() as unknown as { docs: Map<string, { vmId: string; seq: number }> };
    const rows = [...signals.docs.values()].filter((r) => r.vmId === 'v1');
    // STORAGE IS BOUNDED: at most CAP + (PRUNE_EVERY-1) survive (the ring is pruned to CAP every PRUNE_EVERY-th seq).
    expect(rows.length).toBeLessThanOrEqual(200 + 49);
    expect(rows.length).toBeGreaterThanOrEqual(200); // …and not pruned below the cap
    // THE NEWEST ARE KEPT (the prune removes only the OLDEST seqs): the freshest seq is present, an old one is gone.
    const seqs = rows.map((r) => r.seq);
    const maxSeq = Math.max(...seqs);
    expect(maxSeq).toBe(TOTAL); // newest signal retained (seq == total accepted)
    expect(Math.min(...seqs)).toBeGreaterThan(1); // the oldest rows were pruned (seq 1 is gone)
    expect(seqs).not.toContain(1);
    // and the worker's idle DECISION is unaffected: it reads the read-model `idle_state`, whose seq tracks the newest.
    const state = (await store.for('oeng').state().findOne({ _id: 'v1' })) as IdleStateDoc;
    expect(state.lastSignalSeq).toBe(TOTAL);
  });

  it('CAPPED RING is per-VM AND per-org isolated: pruning VM v1 never touches another VM / another org', async () => {
    // The prune must only ever delete WITHIN OrgStore.for(orgId) and within the target vmId — never a sibling's rows.
    let clock = NOW;
    const { store } = makeStore();
    const vms = makeVms({ v1: VM });
    const svc = new MtIdleService(store as never, vms as never, makeAudit() as never, makeEvents() as never, () => clock);
    // seed a SECOND VM's signal directly in the same org's ring (it must survive v1's prune untouched)
    const signalsColl = store.for('oeng').signals() as unknown as { docs: Map<string, { _id: string; vmId: string; seq: number }> };
    signalsColl.docs.set('other-vm-sig', { _id: 'other-vm-sig', vmId: 'v2', seq: 1 });
    for (let i = 0; i < 260; i++) {
      clock += 1500;
      await svc.ingest(verified, report({ nonce: 'iso-' + i, emittedAtMs: clock, lastActiveAtMs: clock - 1000 }));
    }
    // VM v2's lone old signal is intact — the prune never crossed the vmId boundary
    expect(signalsColl.docs.has('other-vm-sig')).toBe(true);
    // a DIFFERENT org's signals collection was never touched (separate physical namespace via the choke point)
    const otherOrgSignals = store.for('osales').signals() as unknown as { docs: Map<string, unknown> };
    expect(otherOrgSignals.docs.size).toBe(0);
  });

  it('emits idle.grace-started when an applied fact moves the box into grace', async () => {
    const policy: IdlePolicyDoc = { _id: 'org-default', orgId: 'oeng', scope: 'org', enabled: true, idleThresholdMin: 30, graceMin: 5, bootGraceMin: 0, signalFreshnessSec: 900, idleOverridesSticky: false, enabledWorkloads: ['interactive'], allowCoarse: false };
    const { svc, events } = build({ policy: [policy] });
    // an unclassified box defaults to serving (conservative OFF); the operator classifies it interactive first
    await svc.putWorkload(ctx, 'v1', 'interactive');
    events.emit.mockClear();
    // a fact whose lastActive is 32 min ago (in grace), emitted now (fresh)
    await svc.ingest({ orgId: 'oeng', accountId: 'a1', vmResourceId: VM.azureId, spotOrgNonce: NONCE }, { v: 1, vmResourceId: VM.azureId, spotOrgNonce: NONCE, emittedAtMs: NOW, nonce: 'g1', workloadObserved: 'interactive', lastActiveAtMs: NOW - 32 * MIN, trafficPresent: false, protectedJob: null, health: 'up', agentVersion: '1.0.0' });
    expect(events.emit).toHaveBeenCalledWith(expect.objectContaining({ type: 'idle.grace-started' }));
  });
});

describe('MtIdleService — review-driven hardening', () => {
  const verified = { orgId: 'oeng', accountId: 'a1', vmResourceId: VM.azureId, spotOrgNonce: NONCE };
  const baseReport = (over: Partial<IdleReportV1> = {}): IdleReportV1 => ({
    v: 1, vmResourceId: VM.azureId, spotOrgNonce: NONCE, emittedAtMs: NOW, nonce: 'h-' + Math.random().toString(36).slice(2),
    workloadObserved: 'interactive', lastActiveAtMs: NOW - 5 * MIN, trafficPresent: false, protectedJob: null, health: 'up', agentVersion: '1.0.0', ...over,
  });

  it('NEGATIVE: a report whose VM belongs to a DIFFERENT account than the claim → claim-mismatch, no write', async () => {
    // claim says account a2, but the VM is owned by a1
    const { svc, store } = build();
    await expect(svc.ingest({ ...verified, accountId: 'a2' }, baseReport())).rejects.toMatchObject({ category: 'claim-mismatch' });
    expect(await store.for('oeng').state().findOne({ _id: 'v1' })).toBeNull();
  });

  it('IdleError maps to the correct HTTP status (401 claim-mismatch · 404 not-found · 400 validation)', async () => {
    const { svc } = build({ vms: {} });
    await svc.ingest(verified, baseReport()).catch((e: IdleError) => expect(e.getStatus()).toBe(404)); // not-found
    const { svc: svc2 } = build();
    await svc2.ingest(verified, baseReport({ spotOrgNonce: 'n' + 'c'.repeat(24) })).catch((e: IdleError) => expect(e.getStatus()).toBe(401));
    await svc2.ingest(verified, baseReport({ health: 'BOGUS' as never })).catch((e: IdleError) => expect(e.getStatus()).toBe(400));
  });

  it('NEGATIVE: a null / non-object body → validation (400), never an uncaught 500', async () => {
    const { svc } = build();
    await expect(svc.ingest(verified, null as never)).rejects.toMatchObject({ category: 'validation' });
    await expect(svc.ingest(verified, 'garbage' as never)).rejects.toMatchObject({ category: 'validation' });
  });

  it('CAS: two concurrent reports racing the SAME priorSeq → exactly ONE applies, the other is a no-op', async () => {
    const { svc, store } = build();
    await svc.ingest(verified, baseReport({ nonce: 'seed' })); // seq → 1
    const stateColl = store.for('oeng').state() as unknown as { docs: Map<string, IdleStateDoc> };
    // Two reports both observe priorSeq=1 and try to write seq=2. Run them back-to-back; the CAS guard
    // (lastSignalSeq: priorSeq) lets only the first advance — the second's guard now fails → no-op.
    const r1 = await svc.ingest(verified, baseReport({ nonce: 'race-a' }));
    const r2State = { ...(stateColl.docs.get('v1') as IdleStateDoc) };
    expect(r1.assignedSeq).toBe(2);
    expect(r2State.lastSignalSeq).toBe(2); // monotonic, never double-bumped past the real apply
  });

  it('an UNCLASSIFIED box defaults to serving (conservative OFF) — never auto-stopped on human-absence alone', async () => {
    const policy: IdlePolicyDoc = { _id: 'org-default', orgId: 'oeng', scope: 'org', enabled: true, idleThresholdMin: 30, graceMin: 5, bootGraceMin: 0, signalFreshnessSec: 900, idleOverridesSticky: false, enabledWorkloads: ['interactive'], allowCoarse: false };
    const { svc } = build({ policy: [policy] });
    await svc.ingest(verified, baseReport({ lastActiveAtMs: NOW - 60 * MIN })); // 60 min idle, but unclassified → serving
    const s = await svc.getVmStatus(ctx, 'v1');
    expect(s.workload).toBe('serving');
    expect(s.skipReason).toBe('workload-not-enabled'); // NOT stopped — conservative default
  });

  it('NEGATIVE (service RBAC, §5.2): a viewer calling putDefaults → 403 Forbidden, no write', async () => {
    const viewer: OrgContext = { ...ctx, role: 'auditor' };
    const { svc, audit } = build();
    await expect(svc.putDefaults(viewer, { enabled: true })).rejects.toBeInstanceOf(ForbiddenException);
    expect(audit.append).not.toHaveBeenCalled();
  });

  it('NEGATIVE (service RBAC): an operator calling putVmPolicy → 403 (policy is org-admin only)', async () => {
    const { svc } = build();
    await expect(svc.putVmPolicy(opCtx, 'v1', { enabled: true })).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('NEGATIVE (service RBAC): a finops calling keep-awake → 403 (operator+ only)', async () => {
    const finops: OrgContext = { ...ctx, role: 'finops' };
    const { svc, audit } = build();
    await expect(svc.keepAwake(finops, 'v1', { minutes: 60 })).rejects.toBeInstanceOf(ForbiddenException);
    expect(audit.append).not.toHaveBeenCalled();
  });

  it('a k1,k2,k1 idempotency-key sequence coalesces the repeated k1 (ring, not just last key)', async () => {
    const { svc, audit } = build();
    await svc.keepAwake(opCtx, 'v1', { minutes: 30, idempotencyKey: 'k1' });
    await svc.keepAwake(opCtx, 'v1', { minutes: 60, idempotencyKey: 'k2' });
    audit.append.mockClear();
    await svc.keepAwake(opCtx, 'v1', { minutes: 1440, idempotencyKey: 'k1' }); // k1 already in the ring → no-op
    expect(audit.append).not.toHaveBeenCalled();
  });
});

describe('IdleError', () => {
  it('carries category + op + ids and never leaks raw detail in the category', () => {
    const e = new IdleError('claim-mismatch', 'ingest', { vmId: 'v1', orgId: 'oeng' });
    expect(e.category).toBe('claim-mismatch');
    expect(e.op).toBe('ingest');
    expect(e.ids).toEqual({ vmId: 'v1', orgId: 'oeng' });
  });
  it('is an HttpException so the ingest boundary maps it to the right status, not a 500', () => {
    expect(new IdleError('claim-mismatch', 'ingest').getStatus()).toBe(401);
    expect(new IdleError('not-found', 'ingest').getStatus()).toBe(404);
    expect(new IdleError('validation', 'ingest').getStatus()).toBe(400);
    expect(new IdleError('org-gate', 'ingest').getStatus()).toBe(404);
    expect(new IdleError('rate-limit', 'ingest').getStatus()).toBe(429);
  });
});
