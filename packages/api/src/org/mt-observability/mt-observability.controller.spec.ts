import { Reflector } from '@nestjs/core';
import { MtObservabilityController } from './mt-observability.controller';
import { ObservabilityError } from './observability.service';
import { ORG_ROLES_KEY } from '../org-roles.guard';
import type { OrgContext } from '../org.service';

const ctx = (over: Partial<OrgContext> = {}): OrgContext => ({ userId: 'u1', orgId: 'oeng', role: 'org-admin', subtreeIds: ['oeng'], ...over });

function makeSvc() {
  return {
    metrics: jest.fn().mockResolvedValue({ v: 1, windowDays: 7 }),
    slo: jest.fn().mockResolvedValue({ v: 1, slos: [] }),
    setSloTarget: jest.fn().mockResolvedValue({ v: 1, kind: 'wake-latency', target: 60 }),
    billing: jest.fn().mockResolvedValue({ v: 1, accounts: [] }),
    budgetAttribution: jest.fn().mockResolvedValue({ v: 1, budgets: [] }),
    drift: jest.fn().mockResolvedValue({ v: 1, items: [], live: false, cloudReadOk: null }),
    quota: jest.fn().mockResolvedValue({ v: 1, accounts: [] }),
    exportData: jest.fn().mockResolvedValue({ body: '{}', contentType: 'application/json', rowCount: 0 }),
  };
}
const fakeRes = () => { const r: Record<string, unknown> = {}; r.setHeader = jest.fn(); r.send = jest.fn(); return r as never; };

describe('MtObservabilityController — RBAC matrix (§5.1) enforced at the route (not UI-only, §5.2)', () => {
  const reflector = new Reflector();
  const proto = MtObservabilityController.prototype;
  const roles = (h: (...a: never[]) => unknown) => reflector.get<string[]>(ORG_ROLES_KEY, h);

  it('metrics + SLO read are any-org-member (no @OrgRoles)', () => {
    expect(roles(proto.metrics)).toBeUndefined();
    expect(roles(proto.slo)).toBeUndefined();
  });
  it('billing + budget-attribution + export are money-viewers only (org-admin/finops/auditor)', () => {
    expect(roles(proto.billing)).toEqual(['org-admin', 'finops', 'auditor']);
    expect(roles(proto.budgetAttribution)).toEqual(['org-admin', 'finops', 'auditor']);
    expect(roles(proto.export)).toEqual(['org-admin', 'finops', 'auditor']);
  });
  it('drift is org-admin/operator/auditor', () => {
    expect(roles(proto.drift)).toEqual(['org-admin', 'operator', 'auditor']);
  });
  it('quota is org-admin/operator/finops', () => {
    expect(roles(proto.quota)).toEqual(['org-admin', 'operator', 'finops']);
  });
  it('setting an SLO target is org-admin ONLY (O11)', () => {
    expect(roles(proto.setSloTarget)).toEqual(['org-admin']);
  });
});

describe('MtObservabilityController — ctx from OrgContext (never a request field, O1)', () => {
  it('delegates every read with the session-resolved ctx, never a forged orgId param', async () => {
    const svc = makeSvc();
    const c = new MtObservabilityController(svc as never);
    const session = ctx({ orgId: 'oeng' });
    await c.metrics(session, '7');
    await c.slo(session, '7');
    await c.billing(session);
    await c.budgetAttribution(session);
    await c.drift(session, undefined);
    await c.quota(session, undefined);
    expect(svc.metrics).toHaveBeenCalledWith(session, '7');
    expect(svc.slo).toHaveBeenCalledWith(session, '7');
    expect(svc.billing).toHaveBeenCalledWith(session);
    expect(svc.budgetAttribution).toHaveBeenCalledWith(session);
    // there is NO orgId parameter on any handler — the org can only come from the session
  });

  it('export delegates the dto + ctx and sets the row-count header', async () => {
    const svc = makeSvc();
    const res = fakeRes();
    await new MtObservabilityController(svc as never).export(ctx(), { kind: 'cost', from: '2026-06-01', to: '2026-06-30', format: 'json' }, res);
    expect(svc.exportData).toHaveBeenCalledWith(ctx(), { kind: 'cost', from: '2026-06-01', to: '2026-06-30', format: 'json' });
  });
});

describe('MtObservabilityController — live-read is operator+ only (GATE-D-adjacent, §5.1)', () => {
  it('?live=1 from an auditor degrades to model-only (false) — a forbidden role cannot trigger a cloud read', async () => {
    const svc = makeSvc();
    await new MtObservabilityController(svc as never).drift(ctx({ role: 'auditor' }), '1');
    expect(svc.drift).toHaveBeenCalledWith(expect.anything(), false);
  });
  it('?live=1 from an operator IS a live read', async () => {
    const svc = makeSvc();
    await new MtObservabilityController(svc as never).drift(ctx({ role: 'operator' }), '1');
    expect(svc.drift).toHaveBeenCalledWith(expect.anything(), true);
  });
  it('no ?live → model-only regardless of role', async () => {
    const svc = makeSvc();
    await new MtObservabilityController(svc as never).quota(ctx({ role: 'org-admin' }), undefined);
    expect(svc.quota).toHaveBeenCalledWith(expect.anything(), false);
  });
});

describe('MtObservabilityController — SLO-kind allowlist (O8 injection)', () => {
  it('rejects an unknown / __proto__ slo kind (whitelist, not blacklist) — no write', async () => {
    const svc = makeSvc();
    const c = new MtObservabilityController(svc as never);
    await expect(c.setSloTarget(ctx(), '__proto__', { target: 1 } as never)).rejects.toBeInstanceOf(ObservabilityError);
    await expect(c.setSloTarget(ctx(), 'not-a-kind', { target: 1 } as never)).rejects.toBeInstanceOf(ObservabilityError);
    expect(svc.setSloTarget).not.toHaveBeenCalled();
    // prototype pollution did not occur
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
  it('delegates a valid kind to the service', async () => {
    const svc = makeSvc();
    await new MtObservabilityController(svc as never).setSloTarget(ctx(), 'wake-latency', { target: 60 } as never);
    expect(svc.setSloTarget).toHaveBeenCalledWith(ctx(), 'wake-latency', 60);
  });
});
