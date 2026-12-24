import { AzureInteractiveVmService } from './azure-interactive-vm.service';
import { AzureInteractiveConnectService } from '../mt-onboarding/azure-interactive-connect.service';
import { MongoAuditRepo } from '../repos/audit.repo';
import type { OrgContext } from '../org.service';
const id = '/subscriptions/sub/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/spot';
const actor = { userId: 'u1', orgId: 'o1', session: 'api:s1' };
const ctx = { userId: 'u1', orgId: 'o1', role: 'org-admin', subtreeIds: ['o1'] } as OrgContext;
function fixture(properties: object = { priority: 'Spot' }, tags = {}) {
  const guard = jest.fn();
  const connections = { operationGuard: jest.fn().mockReturnValue(guard), enroll: jest.fn(), vmRequest: jest.fn().mockResolvedValue({ status: 200, body: { id, name: 'spot', properties, tags } }), enrolled: jest.fn().mockReturnValue(true) };
  const audit = { append: jest.fn().mockResolvedValue(undefined) };
  const service = new AzureInteractiveVmService(connections as unknown as AzureInteractiveConnectService, audit as unknown as MongoAuditRepo);
  return { connections, audit, service, guard };
}
it('audit intent failure prevents the Azure write', async () => {
  const f = fixture(); f.audit.append.mockRejectedValue(new Error('database down'));
  await expect(f.service.power(ctx, actor, 'c1', id, 'start')).rejects.toThrow('database down');
  expect(f.connections.vmRequest).toHaveBeenCalledTimes(1); // read only
});
it('accepted Azure write remains submitted when final audit persistence fails', async () => {
  const f = fixture(); f.connections.vmRequest.mockResolvedValueOnce({ status: 200, body: { id, properties: { priority: 'Spot' } } }).mockResolvedValueOnce({ status: 202, body: {} });
  f.audit.append.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('database down'));
  await expect(f.service.power(ctx, actor, 'c1', id, 'stop')).resolves.toEqual({ action: 'stop', status: 'submitted', auditRecorded: false });
  expect(f.connections.vmRequest).toHaveBeenLastCalledWith(actor, 'c1', id, 'deallocate');
});
it.each([{ priority: 'Regular' }, { priority: 'Spot', managed: true }])('unsupported/externally managed VMs cannot be powered: %j', async example => {
  const f = fixture({ priority: example.priority }, example.managed ? { managedBy: 'worker' } : {});
  await expect(f.service.power(ctx, actor, 'c1', id, 'start')).rejects.toThrow();
  expect(f.connections.vmRequest).toHaveBeenCalledTimes(1); expect(f.audit.append).not.toHaveBeenCalled();
});
it('overlapping power calls for one VM issue only one write', async () => {
  const f = fixture(); let release!: () => void;
  f.audit.append.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve(undefined); }));
  const first = f.service.power(ctx, actor, 'c1', id, 'start');
  // Advance through the resource verification to the blocked intent write.
  while (!release) await Promise.resolve();
  await expect(f.service.power(ctx, actor, 'c1', id, 'stop')).rejects.toThrow('in progress');
  release(); await first;
  expect(f.connections.vmRequest).toHaveBeenCalledTimes(2);
});
it.each(['power', 'enroll'] as const)('%s cannot resume after configuration changed while audit was pending', async operation => {
  const f = fixture();
  f.audit.append.mockImplementationOnce(async () => { f.guard.mockImplementation(() => { throw new Error('connection changed'); }); });
  const result = operation === 'power' ? f.service.power(ctx, actor, 'c1', id, 'start') : f.service.enroll(ctx, actor, 'c1', id);
  await expect(result).rejects.toThrow('connection changed');
  expect(f.connections.vmRequest).toHaveBeenCalledTimes(1);
  expect(f.connections.enroll).not.toHaveBeenCalled();
});
it('power rechecks enrollment after its durable audit await', async () => {
  const f = fixture();
  f.audit.append.mockImplementationOnce(async () => { f.connections.enrolled.mockReturnValue(false); });
  await expect(f.service.power(ctx, actor, 'c1', id, 'start')).rejects.toThrow('Enable manual control');
  expect(f.connections.vmRequest).toHaveBeenCalledTimes(1);
});

// codex 2026-10-21 R4-1 — Azure tag NAMES are case-insensitive. An exact `tags.managedBy` read let a `ManagedBy`
// spelling through, and enroll + power then acted on a VM another tool or workspace manages.
it.each([
  ['another tool\'s marker in another casing', { ManagedBy: 'other-tool' }],
  ['this platform\'s marker in another casing', { MANAGEDBY: 'spot-gatekeeper', SpotOrg: 'n' + 'f'.repeat(24) }],
  ['a workspace claim that outlived its managedBy', { spotOrg: 'n' + 'f'.repeat(24) }],
])('a VM with %s is not manageable — enroll and power refuse with zero Azure writes', async (_label, tags) => {
  const f = fixture({ priority: 'Spot' }, tags);
  expect((await f.service.details(actor, 'c1', id)).manageable).toBe(false);
  await expect(f.service.enroll(ctx, actor, 'c1', id)).rejects.toThrow(/managed by another/);
  await expect(f.service.power(ctx, actor, 'c1', id, 'stop')).rejects.toThrow(/managed by another/);
  expect(f.connections.vmRequest.mock.calls.every((c: unknown[]) => c.length < 4)).toBe(true); // reads only — no start/deallocate
  expect(f.connections.enroll).not.toHaveBeenCalled();
});
it('a blank ownership tag is no owner — the VM stays manageable', async () => {
  const f = fixture({ priority: 'Spot' }, { managedBy: '', spotOrg: '  ' });
  expect((await f.service.details(actor, 'c1', id)).manageable).toBe(true);
});
