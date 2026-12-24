import { Reflector } from '@nestjs/core';
import { MtIdleController } from './mt-idle.controller';
import { ORG_ROLES_KEY } from '../org-roles.guard';
import type { OrgContext } from '../org.service';

const ctx: OrgContext = { userId: 'u1', orgId: 'oeng', role: 'org-admin', subtreeIds: ['oeng'] };

function makeSvc() {
  return {
    getDefaults: jest.fn().mockResolvedValue({ source: 'org-default', enabled: false }),
    putDefaults: jest.fn().mockResolvedValue({ source: 'org-default', enabled: true }),
    getVmStatus: jest.fn().mockResolvedValue({ vmId: 'v1', phase: 'active' }),
    putVmPolicy: jest.fn().mockResolvedValue({ source: 'vm', enabled: true }),
    deleteVmPolicy: jest.fn().mockResolvedValue(undefined),
    putWorkload: jest.fn().mockResolvedValue(undefined),
    keepAwake: jest.fn().mockResolvedValue({ suppressedUntil: '2026-06-29T12:00:00Z', idleStateVersion: 1 }),
  };
}

describe('MtIdleController — route delegation', () => {
  it('GET defaults → service.getDefaults(ctx)', async () => {
    const svc = makeSvc();
    await new MtIdleController(svc as never).getDefaults(ctx);
    expect(svc.getDefaults).toHaveBeenCalledWith(ctx);
  });
  it('PUT defaults → service.putDefaults(ctx, dto)', async () => {
    const svc = makeSvc();
    await new MtIdleController(svc as never).putDefaults(ctx, { enabled: true });
    expect(svc.putDefaults).toHaveBeenCalledWith(ctx, { enabled: true });
  });
  it('GET vms/:vmId → service.getVmStatus(ctx, vmId)', async () => {
    const svc = makeSvc();
    await new MtIdleController(svc as never).getVmStatus(ctx, 'v1');
    expect(svc.getVmStatus).toHaveBeenCalledWith(ctx, 'v1');
  });
  it('PUT vms/:vmId/policy → service.putVmPolicy(ctx, vmId, dto)', async () => {
    const svc = makeSvc();
    await new MtIdleController(svc as never).putVmPolicy(ctx, 'v1', { enabled: true });
    expect(svc.putVmPolicy).toHaveBeenCalledWith(ctx, 'v1', { enabled: true });
  });
  it('DELETE vms/:vmId/policy → service.deleteVmPolicy(ctx, vmId)', async () => {
    const svc = makeSvc();
    await new MtIdleController(svc as never).deleteVmPolicy(ctx, 'v1');
    expect(svc.deleteVmPolicy).toHaveBeenCalledWith(ctx, 'v1');
  });
  it('PUT vms/:vmId/workload → service.putWorkload(ctx, vmId, workload)', async () => {
    const svc = makeSvc();
    await new MtIdleController(svc as never).putWorkload(ctx, 'v1', { workload: 'serving' });
    expect(svc.putWorkload).toHaveBeenCalledWith(ctx, 'v1', 'serving');
  });
  it('POST vms/:vmId/keep-awake → service.keepAwake(ctx, vmId, dto)', async () => {
    const svc = makeSvc();
    await new MtIdleController(svc as never).keepAwake(ctx, 'v1', { minutes: 60 });
    expect(svc.keepAwake).toHaveBeenCalledWith(ctx, 'v1', { minutes: 60 });
  });
});

describe('MtIdleController — RBAC metadata (re-checked at the service too — §5.2)', () => {
  const reflector = new Reflector();
  const proto = MtIdleController.prototype;

  it('reads are open to any org member (no @OrgRoles on the GETs)', () => {
    expect(reflector.get<string[]>(ORG_ROLES_KEY, proto.getDefaults)).toBeUndefined();
    expect(reflector.get<string[]>(ORG_ROLES_KEY, proto.getVmStatus)).toBeUndefined();
  });

  it('policy / workload writes require org-admin', () => {
    expect(reflector.get<string[]>(ORG_ROLES_KEY, proto.putDefaults)).toEqual(['org-admin']);
    expect(reflector.get<string[]>(ORG_ROLES_KEY, proto.putVmPolicy)).toEqual(['org-admin']);
    expect(reflector.get<string[]>(ORG_ROLES_KEY, proto.deleteVmPolicy)).toEqual(['org-admin']);
    expect(reflector.get<string[]>(ORG_ROLES_KEY, proto.putWorkload)).toEqual(['org-admin']);
  });

  it('keep-awake requires operator OR org-admin (operator+)', () => {
    expect(reflector.get<string[]>(ORG_ROLES_KEY, proto.keepAwake)).toEqual(['org-admin', 'operator']);
  });
});
