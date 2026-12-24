import { BadRequestException, Logger, ValidationPipe } from '@nestjs/common';
import { CreateServerDto } from './mt-vms.controller';
import { MtVmsService } from './mt-vms.service';
import { createPayloadHash } from '../mt-box-templates/create-journey.service';
import type { OrgContext } from '../org.service';
import { MtIdleService } from '../mt-idle/mt-idle.service';

/**
 * UI-F-005 — the create wizard's idle choice (`idle`: 30 | 60 | 'never'; omitted = the organisation default) on POST /mt/vms.
 * Route-level: the DTO under the app's own ValidationPipe. Service-level: a named choice becomes the box's per-VM M9 idle
 * policy from birth through the SAME MtIdleService.putVmPolicy the box page's Idle auto-sleep card reaches.
 */
const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }); // the same as app.setup.ts
const body = { name: 'devbox', accountId: 'a1', region: 'eastus', size: 'Standard_D2as_v5' };
const validate = (value: unknown) => pipe.transform(value, { type: 'body', metatype: CreateServerDto });

describe('POST /mt/vms body — idle (additive, optional)', () => {
  it('happy: every listed idle choice is accepted and kept; a body without it still passes', async () => {
    for (const idle of [30, 60, 'never']) {
      expect(((await validate({ ...body, idle })) as CreateServerDto).idle).toBe(idle);
    }
    expect(((await validate({ ...body })) as CreateServerDto).idle).toBeUndefined();
  });

  it.each([
    ['an unlisted number', { idle: 45 }],
    ['a number as a string', { idle: '30' }],
    ['a boolean', { idle: false }],
  ])('400 with the standard error envelope: %s', async (_n, extra) => {
    const err = await validate({ ...body, ...extra }).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    const res = (err as BadRequestException).getResponse() as { statusCode: number; message: string[] };
    expect(res.statusCode).toBe(400);
    expect(res.message.some((m) => /idle must be one of 30, 60, never/.test(m))).toBe(true);
  });
});

const admin: OrgContext = { userId: 'u1', orgId: 'oeng', role: 'org-admin', subtreeIds: ['oeng'] };
const account = { _id: 'a1', orgId: 'oeng', subscriptionId: 'sub1', azureTenantId: 't1', source: 'sp-secret', spOrgNonce: 'n0123456789abcdef01234567', scopeRg: 'granted-rg' };
const spec = { accountId: 'a1', name: 'devbox', region: 'eastus', size: 'Standard_D2as_v5', maxPrice: -1 };

/**
 * The REAL M9 service over an in-memory idle_policy collection (no Mongo), so the policy the create writes is read back through
 * the same effective-policy view the box page's Idle card shows.
 */
function realIdle(rowOf: () => Record<string, unknown> | undefined) {
  const policies = new Map<string, Record<string, unknown>>();
  const policy = {
    findOne: async (f: { _id: string }) => policies.get(f._id) ?? null,
    updateOne: async (f: { _id: string }, u: { $set: Record<string, unknown> }) => { policies.set(f._id, { ...policies.get(f._id), ...u.$set }); return { matchedCount: 1, modifiedCount: 1 }; },
  };
  const state = { findOne: async () => null };
  const store = { for: (orgId: string) => ({ orgId, state: () => state, policy: () => policy, signals: () => ({}) }) };
  const vms = { get: jest.fn(async (_c: unknown, id: string) => { const r = rowOf(); return r ? { ...r, _id: id } : null; }) };
  const audit = { append: jest.fn(async () => undefined) };
  const events = { emit: jest.fn() };
  return { svc: new MtIdleService(store as never, vms as never, audit as never, events as never, () => Date.parse('2026-12-05T10:00:00Z')), audit };
}

