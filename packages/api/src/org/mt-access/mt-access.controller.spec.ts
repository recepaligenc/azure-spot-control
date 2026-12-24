import { Reflector } from '@nestjs/core';
import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import { MtAccessController, SetAccessModeDto, SetDefaultsDto } from './mt-access.controller';
import { ORG_ROLES_KEY } from '../org-roles.guard';
import type { OrgContext } from '../org.service';

const ctx: OrgContext = { userId: 'u1', orgId: 'oeng', role: 'org-admin', subtreeIds: ['oeng'] };

function makeSvc() {
  return {
    getAccess: jest.fn().mockResolvedValue({ boxAzureId: 'box-1', accessMode: 'public' }),
    setAccessMode: jest.fn().mockResolvedValue({ boxAzureId: 'box-1', accessMode: 'public' }),
    setDefaults: jest.fn().mockResolvedValue(undefined),
    driftCheck: jest.fn().mockResolvedValue({ status: 'conformant', findings: [] }),
    lockdownPlan: jest.fn().mockResolvedValue({ boxAzureId: 'box-1', result: { ok: true } }),
    lockdownApply: jest.fn().mockResolvedValue({ converged: true }),
    privatePlan: jest.fn().mockResolvedValue({ boxAzureId: 'box-1', plan: null }),
    privateProvision: jest.fn().mockResolvedValue({ infraKind: 'bastion' }),
  };
}

describe('MtAccessController — route delegation (ctx from OrgContext, never a request field)', () => {
  it('GET /mt/vms/:id/access → service.getAccess(ctx, id)', async () => {
    const svc = makeSvc();
    await new MtAccessController(svc as never).getAccess(ctx, 'box-1');
    expect(svc.getAccess).toHaveBeenCalledWith(ctx, 'box-1');
  });
  it('PUT /mt/vms/:id/access-mode → service.setAccessMode(ctx, id, dto, corr)', async () => {
    const svc = makeSvc();
    await new MtAccessController(svc as never).setAccessMode(ctx, 'box-1', { mode: 'public', appPorts: [443] }, 'corr-9');
    expect(svc.setAccessMode).toHaveBeenCalledWith(ctx, 'box-1', { mode: 'public', appPorts: [443] }, 'corr-9');
  });
  it('PUT /mt/vms/:id/access-mode mints a correlation id when the header is absent', async () => {
    const svc = makeSvc();
    await new MtAccessController(svc as never).setAccessMode(ctx, 'box-1', { mode: 'public' }, undefined);
    expect(svc.setAccessMode).toHaveBeenCalledWith(ctx, 'box-1', { mode: 'public' }, expect.stringMatching(/^c[0-9a-f]+$/));
  });
  it('PUT /access/defaults → service.setDefaults(ctx, dto, corr)', async () => {
    const svc = makeSvc();
    await new MtAccessController(svc as never).setDefaults(ctx, { defaultAccessMode: 'public' } as never, 'corr-1');
    expect(svc.setDefaults).toHaveBeenCalledWith(ctx, { defaultAccessMode: 'public' }, 'corr-1');
  });
  it('POST /drift-check → service.driftCheck(ctx, id, corr)', async () => {
    const svc = makeSvc();
    await new MtAccessController(svc as never).driftCheck(ctx, 'box-1', 'corr-1');
    expect(svc.driftCheck).toHaveBeenCalledWith(ctx, 'box-1', 'corr-1');
  });
  it('POST /lockdown-plan → service.lockdownPlan(ctx, id, corr)', async () => {
    const svc = makeSvc();
    await new MtAccessController(svc as never).lockdownPlan(ctx, 'box-1', 'corr-1');
    expect(svc.lockdownPlan).toHaveBeenCalledWith(ctx, 'box-1', 'corr-1');
  });
  it('POST /lockdown-apply → service.lockdownApply(ctx, id, corr)', async () => {
    const svc = makeSvc();
    await new MtAccessController(svc as never).lockdownApply(ctx, 'box-1', 'corr-1');
    expect(svc.lockdownApply).toHaveBeenCalledWith(ctx, 'box-1', 'corr-1');
  });
  it('POST /private-plan → service.privatePlan(ctx, id, corr)', async () => {
    const svc = makeSvc();
    await new MtAccessController(svc as never).privatePlan(ctx, 'box-1', 'corr-1');
    expect(svc.privatePlan).toHaveBeenCalledWith(ctx, 'box-1', 'corr-1');
  });
  it('POST /private-provision → service.privateProvision(ctx, id, corr)', async () => {
    const svc = makeSvc();
    await new MtAccessController(svc as never).privateProvision(ctx, 'box-1', 'corr-1');
    expect(svc.privateProvision).toHaveBeenCalledWith(ctx, 'box-1', 'corr-1');
  });
});

describe('MtAccessController — RBAC metadata (design §7.2; re-checked at the guard, never UI-only)', () => {
  const reflector = new Reflector();
  const roleOf = (method: keyof MtAccessController) =>
    reflector.get<string[] | undefined>(ORG_ROLES_KEY, MtAccessController.prototype[method] as never);

  it('the read (getAccess) requires NO explicit role → any org member (auditor+)', () => {
    expect(roleOf('getAccess')).toBeUndefined();
  });
  it('set-mode / drift-check / plans are operator+ (NOT auditor/finops)', () => {
    for (const m of ['setAccessMode', 'setDefaults', 'driftCheck', 'lockdownPlan', 'privatePlan'] as const) {
      expect(roleOf(m)).toEqual(['org-admin', 'operator']);
    }
  });
  it('the LIVE GATE-D mutators (lockdown-apply / private-provision) are org-admin ONLY', () => {
    expect(roleOf('lockdownApply')).toEqual(['org-admin']);
    expect(roleOf('privateProvision')).toEqual(['org-admin']);
  });
});

describe('SetAccessModeDto — strict validation (negative-security; §5.1 whitelist)', () => {
  it('accepts a valid public-mode body', async () => {
    const errs = await validate(plainToInstance(SetAccessModeDto, { mode: 'public', appPorts: [443] }));
    expect(errs).toHaveLength(0);
  });
  it('rejects an unknown mode value', async () => {
    const errs = await validate(plainToInstance(SetAccessModeDto, { mode: 'banana' }));
    expect(errs.length).toBeGreaterThan(0);
  });
  it('rejects an out-of-range app port (0 / 70000)', async () => {
    expect((await validate(plainToInstance(SetAccessModeDto, { mode: 'public', appPorts: [0] }))).length).toBeGreaterThan(0);
    expect((await validate(plainToInstance(SetAccessModeDto, { mode: 'public', appPorts: [70000] }))).length).toBeGreaterThan(0);
  });
});

describe('SetDefaultsDto — strict validation', () => {
  it('accepts a structured activatorSource object (never a free-text URL — §5 SSRF)', async () => {
    const errs = await validate(plainToInstance(SetDefaultsDto, { defaultAccessMode: 'public', activatorSource: { cloud: 'azure', asgIds: ['/asg/a'] } }));
    expect(errs).toHaveLength(0);
  });
  it('rejects a non-object activatorSource (a free-text bastionUrl string is not honored)', async () => {
    const errs = await validate(plainToInstance(SetDefaultsDto, { defaultAccessMode: 'public', activatorSource: 'http://evil/' as never }));
    expect(errs.length).toBeGreaterThan(0);
  });
});
