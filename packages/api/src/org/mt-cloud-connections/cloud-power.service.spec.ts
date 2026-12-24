import { ConflictException } from '@nestjs/common';
import { CloudPowerService } from './cloud-power.service';
import type { CloudPowerRepo, CloudPowerRecord } from './cloud-power.repo';
import type { CloudConnectionsRepo, CloudConnectionDoc } from './cloud-connections.repo';
import type { AwsControlSdk } from '../../providers/aws/aws-control-sdk';
import type { AwsScheduleSdk } from '../../providers/aws/aws-schedule-sdk';
import type { CloudScheduleAuthorityService } from './cloud-schedule-authority.service';
import type { AwsLiveSdk } from '../../providers/aws/aws-live-sdk';
import type { OrgService, OrgContext } from '../org.service';
import type { MongoAuditRepo } from '../repos/audit.repo';
import type { CloudPowerInputV1, CloudPowerResultV1 } from '../../../../contracts/src/cloud-connections';
import { AwsDispatchNotSent } from '../../providers/aws/aws-adapter-client';
const ctx: OrgContext = { userId: 'u1', orgId: 'o1', role: 'org-admin', subtreeIds: ['o1'] };
const id = 'cc' + 'a'.repeat(24), resourceId = 'arn:aws:ec2:eu-west-1:123456789012:instance/i-123abc';
const input = (): CloudPowerInputV1 => ({ resourceId, action: 'stop', requestId: 'a'.repeat(32), expectedGeneration: 3, expectedPowerVersion: 0, acknowledgeComputeCharges: false });
function harness() {
  const doc = { _id: id, orgId: 'o1', provider: 'aws', status: 'connected', scopeId: '123456789012', regions: ['eu-west-1'], generation: 3,
    aws: { control: { status: 'verified', nonce: 'n' + 'b'.repeat(24), verifiedAt: new Date() } } } as CloudConnectionDoc;
  let record: CloudPowerRecord | null = null, writes = 0;
  const connections = { get: jest.fn(async () => doc), active: jest.fn(async () => true) };
  const ops = {
    claim: jest.fn(async (_ctx: OrgContext, _doc: CloudConnectionDoc, value: CloudPowerInputV1, options?: { adapterPath?: 'node' | 'csharp' }) => {
      if (record) { if (record.action !== value.action) throw new ConflictException('different payload'); return { fresh: false, record }; }
      record = { ...value, _id: 'req:' + value.requestId, connectionId: id, orgId: 'o1', actorUserId: 'u1', generation: 3, status: 'preparing', code: null,
        observedState: null, at: new Date().toISOString(), powerVersion: 1, payloadHash: 'private-hash', nonce: 'private-nonce', lockId: 'private-lock', fencedAt: null,
        ...(options?.adapterPath === 'csharp' ? { adapterPath: 'csharp' as const } : {}) };
      return { fresh: true, record };
    }),
    fence: jest.fn(async () => { if (doc.status !== 'connected' || doc.generation !== 3) throw new ConflictException('connection changed'); record!.fencedAt = new Date(); record!.status = 'dispatching'; }),
    get: jest.fn(async () => record),
    finish: jest.fn(async (_ctx: OrgContext, _record: CloudPowerRecord, status: CloudPowerResultV1['status'], code: string | null, state: string | null) => { if (['preparing', 'dispatching'].includes(record!.status)) Object.assign(record!, { status, code, observedState: state }); return record!; }),
    observe: jest.fn(async (_ctx: OrgContext, _record: CloudPowerRecord, state: string) => { if (record!.status === 'accepted' && state === (record!.action === 'start' ? 'running' : 'stopped')) record!.status = 'observed'; record!.observedState = state; return record!; }),
    pending: jest.fn(async () => ({ version: 1, pending: record })), cancelUnsent: jest.fn(),
  };
  const control = { enabled: jest.fn(() => true), path: jest.fn((): 'node' | 'csharp' => 'node'), executePower: jest.fn(async (_doc: CloudConnectionDoc, _id: string, _action: string, before: () => Promise<void>) => { await before(); writes++; return { status: 'accepted' as const, state: 'stopping' }; }) };
  const reads = { vm: jest.fn(async () => ({ state: 'stopped' })) }, orgs = { resolveContext: jest.fn(async () => ctx) }, audit = { append: jest.fn(async () => undefined) };
  const make = () => new CloudPowerService(connections as unknown as CloudConnectionsRepo, ops as unknown as CloudPowerRepo, control as unknown as AwsControlSdk, reads as unknown as AwsLiveSdk, orgs as unknown as OrgService, audit as unknown as MongoAuditRepo, { enabled: () => false } as AwsScheduleSdk, {} as CloudScheduleAuthorityService);
  return { service: make(), make, doc, ops, control, connections, reads, orgs, audit, writes: () => writes, record: () => record };
}
describe('cloud power application authorization and durable replay protocol', () => {
  it('returns only safe command fields and audits the durable state', async () => {
    const h = harness(), result = await h.service.execute(ctx, id, input());
    expect(result).toMatchObject({ status: 'accepted', powerVersion: 1, observedState: 'stopping' }); expect(h.writes()).toBe(1); expect(h.ops.fence).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(result)).not.toMatch(/private-|payloadHash|nonce|actorUserId|lockId/); expect(h.audit.append).toHaveBeenCalledWith(ctx, expect.objectContaining({ action: 'cloud.power.accepted', providerEventId: `cloud-power:${input().requestId}:accepted` }));
  });
  it('replays the durable receipt after a new service instance without another provider invocation', async () => {
    const h = harness(); const first = await h.service.execute(ctx, id, input()); expect(await h.make().execute(ctx, id, input())).toEqual(first); expect(h.control.executePower).toHaveBeenCalledTimes(1); expect(h.writes()).toBe(1);
  });
  it.each(['viewer', 'auditor', 'finops'])('refuses a current %s despite a forged admin context', async role => {
    const h = harness(); h.orgs.resolveContext.mockResolvedValue({ ...ctx, role }); await expect(h.service.execute(ctx, id, input())).rejects.toMatchObject({ status: 403 }); expect(h.ops.claim).not.toHaveBeenCalled(); expect(h.control.executePower).not.toHaveBeenCalled();
  });
  it('rechecks actor membership immediately before the fence', async () => {
    const h = harness(); h.orgs.resolveContext.mockResolvedValueOnce(ctx).mockResolvedValueOnce({ ...ctx, role: 'viewer' });
    expect(await h.service.execute(ctx, id, input())).toMatchObject({ status: 'failed', code: 'preflight-refused' }); expect(h.ops.fence).not.toHaveBeenCalled(); expect(h.writes()).toBe(0);
  });
  it('refuses stale generation before claiming or calling AWS', async () => {
    const h = harness(); await expect(h.service.execute(ctx, id, { ...input(), expectedGeneration: 2 })).rejects.toMatchObject({ status: 409 }); expect(h.ops.claim).not.toHaveBeenCalled();
  });
  it('never selects another tenant connection', async () => {
    const h = harness(); h.doc.orgId = 'other'; await expect(h.service.execute(ctx, id, input())).rejects.toMatchObject({ status: 404 }); expect(h.control.executePower).not.toHaveBeenCalled();
  });
  it('requires an explicit ongoing-charge acknowledgment for start', async () => {
    const h = harness(); await expect(h.service.execute(ctx, id, { ...input(), action: 'start' })).rejects.toMatchObject({ status: 400 }); expect(h.ops.claim).not.toHaveBeenCalled();
  });
  it('refuses disabled control without looking up any cloud connection', async () => {
    const h = harness(); h.control.enabled.mockReturnValue(false); await expect(h.service.execute(ctx, id, input())).rejects.toMatchObject({ status: 503 }); expect(h.connections.get).not.toHaveBeenCalled();
  });
  it('retains unknown outcomes and does not convert a matching VM state into proof of completion', async () => {
    const h = harness(); h.control.executePower.mockImplementation(async (_d, _r, _a, before) => { await before(); throw new Error('sensitive-network'); });
    expect(await h.service.execute(ctx, id, input())).toMatchObject({ status: 'outcome-unknown', code: 'power-outcome-unknown' });
    expect(await h.make().execute(ctx, id, input())).toMatchObject({ status: 'outcome-unknown' });
    expect(await h.make().observe(ctx, id, input().requestId)).toMatchObject({ status: 'outcome-unknown', observedState: 'stopped' }); expect(h.control.executePower).toHaveBeenCalledTimes(1);
  });
  it('keeps definite preflight failures distinct and sanitized', async () => {
    const h = harness(); h.control.executePower.mockRejectedValue(new Error('sensitive-provider')); const result = await h.service.execute(ctx, id, input()); expect(result).toMatchObject({ status: 'failed', code: 'preflight-refused' }); expect(JSON.stringify(result)).not.toContain('sensitive-'); expect(h.ops.fence).not.toHaveBeenCalled();
  });
  it('does not rewrite an accepted command if the audit projection fails', async () => {
    const h = harness(); h.audit.append.mockRejectedValue(new Error('audit down')); expect(await h.service.execute(ctx, id, input())).toMatchObject({ status: 'accepted' }); expect(h.record()!.status).toBe('accepted');
  });
  it('cannot fence a revoked/generation-changed connection after preflight', async () => {
    const h = harness(), original = h.control.executePower.getMockImplementation()!;
    h.control.executePower.mockImplementation(async (...args) => { h.doc.generation++; return original(...args); });
    expect(await h.service.execute(ctx, id, input())).toMatchObject({ status: 'failed' }); expect(h.writes()).toBe(0);
  });
  it('does not let a reused request ID carry a changed action', async () => {
    const h = harness(); await h.service.execute(ctx, id, input()); await expect(h.service.execute(ctx, id, { ...input(), action: 'start', acknowledgeComputeCharges: true })).rejects.toMatchObject({ status: 409 }); expect(h.writes()).toBe(1);
  });
  it('discards pending status across a connection generation change', async () => {
    const h = harness(); h.connections.active.mockResolvedValue(false); await expect(h.service.pending(ctx, id, resourceId)).rejects.toMatchObject({ status: 409 }); expect(h.control.executePower).not.toHaveBeenCalled();
  });
  // Slice 2 (design/AWS-CSHARP-ADAPTER-PLAN.md §3.3, §4, §5 A5)
  it('records an explicit adapter not-sent after the fence as failed dispatch-not-sent, never outcome-unknown', async () => {
    const h = harness(); h.control.executePower.mockImplementation(async (_d, _r, _a, before) => { await before(); throw new AwsDispatchNotSent('facts-changed'); });
    expect(await h.service.execute(ctx, id, input())).toMatchObject({ status: 'failed', code: 'dispatch-not-sent' });
    expect(h.ops.fence).toHaveBeenCalledTimes(1); expect(h.ops.finish).toHaveBeenLastCalledWith(ctx, expect.anything(), 'failed', 'dispatch-not-sent', null);
  });
  it('pins the path when the record is created and sends that path and the dispatch identity to every phase', async () => {
    const h = harness(); h.control.path.mockReturnValue('csharp');
    await h.service.execute(ctx, id, input());
    expect(h.ops.claim).toHaveBeenCalledWith(ctx, h.doc, input(), expect.objectContaining({ adapterPath: 'csharp' }));
    expect((h.control.executePower.mock.calls[0] as unknown[])[5]).toEqual({ path: 'csharp', orgId: 'o1', recordId: input().requestId });
  });
  it('recovers a csharp record through the adapter after the switch is turned off, and a node record through TypeScript after it is turned on', async () => {
    const h = harness(); h.control.path.mockReturnValue('csharp');
    h.control.executePower.mockImplementation(async (_d, _r, _a, before) => { await before(); throw new Error('lost answer'); });
    expect(await h.service.execute(ctx, id, input())).toMatchObject({ status: 'outcome-unknown' });
    h.control.path.mockReturnValue('node');
    await h.make().observe(ctx, id, input().requestId);
    expect(h.reads.vm).toHaveBeenLastCalledWith(h.doc, resourceId, 'csharp');

    const n = harness(); n.control.executePower.mockImplementation(async (_d, _r, _a, before) => { await before(); throw new Error('lost answer'); });
    await n.service.execute(ctx, id, input()); n.control.path.mockReturnValue('csharp');
    await n.make().observe(ctx, id, input().requestId);
    expect(n.reads.vm).toHaveBeenLastCalledWith(n.doc, resourceId, 'node');
    expect((n.control.executePower.mock.calls[0] as unknown[])[5]).toMatchObject({ path: 'node' });
  });
});