/** The create saga with its seams stubbed (the shape of mt-vms-create-environment.spec.ts); the M9 service is the 15th, appended last. */
function make(idle: unknown, onReserve: (doc: Record<string, unknown>) => void = () => undefined) {
  let row: Record<string, unknown> | undefined;
  const repo = {
    findByName: jest.fn(async () => null),
    get: jest.fn(async (_c: unknown, id: string) => ({ powerState: 'starting', desiredState: 'running', project: null, maxPrice: -1, ...row, _id: id, azureId: 'az' })),
    remove: jest.fn(async () => true),
    markProvisioned: jest.fn(async () => undefined),
    markCreateTimedOut: jest.fn(async () => undefined),
  };
  const accounts = { get: jest.fn(async () => account), stampCapability: jest.fn(async () => undefined) };
  const entitlement = { finishServerAdmission: jest.fn(), reserveServerSlot: jest.fn(async (_o: string, doc: Record<string, unknown>) => { row = doc; onReserve(doc); }) };
  const auditRepo = { append: jest.fn(async () => ({})) };
  const provisioner = { provision: jest.fn(async () => '/subscriptions/mock/resourceGroups/spot-rg/providers/Microsoft.Compute/virtualMachines/devbox') };
  const svc = new MtVmsService(repo as never, accounts as never, entitlement as never, auditRepo as never, provisioner as never,
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, idle as never);
  return { svc, repo };
}
const rowIdOf = (repo: ReturnType<typeof make>['repo']) => (repo.markProvisioned.mock.calls[0] as unknown[])[1] as string;

describe('MtVmsService.createServer — a named idle choice becomes the box\'s idle policy (the same write as the Idle auto-sleep card)', () => {
  it('happy: idle 30 → the box sleeps after 30 min idle from birth, written after the box exists, audited', async () => {
    let row: Record<string, unknown> | undefined;
    const idle = realIdle(() => row);
    const put = jest.spyOn(idle.svc, 'putVmPolicy');
    const m = make(idle.svc, (doc) => { row = doc; });
    const out = await m.svc.createServer(admin, { ...spec, idle: 30 } as never);
    const id = rowIdOf(m.repo);
    expect(out).not.toHaveProperty('idleNotApplied'); // applied → nothing to tell
    expect(put).toHaveBeenCalledWith(admin, id, { enabled: true, idleThresholdMin: 30 });
    expect(put.mock.invocationCallOrder[0]).toBeGreaterThan(m.repo.markProvisioned.mock.invocationCallOrder[0]); // the box exists first
    const status = await idle.svc.getVmStatus(admin, id);
    expect(status.policy).toMatchObject({ source: 'vm', enabled: true, idleThresholdMin: 30 });
    expect(idle.audit.append).toHaveBeenCalledWith(admin, expect.objectContaining({ action: 'idle-policy-changed', detail: `vm ${id}` }));
  });

  it('happy: idle never → idle sleep is off for this box', async () => {
    const put = jest.fn(async () => undefined);
    const m = make({ putVmPolicy: put });
    await m.svc.createServer(admin, { ...spec, idle: 'never' } as never);
    expect(put).toHaveBeenCalledWith(admin, rowIdOf(m.repo), { enabled: false });
  });

  it('happy (organisation default): a create without `idle` writes no policy — the box keeps following the org default', async () => {
    const put = jest.fn(async () => undefined);
    const m = make({ putVmPolicy: put });
    const out = await m.svc.createServer(admin, spec as never);
    expect(put).not.toHaveBeenCalled();
    expect(out).not.toHaveProperty('idleNotApplied');
  });

  it('a caller without the policy role: the box is created with the caller\'s ctx (no escalation) and idleNotApplied is answered', async () => {
    const err = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    try {
      const operator: OrgContext = { ...admin, role: 'operator' };
      let row: Record<string, unknown> | undefined;
      const idle = realIdle(() => row);
      const put = jest.spyOn(idle.svc, 'putVmPolicy');
      const m = make(idle.svc, (doc) => { row = doc; });
      const out = await m.svc.createServer(operator, { ...spec, idle: 60 } as never);
      expect(out.name).toBe('devbox');
      expect(put).toHaveBeenCalledWith(operator, expect.any(String), { enabled: true, idleThresholdMin: 60 });
      expect(out.idleNotApplied).toEqual({ requested: 60, reason: 'the idle choice could not be saved' });
      expect((await idle.svc.getVmStatus(admin, rowIdOf(m.repo))).policy.source).toBe('org-default'); // nothing was written
      expect(err).toHaveBeenCalledWith(expect.stringMatching(/applying idle choice 60 failed/));
    } finally {
      err.mockRestore();
    }
  });

  it('the journaled payload hash includes the idle choice; an omitted one keeps the old hash', () => {
    expect(createPayloadHash({ ...spec, idle: 30 })).not.toBe(createPayloadHash({ ...spec, idle: 60 }));
    expect(createPayloadHash({ ...spec, idle: undefined })).toBe(createPayloadHash(spec));
  });
});
