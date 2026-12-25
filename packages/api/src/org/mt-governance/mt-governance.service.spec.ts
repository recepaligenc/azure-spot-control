import { BoxActivityRegistry } from '../mt-vms/box-activity-registry';
import { LedgerToken } from '../ownership/ownership-ledger';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { MtGovernanceService, discoveryStatusOf } from './mt-governance.service';
import { ClaimRefusedBeforeWriteError } from '../../azure/azure-error';
import { LiveTagWriteGatedError } from '../../azure/live-tag-write-gate';
import { OwnershipWriteAnswerError } from '../../azure/ownership-write-token';
import { DiskTagPollPendingError } from '../../azure/azure-disk.service';
import type { OrgContext } from '../org.service';
import { OwnershipOperationsService } from '../ownership/ownership-operations.service';
import { opsFakeRepo } from '../ownership/__test-support__/ops-fake-repo';
import { REFUSAL_WORDS, type RecoveryReason } from '../ownership/recovery-proof';

const NONCE = 'n' + 'a'.repeat(24);
const ctx: OrgContext = { userId: 'u', orgId: 'oeng', role: 'org-admin', subtreeIds: ['oeng'] };
const ACC = { orgId: 'oeng', _id: 'a1', subscriptionId: 'sub-1', spOrgNonce: NONCE, name: 'eng-acct', source: 'sp-secret' };
const REF = { subscriptionId: 'sub-1', tenantId: 't', source: 'sp' };
const SPOT_VM = { azureId: '/subscriptions/sub-1/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/box', name: 'box', resourceGroup: 'rg', region: 'eastus', size: 'Standard_F4s_v2', priority: 'Spot', isSpot: true, powerState: 'running' };
const KEY = SPOT_VM.azureId.toLowerCase();

/** A stored registry document in the shape the repository writes (the in-memory fake interprets it). */
function storedDoc(over: Record<string, unknown> & { op?: Record<string, unknown> } = {}) {
  const { op, ...rest } = over;
  const t = new Date();
  return {
    _id: KEY, orgId: 'oeng', accountId: 'a1', state: 'op', gen: 1, nonce: 'att-held', claimedAt: t, receipts: [],
    azure: { resourceId: KEY, subscriptionId: 'sub-1', resourceGroup: 'rg', name: 'box' },
    op: op === undefined ? undefined : {
      id: 'op-held', request: 'adopt', attempt: 'att-held', step: 0, phase: 'accepted', startedAt: t, renewedAt: t, maxAgeAt: new Date(t.getTime() + 30 * 60_000),
      actor: 'user:u', target: {}, prior: { state: 'absent' }, writes: [], ...op,
    },
    ...rest,
  };
}
const confirmedDoc = (orgId = 'oeng') => ({ _id: KEY, orgId, accountId: 'a1', state: 'confirmed', gen: 3, nonce: 'none', claimedAt: new Date(), receipts: [], azure: { resourceId: KEY, subscriptionId: 'sub-1', resourceGroup: 'rg', name: 'box' } });

type Row = { _id: string; azureId: string; priority?: string; deleting?: string; accountId?: string; name?: string; vmId?: string; quarantinedAt?: Date | null; quarantineReason?: string | null; quarantineVersion?: number };
function make(over: { accounts?: unknown[]; unmanaged?: unknown[]; listThrows?: boolean | Error; claimThrows?: boolean; managedTags?: Record<string, string>; boxRows?: Row[]; doc?: Record<string, unknown> | null; scan?: 'none' | 'found' | 'unknown'; live?: Record<string, unknown> | null } = {}) {
  const accounts = { list: jest.fn().mockResolvedValue('accounts' in over ? over.accounts : [ACC]) };
  const audit = { append: jest.fn(), prepare: jest.fn() };
  const creds = { toAccountRef: jest.fn().mockReturnValue(REF) };
  const compute = {
    listUnmanagedVms: jest.fn().mockImplementation(async () => {
      if (over.listThrows) throw over.listThrows instanceof Error ? over.listThrows : new Error('expired secret');
      return 'unmanaged' in over ? over.unmanaged : [SPOT_VM];
    }),
    claimUnmanagedVm: jest.fn().mockImplementation(async () => { if (over.claimThrows) throw new Error('VM is already managed — adoption refused (it was claimed concurrently)'); }),
    getPrimaryNicId: jest.fn().mockResolvedValue('/sub/x/nics/nic-1'),
    // an unconditional tag merge — the call the conditional adoption path must never make
    mergeTags: jest.fn(),
    // for the REPAIR path: by default the VM is not separately managed (null) unless the test provides live tags
    getManagedVm: jest.fn().mockResolvedValue('managedTags' in over ? { tags: over.managedTags } : null),
    // the raw read (observeVm, and the tag-drift recovery proof): by default what `managedTags` says, as a spot machine
    // whose instance id is the one the re-adopt rows carry; `live: null` = the VM is gone
    getVmIdentityTags: jest.fn().mockResolvedValue('live' in over ? over.live : { azureId: SPOT_VM.azureId, name: 'box', tags: over.managedTags ?? {}, instanceId: 'inst-1', priority: 'spot' }),
    recoverOwnershipTags: jest.fn(),
  };
  const disk = { stampOrgOnVmDisks: jest.fn(), resumeDiskTagPoller: jest.fn() };
  const network = { stampOrgOnPublicIp: jest.fn() };
  // LIFE-1: the adopt/repair fence reads the org's box row by ARM id in any casing; `boxRows` is what it holds in a test
  const boxRows = over.boxRows ?? [];
  const vmsRepo = {
    getByAzureIdAnyCase: jest.fn(async (_c: unknown, id: string) => boxRows.find((r) => r.azureId.toLowerCase() === id.toLowerCase()) ?? null),
    get: jest.fn(async (_c: unknown, id: string) => boxRows.find((r) => r._id === id) ?? null),
    getInSession: jest.fn(async (_c: unknown, id: string) => boxRows.find((r) => r._id === id) ?? null),
    // a SPY with a default outcome: re-adopt must clear only through the episode-bound writer (OCT-R3-01), inside the fenced step
    clearQuarantineIfUnchanged: jest.fn(async (_c: unknown, _id: string, _baseline: number, _session?: unknown) => true),
  };
  const connectionMetrics = { recordExpressInventory: jest.fn().mockResolvedValue(true) };
  const boxActivity = new BoxActivityRegistry();
  const registry = opsFakeRepo('doc' in over ? over.doc ?? null : null);
  // billing: the in-memory admission set, with the real service's duplicate rule for `admit` and the reuse rule of §13.8
  const pending = new Set<string>();
  const admissions = {
    prepare: jest.fn().mockResolvedValue('root'),
    admitOrReuse: jest.fn(async (orgId: string, kind: string, id: string) => { const a = `${orgId}:${kind}:${id.toLowerCase()}`; pending.add(a); return { rootOrgId: 'root', admissionId: a }; }),
    finishResource: jest.fn(async (orgId: string, kind: string, id: string) => { pending.delete(`${orgId}:${kind}:${id.toLowerCase()}`); }),
    discovered: jest.fn(async () => { for (const p of [...pending]) pending.delete(p); }),
  };
  const ops = new OwnershipOperationsService(registry.repo as never, {} as never, admissions as never, audit as never, disk as never);
  const stores = { scanMirrorsFor: jest.fn().mockResolvedValue({ result: over.scan ?? 'none', instanceIdKnown: true, orgsScanned: 2 }) };
  const orgs = { listOrgIdsPage: jest.fn() };
  const svc = new MtGovernanceService(accounts as never, audit as never, creds as never, compute as never, disk as never, network as never, vmsRepo as never, boxActivity, ops, orgs as never, stores as never, connectionMetrics as never);
  return { svc, accounts, audit, creds, compute, disk, network, connectionMetrics, boxActivity, vmsRepo, registry, admissions, pending, ops, stores };
}
/** The audit rows written with this action (the fenced steps pass the transaction session as a third argument). */
const rows = (h: { audit: { append: jest.Mock } }, action: string) => h.audit.append.mock.calls.filter((c) => c[1].action === action).map((c) => c[1] as { detail: string; vmAzureId: string; providerEventId?: string });
const SESSION = expect.anything();

describe('MtGovernanceService — org-scoped governance / adoption (Wave 3 port + GAP-CONN A2)', () => {
  it('listUnmanaged aggregates across THIS org\'s accounts', async () => {
    const acc2 = { ...ACC, _id: 'a2', subscriptionId: 'sub-2' };
    const { svc, accounts, compute } = make({ accounts: [ACC, acc2] });
    const out = await svc.listUnmanaged(ctx);
    expect(accounts.list).toHaveBeenCalledWith(ctx); // org-scoped
    expect(compute.listUnmanagedVms).toHaveBeenCalledTimes(2);
    expect(out).toHaveLength(2); // one SPOT_VM per account
  });

  it('listUnmanaged is best-effort — an unreadable account is skipped, not fatal', async () => {
    const { svc } = make({ listThrows: true });
    expect(await svc.listUnmanaged(ctx)).toEqual([]); // the throwing account is skipped, returns empty (no crash)
  });

  // ── GAP-CONN A2: the account-honest report ────────────────────────────────────────────────────────────────
  it('unmanagedReport records a complete empty inventory using the exact context and stored account', async () => {
    const account = { ...ACC, source: 'express-app', credentialGeneration: 4, scopeRg: 'limited-rg' };
    const h = make({ accounts: [account], unmanaged: [] });
    h.compute.listUnmanagedVms.mockImplementation(async () => {
      expect(h.connectionMetrics.recordExpressInventory).not.toHaveBeenCalled();
      return [];
    });

    const report = await h.svc.unmanagedReport(ctx);

    expect(report).toEqual({ vms: [], accounts: [{ accountId: account._id, name: account.name, nameGeneration: 1, status: 'ok', vmCount: 0 }] });
    expect(h.connectionMetrics.recordExpressInventory).toHaveBeenCalledTimes(1);
    expect(h.connectionMetrics.recordExpressInventory).toHaveBeenCalledWith(ctx, account);
    expect(h.connectionMetrics.recordExpressInventory.mock.calls[0][1]).toBe(account);
  });

  it('unmanagedReport does not mark runtime inventory when full enumeration rejects', async () => {
    const h = make({ accounts: [{ ...ACC, source: 'express-app', credentialGeneration: 4 }], listThrows: Object.assign(new Error('later page unavailable'), { statusCode: 503 }) });

    const report = await h.svc.unmanagedReport(ctx);

    expect(h.compute.listUnmanagedVms).toHaveBeenCalledTimes(1);
    expect(h.connectionMetrics.recordExpressInventory).not.toHaveBeenCalled();
    expect(report.vms).toEqual([]);
    expect(report.accounts[0].status).not.toBe('ok');
  });

  it('unmanagedReport binds every VM to its DISCOVERING account and reports ok rows with vmCount', async () => {
    const acc2 = { ...ACC, _id: 'a2', subscriptionId: 'sub-2' };
    const { svc } = make({ accounts: [ACC, acc2] });
    const report = await svc.unmanagedReport(ctx);
    expect(report.vms).toHaveLength(2);
    expect(report.vms.map((v) => v.accountId).sort()).toEqual(['a1', 'a2']);
    expect(report.accounts).toEqual([
      { accountId: 'a1', name: 'eng-acct', nameGeneration: 1, status: 'ok', vmCount: 1 },
      { accountId: 'a2', name: 'eng-acct', nameGeneration: 1, status: 'ok', vmCount: 1 },
    ]);
  });

  it('unmanagedReport surfaces a failing account as a categorized status row — NEVER a silent empty', async () => {
    const forbidden = Object.assign(new Error('AuthorizationFailed'), { statusCode: 403 });
    const { svc } = make({ listThrows: forbidden });
    const report = await svc.unmanagedReport(ctx);
    expect(report.vms).toEqual([]);
    expect(report.accounts).toEqual([
      expect.objectContaining({ accountId: 'a1', status: 'forbidden', vmCount: 0, reason: expect.stringContaining('permission') }),
    ]);
  });

  it('unmanagedReport: one failing account does not hide the healthy one (partial result, both rows present)', async () => {
    const acc2 = { ...ACC, _id: 'a2', subscriptionId: 'sub-2', name: 'ops-acct' };
    const { svc, compute } = make({ accounts: [ACC, acc2] });
    compute.listUnmanagedVms
      .mockRejectedValueOnce(Object.assign(new Error('expired'), { statusCode: 401 }))
      .mockResolvedValueOnce([SPOT_VM]);
    const report = await svc.unmanagedReport(ctx);
    expect(report.vms).toEqual([{ ...SPOT_VM, accountId: 'a2' }]);
    expect(report.accounts).toEqual([
      expect.objectContaining({ accountId: 'a1', status: 'token-error', vmCount: 0 }),
      expect.objectContaining({ accountId: 'a2', status: 'ok', vmCount: 1 }),
    ]);
  });

  it('discoveryStatusOf maps the error taxonomy deterministically (401→token-error · 403→forbidden · network→transient · else→unavailable)', () => {
    expect(discoveryStatusOf(Object.assign(new Error('x'), { statusCode: 401 }))).toBe('token-error');
    expect(discoveryStatusOf(Object.assign(new Error('x'), { statusCode: 403 }))).toBe('forbidden');
    expect(discoveryStatusOf(Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ETIMEDOUT' }))).toBe('transient');
    expect(discoveryStatusOf(Object.assign(new Error('x'), { statusCode: 404 }))).toBe('unavailable');
    expect(discoveryStatusOf(new Error('something opaque'))).toBe('unavailable');
  });

  // ── the registry document decides BEFORE Azure is read (§13.6.1) ──────────────────────────────────────────
  it('a VM already claimed by ANOTHER org in the registry is refused BEFORE any Azure write (the registry arbiter)', async () => {
    const { svc, compute, registry } = make({ doc: confirmedDoc('other-org') });
    await expect(svc.adopt(ctx, 'a1', SPOT_VM.azureId, 'user:u')).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/another organization/) });
    expect(compute.listUnmanagedVms).not.toHaveBeenCalled(); // not even a read of Azure
    expect(compute.claimUnmanagedVm).not.toHaveBeenCalled();
    expect(registry.doc()).toMatchObject({ orgId: 'other-org', state: 'confirmed' }); // untouched
  });

  it('a FAILED Azure claim that proves no write took the failed edge: the prior shape is restored (absent → removed), the original error comes back, a failure fact is written', async () => {
    const { svc, registry, audit } = make({ claimThrows: true });
    await expect(svc.adopt(ctx, 'a1', SPOT_VM.azureId, 'user:u')).rejects.toThrow(/already managed/);
    expect(registry.doc()).toBeNull(); // the compensation ran: no squatting, an adopt retry stays possible
    expect(rows({ audit }, 'adopt-refused')).toHaveLength(1);
    expect(rows({ audit }, 'adopt')).toEqual([]);
  });

  it('a successful adopt ends with ONE confirmed registry document owned by THIS org, and one success fact', async () => {
    const h = make();
    await h.svc.adopt(ctx, 'a1', SPOT_VM.azureId, 'user:u');
    expect(h.connectionMetrics.recordExpressInventory).toHaveBeenCalledWith(ctx, ACC);
    expect(h.registry.doc()).toMatchObject({ orgId: ctx.orgId, state: 'confirmed' });
    expect(h.registry.doc()!.op).toBeUndefined();
    expect(h.registry.doc()!.receipts).toEqual([expect.objectContaining({ request: 'adopt', outcome: 'adopted' })]);
    expect(rows(h, 'adopt')).toHaveLength(1);
    expect(rows(h, 'adopt')[0].providerEventId).toMatch(/^op:.+:recorded$/);
  });

  it('a LIVE same-org operation → 409 carrying its operation id (no second concurrent Azure claim); an ENDED one is taken over and finished (no permanent squat)', async () => {
    const live = make({ doc: storedDoc({ op: {} }) });
    const err = await live.svc.adopt(ctx, 'a1', SPOT_VM.azureId, 'user:u').then(() => null, (e: unknown) => e) as { status: number; response: Record<string, unknown> };
    expect(err.status).toBe(409);
    expect(err.response).toMatchObject({ code: 'ownership-op-in-progress', operationId: 'op-held', request: 'adopt' });
    expect(live.compute.claimUnmanagedVm).not.toHaveBeenCalled();
    const ended = make({ doc: storedDoc({ op: { attempt: 'none', phase: 'accepted' } }) });
    await ended.svc.adopt(ctx, 'a1', SPOT_VM.azureId, 'user:u');
    expect(ended.registry.doc()).toMatchObject({ state: 'confirmed', orgId: ctx.orgId });
    expect(ended.registry.doc()!.receipts[0].opId).toBe('op-held'); // the SAME operation id was finished, not a new one
  });

  it('a takeover cannot be undone by the attempt it replaced: when the fence moved, the error path writes nothing and the document is left to its new owner', async () => {
    const h = make();
    h.compute.claimUnmanagedVm.mockImplementation(async () => {
      const d = h.registry.doc()!; d.op.attempt = 'att-successor'; h.registry.put(d); // another attempt took over mid-flight
      throw new Error('socket hang up');
    });
    await expect(h.svc.adopt(ctx, 'a1', SPOT_VM.azureId, 'user:u')).rejects.toThrow();
    expect(h.registry.doc()).toMatchObject({ state: 'op', op: { attempt: 'att-successor' } }); // not compensated away
    expect(h.registry.log.some((l) => l.startsWith('fail:'))).toBe(false);
  });

  it('REPAIR path (already ours in Azure) runs the operation to a confirmed record — a crashed adopt leaves no permanent pending/missing record', async () => {
    const h = make({ unmanaged: [], managedTags: { managedBy: 'spot-gatekeeper', spotOrg: NONCE } });
    await h.svc.adopt(ctx, 'a1', SPOT_VM.azureId, 'user:u');
    expect(h.registry.doc()).toMatchObject({ orgId: ctx.orgId, state: 'confirmed' });
    expect(h.admissions.discovered).toHaveBeenCalledTimes(1); // the billing fence is acquired before any child mutation
    expect(h.admissions.admitOrReuse).not.toHaveBeenCalled(); // a repair opens no admission
  });

  it('adopt over a same-org CONFIRMED document starts an operation (gen + 1) BEFORE any Azure write and ends confirmed again', async () => {
    const h = make({ doc: confirmedDoc() });
    h.compute.claimUnmanagedVm.mockImplementation(async () => { expect(h.registry.doc()).toMatchObject({ state: 'op', op: { prior: { state: 'confirmed' } } }); });
    await h.svc.adopt(ctx, 'a1', SPOT_VM.azureId, 'user:u');
    expect(h.registry.doc()).toMatchObject({ state: 'confirmed', gen: 5 }); // 3 → start 4 → terminal 5
  });

  it('an Azure FAILURE on an acquired confirmed document RESTORES confirmed (never deleted)', async () => {
    const h = make({ claimThrows: true, doc: confirmedDoc() });
    await expect(h.svc.adopt(ctx, 'a1', SPOT_VM.azureId, 'user:u')).rejects.toThrow();
    expect(h.registry.doc()).toMatchObject({ state: 'confirmed', orgId: ctx.orgId });
  });

  // ── adoption (account-bound since GAP-CONN A2) ────────────────────────────────────────────────────────────
  it('adopt CONDITIONALLY claims (managedBy + THIS org\'s spotOrg nonce) a spot VM through a REAL ledger token, PROPAGATES the claim to its children, and audits it', async () => {
    const { svc, compute, audit, disk, network } = make();
    await svc.adopt(ctx, 'a1', SPOT_VM.azureId, 'user:u');
    const token = expect.any(LedgerToken);
    expect(compute.claimUnmanagedVm).toHaveBeenCalledWith(REF, 'rg', 'box', { managedBy: 'spot-gatekeeper', spotOrg: NONCE }, token);
    // billed completeness (codex): the adopted VM's existing disks + public IP are stamped with the org nonce too
    expect(disk.stampOrgOnVmDisks).toHaveBeenCalledWith(REF, 'rg', 'box', NONCE, expect.objectContaining({ subscriptionId: expect.any(String) }), token);
    expect(network.stampOrgOnPublicIp).toHaveBeenCalledWith(REF, '/sub/x/nics/nic-1', NONCE, expect.objectContaining({ subscriptionId: expect.any(String) }), token);
    expect(audit.append).toHaveBeenCalledWith(ctx, expect.objectContaining({ action: 'adopt', vmAzureId: SPOT_VM.azureId }), SESSION);
  });

  it('the admission is opened (reused by its deterministic id) in the admit step and settled MANAGED once the claim is verified', async () => {
    const h = make();
    await h.svc.adopt(ctx, 'a1', SPOT_VM.azureId, 'user:u');
    expect(h.admissions.admitOrReuse).toHaveBeenCalledWith('oeng', 'adopt', SPOT_VM.azureId, SESSION);
    expect(h.admissions.finishResource).toHaveBeenCalledWith('oeng', 'adopt', SPOT_VM.azureId, 'managed', SESSION);
    expect(h.pending.size).toBe(0);
  });

  it('adopt child claim-propagation is BEST-EFFORT — a disk-tag failure does not fail the adopt (still audited)', async () => {
    const { svc, disk, audit } = make();
    disk.stampOrgOnVmDisks.mockRejectedValueOnce(new Error('disk tag transient'));
    await expect(svc.adopt(ctx, 'a1', SPOT_VM.azureId, 'user:u')).resolves.toBeUndefined();
    expect(audit.append).toHaveBeenCalledWith(ctx, expect.objectContaining({ action: 'adopt' }), SESSION);
  });

  it('adopt re-reads from Azure and refuses a VM that is NOT unmanaged AND not managed by this org (another org/gone), no claim', async () => {
    const { svc, compute, audit, registry } = make({ unmanaged: [] }); // not in unmanaged set, getManagedVm → null (not this org)
    await expect(svc.adopt(ctx, 'a1', SPOT_VM.azureId, 'user:u')).rejects.toBeInstanceOf(NotFoundException);
    expect(compute.claimUnmanagedVm).not.toHaveBeenCalled();
    expect(rows({ audit }, 'adopt')).toEqual([]);
    expect(registry.doc()).toBeNull();
  });

  it('REPAIR path: re-adopting a VM already managed by THIS org re-propagates the claim to its children (idempotent), audited as adopt-repair', async () => {
    const { svc, compute, disk, network, audit } = make({ unmanaged: [], managedTags: { managedBy: 'spot-gatekeeper', spotOrg: NONCE } });
    await svc.adopt(ctx, 'a1', SPOT_VM.azureId, 'user:u');
    expect(compute.claimUnmanagedVm).not.toHaveBeenCalled(); // already claimed — repair only
    expect(disk.stampOrgOnVmDisks).toHaveBeenCalledWith(REF, 'rg', 'box', NONCE, expect.objectContaining({ subscriptionId: expect.any(String) }), expect.any(LedgerToken));
    expect(network.stampOrgOnPublicIp).toHaveBeenCalledWith(REF, '/sub/x/nics/nic-1', NONCE, expect.objectContaining({ subscriptionId: expect.any(String) }), expect.any(LedgerToken));
    expect(audit.append).toHaveBeenCalledWith(ctx, expect.objectContaining({ action: 'adopt-repair', vmAzureId: SPOT_VM.azureId }), SESSION);
  });

  it('REPAIR path refuses a VM live-managed by ANOTHER org (no claim, no propagation, the record restored)', async () => {
    const otherNonce = 'n' + 'f'.repeat(24);
    const { svc, disk, audit, registry } = make({ unmanaged: [], managedTags: { managedBy: 'spot-gatekeeper', spotOrg: otherNonce } });
    await expect(svc.adopt(ctx, 'a1', SPOT_VM.azureId, 'user:u')).rejects.toBeInstanceOf(NotFoundException);
    expect(disk.stampOrgOnVmDisks).not.toHaveBeenCalled();
    expect(rows({ audit }, 'adopt-repair')).toEqual([]);
    expect(registry.doc()).toBeNull();
  });

  it('adopt propagates the CONDITIONAL claim\'s refusal (VM claimed concurrently between list and write) — no success fact', async () => {
    const { svc, audit } = make({ claimThrows: true }); // claimUnmanagedVm rejects (managedBy re-check failed)
    await expect(svc.adopt(ctx, 'a1', SPOT_VM.azureId, 'user:u')).rejects.toThrow(/already managed|adoption refused/i);
    expect(rows({ audit }, 'adopt')).toEqual([]); // a refused claim is never audited as an adoption
  });

  it('adopt refuses a NON-spot VM (spot-only), no claim', async () => {
    const regular = { ...SPOT_VM, priority: 'Regular', isSpot: false };
    const { svc, compute } = make({ unmanaged: [regular] });
    await expect(svc.adopt(ctx, 'a1', regular.azureId, 'user:u')).rejects.toBeInstanceOf(BadRequestException);
    expect(compute.claimUnmanagedVm).not.toHaveBeenCalled();
  });

  it('adopt refuses an accountId that is NOT a registered account of THIS org (cross-org), no Azure call, no registry write', async () => {
    const { svc, compute, registry } = make({ accounts: [ACC] });
    await expect(svc.adopt(ctx, 'a-other-org', SPOT_VM.azureId, 'user:u')).rejects.toBeInstanceOf(NotFoundException);
    expect(compute.listUnmanagedVms).not.toHaveBeenCalled(); // never touch Azure for a foreign/unknown account
    expect(compute.claimUnmanagedVm).not.toHaveBeenCalled();
    expect(registry.log).toEqual([]);
  });

  it('adopt refuses an azureId whose subscription does not match the named account (account binding, dup-subscription guard)', async () => {
    const acc2 = { ...ACC, _id: 'a2', subscriptionId: 'sub-2' };
    const { svc, compute } = make({ accounts: [ACC, acc2] });
    const sub2Vm = SPOT_VM.azureId.replace('sub-1', 'sub-2');
    await expect(svc.adopt(ctx, 'a1', sub2Vm, 'user:u')).rejects.toBeInstanceOf(BadRequestException);
    expect(compute.listUnmanagedVms).not.toHaveBeenCalled();
  });

  it('adopt with two accounts on ONE subscription goes through the NAMED account only (scoped visibility)', async () => {
    const acc2 = { ...ACC, _id: 'a2' }; // same sub-1
    const { svc, compute, creds } = make({ accounts: [ACC, acc2], unmanaged: [] }); // named account sees nothing
    await expect(svc.adopt(ctx, 'a1', SPOT_VM.azureId, 'user:u')).rejects.toBeInstanceOf(NotFoundException);
    // U1: the first argument is the TRUSTED org scope; the account is second — we used a1's credential and not a2's.
    expect(creds.toAccountRef).toHaveBeenCalledWith(expect.objectContaining({ orgId: 'oeng' }), ACC);
    expect(compute.claimUnmanagedVm).not.toHaveBeenCalled();
  });

  it('adopt rejects a malformed azureId (400)', async () => {
    const { svc } = make();
    await expect(svc.adopt(ctx, 'a1', 'not-an-azure-id', 'user:u')).rejects.toBeInstanceOf(BadRequestException);
  });

  // ── codex wave-review B1: the repair-path scope/coordinate hardening ─────────────────────────────────────
  it('adopt refuses a FORGED non-VM provider suffix (exact VM grammar) — zero Azure calls, zero side effects', async () => {
    const { svc, compute, disk, network, audit, registry } = make();
    const forged = '/subscriptions/sub-1/resourceGroups/rg/providers/Microsoft.Network/publicIPAddresses/steal-me';
    await expect(svc.adopt(ctx, 'a1', forged, 'user:u')).rejects.toBeInstanceOf(BadRequestException);
    expect(compute.listUnmanagedVms).not.toHaveBeenCalled();
    expect(compute.claimUnmanagedVm).not.toHaveBeenCalled();
    expect(disk.stampOrgOnVmDisks).not.toHaveBeenCalled();
    expect(network.stampOrgOnPublicIp).not.toHaveBeenCalled();
    expect(audit.append).not.toHaveBeenCalled();
    expect(registry.log).toEqual([]);
  });

  it('adopt on an RG-SCOPED account refuses an out-of-scope RG BEFORE any Azure call or registry write (repair path included)', async () => {
    const scoped = { ...ACC, scopeRg: 'allowed-rg' };
    const { svc, compute, disk, audit, registry } = make({ accounts: [scoped] });
    const outOfScope = '/subscriptions/sub-1/resourceGroups/other-rg/providers/Microsoft.Compute/virtualMachines/box';
    await expect(svc.adopt(ctx, 'a1', outOfScope, 'user:u')).rejects.toBeInstanceOf(NotFoundException);
    expect(compute.listUnmanagedVms).not.toHaveBeenCalled(); // refused before touching Azure
    expect(compute.getManagedVm).not.toHaveBeenCalled();
    expect(disk.stampOrgOnVmDisks).not.toHaveBeenCalled();
    expect(audit.append).not.toHaveBeenCalled();
    expect(registry.log).toEqual([]);
  });

  it('REPAIR refuses when the live VM\'s canonical id differs from the submitted one (no child writes)', async () => {
    const { svc, compute, disk, audit } = make({ unmanaged: [], managedTags: { managedBy: 'spot-gatekeeper', spotOrg: NONCE } });
    compute.getManagedVm.mockResolvedValue({ azureId: SPOT_VM.azureId.replace('/box', '/DIFFERENT'), tags: { managedBy: 'spot-gatekeeper', spotOrg: NONCE } });
    await expect(svc.adopt(ctx, 'a1', SPOT_VM.azureId, 'user:u')).rejects.toBeInstanceOf(NotFoundException);
    expect(disk.stampOrgOnVmDisks).not.toHaveBeenCalled();
    expect(rows({ audit }, 'adopt-repair')).toEqual([]);
  });
});

describe('MtGovernanceService — LIFE-1: no adopt or repair on a box being deleted (plan Part 2 A4)', () => {
  it('a FENCED box row (any casing of its id) → 409 before any claim or Azure call', async () => {
    const { svc, registry, compute } = make({ boxRows: [{ _id: 'v1', azureId: SPOT_VM.azureId.toUpperCase(), deleting: 'op_1' }] });
    await expect(svc.adopt(ctx, 'a1', SPOT_VM.azureId, 'user:u')).rejects.toMatchObject({ status: 409 });
    expect(registry.doc()).toBeNull();
    expect(compute.listUnmanagedVms).not.toHaveBeenCalled();
    expect(compute.claimUnmanagedVm).not.toHaveBeenCalled();
  });

  it('a delete RUNNING in this process for that row → 409 the same way', async () => {
    const h = make({ boxRows: [{ _id: 'v1', azureId: SPOT_VM.azureId }] });
    h.boxActivity.tryBeginDelete('v1');
    await expect(h.svc.adopt(ctx, 'a1', SPOT_VM.azureId, 'user:u')).rejects.toMatchObject({ status: 409 });
    expect(h.compute.claimUnmanagedVm).not.toHaveBeenCalled();
  });

  it('an unfenced row with no delete running is not refused by this check', async () => {
    const { svc, registry } = make({ boxRows: [{ _id: 'v1', azureId: SPOT_VM.azureId }] });
    await svc.adopt(ctx, 'a1', SPOT_VM.azureId, 'user:u');
    expect(registry.doc()).toMatchObject({ state: 'confirmed' });
  });
});

describe('W4B-D2 — adopt/repair registers for an existing row, so no delete can start meanwhile', () => {
  it('while the adopt runs the row is registered (a delete is refused), and the registration ends afterwards', async () => {
    const h = make({ boxRows: [{ _id: 'v1', azureId: SPOT_VM.azureId }] });
    let deleteCouldStart: boolean | null = null;
    h.compute.listUnmanagedVms.mockImplementation(async () => { deleteCouldStart = h.boxActivity.tryBeginDelete('v1'); return [SPOT_VM]; });
    await h.svc.adopt(ctx, 'a1', SPOT_VM.azureId, 'user:u');
    expect(deleteCouldStart).toBe(false);
    expect(h.boxActivity.tryBeginDelete('v1')).toBe(true);
  });

  it('a fence set after the first look (read FRESH after registering) still refuses', async () => {
    const h = make({ boxRows: [{ _id: 'v1', azureId: SPOT_VM.azureId }] });
    h.vmsRepo.get.mockResolvedValue({ _id: 'v1', azureId: SPOT_VM.azureId, deleting: 'op_late' } as never);
    await expect(h.svc.adopt(ctx, 'a1', SPOT_VM.azureId, 'user:u')).rejects.toMatchObject({ status: 409 });
    expect(h.compute.claimUnmanagedVm).not.toHaveBeenCalled();
    expect(h.boxActivity.tryBeginDelete('v1')).toBe(true);
  });
});

describe('MtGovernanceService — re-adopt a quarantined box is the `readopt` operation (design §13.6.4)', () => {
  // A box this org managed whose claim tags changed outside the app. The row is still in the org's mirror.
  const Q_ROW: Row = { _id: 'v1', azureId: SPOT_VM.azureId, accountId: 'a1', name: 'box', vmId: 'inst-1', quarantinedAt: new Date('2026-10-20T10:00:00Z'), quarantineReason: 'tag-drift' };

  it('a quarantined box whose VM is now UNMANAGED is claimed conditionally (our nonce), then the quarantine is cleared AND audited in ONE fenced step', async () => {
    const { svc, compute, vmsRepo, audit, registry } = make({ boxRows: [Q_ROW] });
    await svc.readoptQuarantined(ctx, 'v1', 'user:u');
    expect(compute.claimUnmanagedVm).toHaveBeenCalledWith(REF, 'rg', 'box', { managedBy: 'spot-gatekeeper', spotOrg: NONCE }, expect.any(LedgerToken));
    expect(registry.doc()).toMatchObject({ orgId: 'oeng', state: 'confirmed' });
    // the clear receives the transaction session — the same one the audit row is written with (OP-21)
    expect(vmsRepo.clearQuarantineIfUnchanged).toHaveBeenCalledWith(ctx, SPOT_VM.azureId, 0, SESSION);
    const done = rows({ audit }, 're-adopt');
    expect(done.map((r) => r.providerEventId)).toEqual([expect.stringMatching(/:requested$/), expect.stringMatching(/:recorded$/)]);
    expect(done[1].detail).toContain('its workspace tag changed outside the app');
    expect(done[1].detail).toContain('back into management');
    expect(done[1].detail).not.toMatch(/tag-drift/); // R3-2
    expect(registry.doc()!.receipts[0]).toMatchObject({ request: 'readopt', outcome: 're-adopted', mirrorId: 'v1' });
  });

  it('the quarantine EPISODE is stored on the operation at acceptance (target.quarantineEpisode) and the clear uses it', async () => {
    const h = make({ boxRows: [{ ...Q_ROW, quarantineVersion: 3 }], unmanaged: [], managedTags: { managedBy: 'spot-gatekeeper', spotOrg: NONCE } });
    let seen: unknown;
    h.compute.getManagedVm.mockImplementation(async () => { seen = h.registry.doc()!.op.target; return { azureId: SPOT_VM.azureId, tags: { managedBy: 'spot-gatekeeper', spotOrg: NONCE } }; });
    await h.svc.readoptQuarantined(ctx, 'v1', 'user:u');
    expect(seen).toEqual({ mirrorId: 'v1', quarantineEpisode: 3 });
    expect(h.vmsRepo.clearQuarantineIfUnchanged).toHaveBeenCalledWith(ctx, SPOT_VM.azureId, 3, SESSION);
  });

  it('the episode SURVIVES a takeover: the successor clears the episode recorded at acceptance, not the row\'s current version', async () => {
    const h = make({
      boxRows: [{ ...Q_ROW, quarantineVersion: 9 }], unmanaged: [], managedTags: { managedBy: 'spot-gatekeeper', spotOrg: NONCE },
      doc: storedDoc({ op: { request: 'readopt', attempt: 'none', phase: 'children', kind: 'repair', target: { mirrorId: 'v1', quarantineEpisode: 3 } } }),
    });
    await h.svc.readoptQuarantined(ctx, 'v1', 'user:u');
    expect(h.vmsRepo.clearQuarantineIfUnchanged).toHaveBeenCalledWith(ctx, SPOT_VM.azureId, 3, SESSION);
  });

  it('a quarantined box whose VM ANOTHER org now holds (spotOrg rewritten) is REFUSED — no tag write, quarantine kept, a refusal fact', async () => {
    const otherNonce = 'n' + 'f'.repeat(24);
    const { svc, compute, vmsRepo, audit, disk, network, registry } = make({ boxRows: [Q_ROW], unmanaged: [], managedTags: { managedBy: 'spot-gatekeeper', spotOrg: otherNonce } });
    // the proof names the condition (4: another owner) instead of the old generic "not found" — still a refusal, nothing written
    await expect(svc.readoptQuarantined(ctx, 'v1', 'user:u')).rejects.toMatchObject({ status: 409, response: { code: 'readopt-refused', reason: 'other-owner' } });
    expect(compute.claimUnmanagedVm).not.toHaveBeenCalled();
    expect(compute.mergeTags).not.toHaveBeenCalled();
    expect(disk.stampOrgOnVmDisks).not.toHaveBeenCalled();
    expect(network.stampOrgOnPublicIp).not.toHaveBeenCalled();
    expect(vmsRepo.clearQuarantineIfUnchanged).not.toHaveBeenCalled();
    expect(rows({ audit }, 're-adopt-refused')).toHaveLength(1);
    expect(registry.doc()).toBeNull();
  });

  it('a quarantined box another org has ALREADY claimed in the registry is refused before any Azure write (409), quarantine kept', async () => {
    const { svc, compute, vmsRepo, registry } = make({ boxRows: [Q_ROW], doc: confirmedDoc('other-org') });
    await expect(svc.readoptQuarantined(ctx, 'v1', 'user:u')).rejects.toThrow(/another organization/);
    expect(compute.claimUnmanagedVm).not.toHaveBeenCalled();
    expect(vmsRepo.clearQuarantineIfUnchanged).not.toHaveBeenCalled();
    expect(registry.doc()).toMatchObject({ orgId: 'other-org' });
  });

  it('a quarantined box whose VM is GONE is refused (404) and stays quarantined', async () => {
    const { svc, compute, vmsRepo } = make({ boxRows: [Q_ROW], unmanaged: [], live: null }); // not listed, getManagedVm → null, the raw read finds nothing
    await expect(svc.readoptQuarantined(ctx, 'v1', 'user:u')).rejects.toBeInstanceOf(NotFoundException);
    expect(compute.claimUnmanagedVm).not.toHaveBeenCalled();
    expect(vmsRepo.clearQuarantineIfUnchanged).not.toHaveBeenCalled();
  });

  it('a quarantined box whose VM is still OURS in Azure takes the repair kind, then the quarantine is cleared', async () => {
    const { svc, compute, vmsRepo, audit } = make({ boxRows: [Q_ROW], unmanaged: [], managedTags: { managedBy: 'spot-gatekeeper', spotOrg: NONCE } });
    await svc.readoptQuarantined(ctx, 'v1', 'user:u');
    expect(compute.claimUnmanagedVm).not.toHaveBeenCalled();
    expect(rows({ audit }, 're-adopt')).toHaveLength(2); // requested + recorded; the kind adds no third success fact
    expect(rows({ audit }, 'adopt-repair')).toEqual([]);
    expect(vmsRepo.clearQuarantineIfUnchanged).toHaveBeenCalledWith(ctx, SPOT_VM.azureId, 0, SESSION);
  });

  // the four outcomes of §13.6.4, each its own wording; the operation ends `done` for all four
  it('OUTCOME newer-quarantine-kept: the clear matched nothing and the row is quarantined again → kept, the fact says so', async () => {
    const rowsArr = [{ ...Q_ROW, quarantineVersion: 1 }];
    const h = make({ boxRows: rowsArr, unmanaged: [], managedTags: { managedBy: 'spot-gatekeeper', spotOrg: NONCE } });
    h.vmsRepo.clearQuarantineIfUnchanged.mockImplementationOnce(async () => { rowsArr[0] = { ...rowsArr[0], quarantineVersion: 3, quarantinedAt: new Date() }; return false; });
    await h.svc.readoptQuarantined(ctx, 'v1', 'user:u');
    expect(rowsArr[0].quarantinedAt).toBeTruthy();
    expect(rows(h, 're-adopt')[1].detail).toMatch(/left management again/);
    expect(h.registry.doc()).toMatchObject({ state: 'confirmed' });
  });

  it('OUTCOME already-clear: the worker saw the box return first → the fact says so', async () => {
    const rowsArr = [{ ...Q_ROW, quarantineVersion: 1 }];
    const h = make({ boxRows: rowsArr, unmanaged: [], managedTags: { managedBy: 'spot-gatekeeper', spotOrg: NONCE } });
    h.vmsRepo.clearQuarantineIfUnchanged.mockImplementationOnce(async () => { rowsArr[0] = { ...rowsArr[0], quarantineVersion: 2, quarantinedAt: null as unknown as Date }; return false; });
    await h.svc.readoptQuarantined(ctx, 'v1', 'user:u');
    expect(rows(h, 're-adopt')[1].detail).toMatch(/worker had already seen it return/);
  });

  it('OUTCOME row-missing: the box record vanished meanwhile → the operation still ends, the fact says the record is gone, nothing else changed', async () => {
    const rowsArr: Row[] = [{ ...Q_ROW, quarantineVersion: 1 }];
    const h = make({ boxRows: rowsArr, unmanaged: [], managedTags: { managedBy: 'spot-gatekeeper', spotOrg: NONCE } });
    h.vmsRepo.clearQuarantineIfUnchanged.mockImplementationOnce(async () => { rowsArr.splice(0, 1); return false; });
    await h.svc.readoptQuarantined(ctx, 'v1', 'user:u');
    expect(rows(h, 're-adopt')[1].detail).toMatch(/box record is gone/);
    expect(h.registry.doc()).toMatchObject({ state: 'confirmed' });
  });

  it('a box that is NOT quarantined (and no re-adopt is unfinished) is a no-op — no Azure call, no audit, no registry write', async () => {
    const { svc, compute, vmsRepo, audit, registry } = make({ boxRows: [{ ...Q_ROW, quarantinedAt: null, quarantineReason: null }] });
    await svc.readoptQuarantined(ctx, 'v1', 'user:u');
    expect(compute.listUnmanagedVms).not.toHaveBeenCalled();
    expect(vmsRepo.clearQuarantineIfUnchanged).not.toHaveBeenCalled();
    expect(audit.append).not.toHaveBeenCalled();
    expect(registry.log).toEqual([]);
  });

  it('an UNFINISHED re-adopt is resumable even though the worker already cleared the quarantine (the operation, not the marker, is the reason)', async () => {
    const h = make({
      boxRows: [{ ...Q_ROW, quarantinedAt: null, quarantineReason: null, quarantineVersion: 2 }], unmanaged: [], managedTags: { managedBy: 'spot-gatekeeper', spotOrg: NONCE },
      doc: storedDoc({ op: { request: 'readopt', attempt: 'none', phase: 'recorded', kind: 'repair', target: { mirrorId: 'v1', quarantineEpisode: 1 } } }),
    });
    await h.svc.readoptQuarantined(ctx, 'v1', 'user:u');
    expect(h.registry.doc()).toMatchObject({ state: 'confirmed' });
    expect(h.registry.doc()!.receipts[0]).toMatchObject({ opId: 'op-held', request: 'readopt' });
  });

  it('an id that is not in THIS org\'s mirror (e.g. another org\'s box id) → 404 with no Azure call, no registry write (§2 core 1)', async () => {
    const { svc, compute, vmsRepo, registry, audit } = make({ boxRows: [Q_ROW] });
    await expect(svc.readoptQuarantined(ctx, 'v-foreign', 'user:u')).rejects.toBeInstanceOf(NotFoundException);
    expect(compute.listUnmanagedVms).not.toHaveBeenCalled();
    expect(vmsRepo.clearQuarantineIfUnchanged).not.toHaveBeenCalled();
    expect(registry.log).toEqual([]);
    expect(audit.append).not.toHaveBeenCalled();
  });

  it('a quarantined box being DELETED is refused (409) like any adopt — no claim, quarantine kept', async () => {
    const { svc, compute, vmsRepo } = make({ boxRows: [{ ...Q_ROW, deleting: 'op-1' }] });
    await expect(svc.readoptQuarantined(ctx, 'v1', 'user:u')).rejects.toThrow(/being deleted/);
    expect(compute.claimUnmanagedVm).not.toHaveBeenCalled();
    expect(vmsRepo.clearQuarantineIfUnchanged).not.toHaveBeenCalled();
  });

  // ── the ambiguity check (§13.9): runs after acceptance on EVERY re-adopt, fails closed, discloses nothing ──
  it.each(['found', 'unknown'] as const)('ambiguity %s → refused with the ONE generic answer, the operation failed, no Azure read, no tag write, quarantine kept', async (scan) => {
    const { svc, compute, vmsRepo, audit, registry, stores } = make({ boxRows: [Q_ROW], scan });
    const err = await svc.readoptQuarantined(ctx, 'v1', 'user:u').then(() => null, (e: unknown) => e) as { status: number; response: { code: string; message: string } };
    expect(err.status).toBe(409);
    expect(err.response).toMatchObject({ code: 'ownership-ambiguous', message: 'the app cannot decide who owns this machine — contact support' });
    expect(JSON.stringify(err.response)).not.toMatch(/org[A-Za-z0-9]{3,}|count|account/i); // nothing about any other organization
    expect(stores.scanMirrorsFor).toHaveBeenCalledWith(SPOT_VM.azureId, 'inst-1', 'oeng', expect.any(Function));
    expect(compute.listUnmanagedVms).not.toHaveBeenCalled();
    expect(compute.claimUnmanagedVm).not.toHaveBeenCalled();
    expect(vmsRepo.clearQuarantineIfUnchanged).not.toHaveBeenCalled();
    expect(registry.doc()).toBeNull(); // the failed edge restored the prior (absent) shape
    expect(rows({ audit }, 're-adopt-refused')[0].detail).not.toMatch(/other/i);
  });

  it('the registry document naming ANOTHER organization as the holder of an observation fence is ambiguous too', async () => {
    const doc = { ...storedDoc(), state: 'unclaimed', orgId: 'other-org', op: undefined } as Record<string, unknown>;
    delete doc.op;
    const { svc, compute } = make({ boxRows: [Q_ROW], doc });
    await expect(svc.readoptQuarantined(ctx, 'v1', 'user:u')).rejects.toMatchObject({ response: { code: 'ownership-ambiguous' } });
    expect(compute.claimUnmanagedVm).not.toHaveBeenCalled();
  });

  it('a plain ADOPT runs no ambiguity scan (it is the re-adopt check, §13.9)', async () => {
    const { svc, stores } = make();
    await svc.adopt(ctx, 'a1', SPOT_VM.azureId, 'user:u');
    expect(stores.scanMirrorsFor).not.toHaveBeenCalled();
  });
});

describe('MtGovernanceService — the failed edge, the ledger and the billing admission (design §13.6.1, §13.8)', () => {
  it('a claim refused BEFORE any write settles its admission as not-created in the failure step, and a corrected VM can then be adopted', async () => {
    const h = make();
    h.compute.claimUnmanagedVm.mockRejectedValueOnce(new ClaimRefusedBeforeWriteError("VM carries another organization's ownership tag (spotOrg) — adoption refused"));
    await expect(h.svc.adopt(ctx, 'a1', SPOT_VM.azureId, 'user:u')).rejects.toBeInstanceOf(ClaimRefusedBeforeWriteError);
    expect(h.admissions.finishResource).toHaveBeenCalledWith('oeng', 'adopt', SPOT_VM.azureId, 'definitely-not-created', SESSION);
    expect(h.pending.size).toBe(0);
    expect(h.registry.doc()).toBeNull();
    await h.svc.adopt(ctx, 'a1', SPOT_VM.azureId, 'user:u'); // the owner fixed the tag; nothing is held
    expect(h.admissions.finishResource).toHaveBeenLastCalledWith('oeng', 'adopt', SPOT_VM.azureId, 'managed', SESSION);
  });

  it('the live-write switch OFF is also proven pre-write (no ledger entry) → settled, and the retry after switching it on is not held', async () => {
    const h = make();
    h.compute.claimUnmanagedVm.mockRejectedValueOnce(new LiveTagWriteGatedError('claimUnmanagedVm'));
    await expect(h.svc.adopt(ctx, 'a1', SPOT_VM.azureId, 'user:u')).rejects.toBeInstanceOf(LiveTagWriteGatedError);
    expect(h.pending.size).toBe(0);
    await h.svc.adopt(ctx, 'a1', SPOT_VM.azureId, 'user:u');
    expect(h.registry.doc()).toMatchObject({ state: 'confirmed' });
  });

  it('a claim write with NO ANSWER keeps the admission pending, ends the attempt, leaves the operation at its phase, and answers 409 "not yet confirmed" with the operation id', async () => {
    const h = make();
    h.compute.claimUnmanagedVm.mockRejectedValueOnce(new OwnershipWriteAnswerError('no answer', { state: 'unknown', reason: 'timeout' }, 0));
    const err = await h.svc.adopt(ctx, 'a1', SPOT_VM.azureId, 'user:u').then(() => null, (e: unknown) => e) as { status: number; response: Record<string, unknown> };
    expect(err.status).toBe(409);
    expect(err.response).toMatchObject({ code: 'ownership-write-unconfirmed', operationId: expect.any(String) });
    expect(h.admissions.finishResource).not.toHaveBeenCalled();
    expect(h.pending.size).toBe(1);
    expect(h.registry.doc()).toMatchObject({ state: 'op', op: { attempt: 'none', phase: 'admitted' } });
    expect(rows(h, 'ownership-write-unconfirmed')).toHaveLength(1); // the notification fact
  });

  it('a THROTTLED claim answer (429) is retried with a NEW intent — three tries in all — and a later success completes the adopt', async () => {
    const h = make();
    const throttled = () => new OwnershipWriteAnswerError('throttled', { state: 'rejected', status: 429, throttled: true }, 0);
    h.compute.claimUnmanagedVm.mockRejectedValueOnce(throttled()).mockRejectedValueOnce(throttled());
    await h.svc.adopt(ctx, 'a1', SPOT_VM.azureId, 'user:u');
    expect(h.compute.claimUnmanagedVm).toHaveBeenCalledTimes(3);
    expect(h.registry.doc()).toMatchObject({ state: 'confirmed' });
  });

  it('a claim still throttled after THREE tries is failed (no write landed): prior restored, admission settled not-created, the 429 comes back', async () => {
    const h = make();
    const throttled = () => new OwnershipWriteAnswerError('throttled', { state: 'rejected', status: 429, throttled: true }, 0);
    h.compute.claimUnmanagedVm.mockRejectedValue(throttled());
    await expect(h.svc.adopt(ctx, 'a1', SPOT_VM.azureId, 'user:u')).rejects.toBeInstanceOf(OwnershipWriteAnswerError);
    expect(h.compute.claimUnmanagedVm).toHaveBeenCalledTimes(3);
    expect(h.registry.doc()).toBeNull();
    expect(h.pending.size).toBe(0);
  });

  it('a child write with no answer STOPS the attempt: the adopt stays `op` at `children`, no success fact, 409 not-yet-confirmed', async () => {
    const h = make();
    h.disk.stampOrgOnVmDisks.mockRejectedValueOnce(new OwnershipWriteAnswerError('no answer', { state: 'unknown', reason: 'network' }, 1));
    await expect(h.svc.adopt(ctx, 'a1', SPOT_VM.azureId, 'user:u')).rejects.toMatchObject({ status: 409 });
    expect(h.registry.doc()).toMatchObject({ state: 'op', op: { phase: 'children', attempt: 'none' } });
    expect(rows(h, 'adopt')).toEqual([]);
    expect(h.network.stampOrgOnPublicIp).not.toHaveBeenCalled(); // an ended attempt writes no further entry
  });

  it('a child disk poller still running stops the attempt the same way (the entry stays accepted for a successor)', async () => {
    const h = make();
    h.disk.stampOrgOnVmDisks.mockRejectedValueOnce(new DiskTagPollPendingError('disk-1'));
    await expect(h.svc.adopt(ctx, 'a1', SPOT_VM.azureId, 'user:u')).rejects.toMatchObject({ status: 409 });
    expect(h.registry.doc()).toMatchObject({ state: 'op', op: { phase: 'children', attempt: 'none' } });
  });

  it('a child refused by an owner that is not us is "NOT on ‹child›" in the audit row and does not fail the adopt (F3)', async () => {
    const h = make();
    h.disk.stampOrgOnVmDisks.mockRejectedValueOnce(new Error("not re-tagged — another owner's tag is on disk theirs; its cost stays with that owner"));
    await h.svc.adopt(ctx, 'a1', SPOT_VM.azureId, 'user:u');
    expect(rows(h, 'adopt')[0].detail).toMatch(/stamped on the VM; NOT on disks/);
  });

  it('TAKEOVER, rule (a): an accepted disk poller is resumed FIRST (resumeDiskTagPoller + ticketFromEntry), then the adopt continues', async () => {
    const diskId = '/subscriptions/sub-1/resourcegroups/rg/providers/microsoft.compute/disks/os-1';
    const h = make({ managedTags: { managedBy: 'spot-gatekeeper', spotOrg: NONCE }, doc: storedDoc({ op: { attempt: 'none', phase: 'children', kind: 'adopt', writes: [{ seq: 0, kind: 'disk-tags', resourceId: diskId, intent: {}, state: 'accepted', poller: '{"state":{"status":"running"}}', issueBy: new Date() }] } }) });
    h.disk.resumeDiskTagPoller.mockResolvedValue({ state: 'landed' });
    // the ledger's own steps run against the fake repo: record the entry's answer through the REAL ticket
    const fenced = h.registry.repo.fencedStep;
    h.registry.repo.fencedStep = jest.fn(async (key: never, write: never, p: never) => {
      const out = await fenced(key, write, p);
      const d = h.registry.doc()!; d.op.writes[0].state = 'landed'; h.registry.put(d); // what `updateEntryStage` does on a server
      return out;
    });
    await h.svc.adopt(ctx, 'a1', SPOT_VM.azureId, 'user:u');
    expect(h.disk.resumeDiskTagPoller).toHaveBeenCalledWith(REF, 'rg', 'os-1', '{"state":{"status":"running"}}');
    expect(h.registry.doc()).toMatchObject({ state: 'confirmed' });
  });

  it('TAKEOVER, rule (a): a poller that is STILL running keeps the operation unconfirmed (409), the attempt ended, nothing else written', async () => {
    const diskId = '/subscriptions/sub-1/resourcegroups/rg/providers/microsoft.compute/disks/os-1';
    const h = make({ doc: storedDoc({ op: { attempt: 'none', phase: 'children', kind: 'adopt', writes: [{ seq: 0, kind: 'disk-tags', resourceId: diskId, intent: {}, state: 'accepted', poller: 'p', issueBy: new Date() }] } }) });
    h.disk.resumeDiskTagPoller.mockRejectedValue(new DiskTagPollPendingError('os-1'));
    await expect(h.svc.adopt(ctx, 'a1', SPOT_VM.azureId, 'user:u')).rejects.toMatchObject({ status: 409, response: { code: 'ownership-write-unconfirmed' } });
    expect(h.registry.doc()).toMatchObject({ state: 'op', op: { attempt: 'none' } });
    expect(h.disk.stampOrgOnVmDisks).not.toHaveBeenCalled();
  });

  it('`issuing` and `unknown` entries still BLOCK a takeover (409 with the operation id): nothing is read, nothing is written', async () => {
    for (const state of ['issuing', 'unknown'] as const) {
      const h = make({ doc: storedDoc({ op: { attempt: 'none', phase: 'admitted', writes: [{ seq: 0, kind: 'vm-tags-merge', resourceId: KEY, intent: {}, state, issueBy: new Date() }] } }) });
      await expect(h.svc.adopt(ctx, 'a1', SPOT_VM.azureId, 'user:u')).rejects.toMatchObject({ status: 409, response: { code: 'ownership-write-unconfirmed', operationId: 'op-held' } });
      expect(h.compute.claimUnmanagedVm).not.toHaveBeenCalled();
    }
  });

  it('a resumed VERIFIED claim whose current VM is still ours is not repeated before the children', async () => {
    const h = make({ managedTags: { managedBy: 'spot-gatekeeper', spotOrg: NONCE }, doc: storedDoc({ op: { attempt: 'none', phase: 'admitted', kind: 'adopt', writes: [{ seq: 0, kind: 'vm-tags-merge', resourceId: KEY, intent: {}, state: 'verified', issueBy: new Date() }] } }) });
    await h.svc.adopt(ctx, 'a1', SPOT_VM.azureId, 'user:u');
    expect(h.compute.claimUnmanagedVm).not.toHaveBeenCalled();
    expect(h.disk.stampOrgOnVmDisks).toHaveBeenCalled();
    expect(h.registry.doc()).toMatchObject({ state: 'confirmed' });
  });
});

describe('MtGovernanceService — tag-drift recovery: re-adopt kinds `recover-a` and `recover-b` (design §14)', () => {
  const ONDEMAND_VM = { ...SPOT_VM, priority: 'Regular', isSpot: false };
  const OURS = 'spot-gatekeeper';
  const Q_ROW: Row = { _id: 'v1', azureId: SPOT_VM.azureId, accountId: 'a1', name: 'box', vmId: 'inst-1', quarantinedAt: new Date('2026-10-20T10:00:00Z'), quarantineReason: 'tag-drift' };
  const rowOd = { ...Q_ROW, priority: 'on-demand' } as Row & { priority: string };
  const live = (over: Record<string, unknown> = {}) => ({ azureId: SPOT_VM.azureId, name: 'box', instanceId: 'inst-1', priority: 'spot', tags: { managedBy: OURS }, ...over });
  /** Case A: managedBy still ours, spotOrg stripped — the VM is "managed" to the worker's list but carries no org claim. */
  const caseA = (over: Parameters<typeof make>[0] = {}) => make({ boxRows: [Q_ROW], unmanaged: [], managedTags: { managedBy: OURS }, live: live(), ...over });
  /** Case B: a drifted ON-DEMAND box — the unmanaged list shows it (no managedBy) and it is not spot. */
  const caseB = (over: Parameters<typeof make>[0] = {}) => make({ boxRows: [rowOd], unmanaged: [ONDEMAND_VM], live: live({ priority: 'ondemand', tags: {} }), ...over });
  const order = (h: ReturnType<typeof make>) => {
    const calls: string[] = [];
    h.compute.recoverOwnershipTags.mockImplementation(async () => { calls.push('tag-write'); });
    h.admissions.discovered.mockImplementation(async () => { calls.push('discovered'); });
    h.disk.stampOrgOnVmDisks.mockImplementation(async () => { calls.push('children'); });
    return calls;
  };

  it('AC1 case A: spotOrg merged through the ledger, billing seen BEFORE the children, ONE re-adopt success row, quarantine cleared in the same step, no admission opened', async () => {
    const h = caseA();
    const calls = order(h);
    await h.svc.readoptQuarantined(ctx, 'v1', 'user:u');
    expect(h.compute.recoverOwnershipTags).toHaveBeenCalledWith(
      REF, 'rg', 'box', { spotOrg: NONCE }, expect.any(LedgerToken),
      { kind: 'recover-a', nonce: NONCE, instanceId: 'inst-1', mirroredPriority: undefined, scopeRg: undefined },
    );
    expect(h.compute.claimUnmanagedVm).not.toHaveBeenCalled();
    expect(calls).toEqual(['tag-write', 'discovered', 'children']); // AC5: discovered() before any child write
    expect(h.admissions.admitOrReuse).not.toHaveBeenCalled(); // AC5: no admission is ever created by a recovery
    expect(h.registry.doc()).toMatchObject({ state: 'confirmed', orgId: 'oeng' });
    expect(h.registry.doc()!.receipts[0]).toMatchObject({ request: 'readopt', kind: 'recover-a', outcome: 're-adopted', mirrorId: 'v1' });
    expect(h.vmsRepo.clearQuarantineIfUnchanged).toHaveBeenCalledWith(ctx, SPOT_VM.azureId, 0, SESSION);
    const done = rows(h, 're-adopt');
    expect(done.map((r) => r.providerEventId)).toEqual([expect.stringMatching(/:requested$/), expect.stringMatching(/:recorded$/)]);
    expect(done[1].detail).toContain('back into management');
    expect(done[1].detail).toContain('the missing spotOrg tag was written back');
    expect(rows(h, 're-adopt-refused')).toEqual([]);
  });

  it('AC2 case B (CASE-B=NOW): managedBy AND spotOrg merged on an on-demand box; plain adoption of the same box is STILL refused as spot-only', async () => {
    const h = caseB();
    const calls = order(h);
    await h.svc.readoptQuarantined(ctx, 'v1', 'user:u');
    expect(h.compute.recoverOwnershipTags).toHaveBeenCalledWith(
      REF, 'rg', 'box', { managedBy: OURS, spotOrg: NONCE }, expect.any(LedgerToken),
      { kind: 'recover-b', nonce: NONCE, instanceId: 'inst-1', mirroredPriority: 'on-demand', scopeRg: undefined },
    );
    expect(calls).toEqual(['tag-write', 'discovered', 'children']);
    expect(h.registry.doc()!.receipts[0]).toMatchObject({ kind: 'recover-b', outcome: 're-adopted' });
    expect(rows(h, 're-adopt')[1].detail).toContain('the missing managedBy and spotOrg tags were written back');
    // the rule that must NOT change (§14.7): the plain adopt route still refuses a non-spot unmanaged VM, before anything is recorded
    const plain = make({ unmanaged: [ONDEMAND_VM] });
    await expect(plain.svc.adopt(ctx, 'a1', SPOT_VM.azureId, 'user:u')).rejects.toBeInstanceOf(BadRequestException);
    expect(plain.compute.claimUnmanagedVm).not.toHaveBeenCalled();
    expect(plain.compute.recoverOwnershipTags).not.toHaveBeenCalled();
  });

  it('the tag write is REPEATED-safe: a throttled answer is retried with a new intent (three tries in all), then the recovery completes', async () => {
    const h = caseA();
    const throttled = () => new OwnershipWriteAnswerError('throttled', { state: 'rejected', status: 429, throttled: true }, 0);
    h.compute.recoverOwnershipTags.mockRejectedValueOnce(throttled()).mockRejectedValueOnce(throttled());
    await h.svc.readoptQuarantined(ctx, 'v1', 'user:u');
    expect(h.compute.recoverOwnershipTags).toHaveBeenCalledTimes(3);
    expect(h.registry.doc()).toMatchObject({ state: 'confirmed' });
  });

  describe('AC3 — a refusal at acceptance writes NOTHING except the refusal row', () => {
    const untouched = (h: ReturnType<typeof make>) => {
      expect(h.compute.recoverOwnershipTags).not.toHaveBeenCalled();
      expect(h.compute.claimUnmanagedVm).not.toHaveBeenCalled();
      expect(h.compute.mergeTags).not.toHaveBeenCalled();
      expect(h.disk.stampOrgOnVmDisks).not.toHaveBeenCalled();
      expect(h.network.stampOrgOnPublicIp).not.toHaveBeenCalled();
      expect(h.vmsRepo.clearQuarantineIfUnchanged).not.toHaveBeenCalled(); // mirror: the quarantine stays
      expect(h.admissions.admitOrReuse).not.toHaveBeenCalled(); // billing: nothing opened…
      expect(h.admissions.discovered).not.toHaveBeenCalled(); //   …and nothing seen
      expect(h.registry.doc()).toBeNull(); // registry: the failed edge restored the prior (absent) shape
      expect(rows(h, 're-adopt')).toEqual([]); // not even the "requested" fact
      expect(rows(h, 're-adopt-refused')).toHaveLength(1);
    };
    const refusals: Array<[string, () => ReturnType<typeof make>, string, string]> = [
      ['2 no instance id', () => caseA({ boxRows: [{ ...Q_ROW, vmId: undefined }] }), 'no-instance-id', 'condition 2'],
      ['2 a different machine at the address', () => caseA({ live: live({ instanceId: 'inst-2' }) }), 'machine-replaced', 'condition 2'],
      ['4 another organization\'s spotOrg', () => caseA({ live: live({ tags: { managedBy: OURS, spotOrg: 'n' + 'f'.repeat(24) } }) }), 'other-owner', 'condition 4'],
      ['4 another tool\'s managedBy (an on-demand machine: not in the unmanaged list, not ours)', () => make({ boxRows: [rowOd], unmanaged: [], live: live({ priority: 'ondemand', tags: { managedBy: 'terraform' } }) }), 'other-owner', 'condition 4'],
      ['6 the kind differs (record says on-demand, the machine is spot)', () => caseA({ boxRows: [rowOd] }), 'kind-mismatch', 'condition 6'],
      ['7 a stray spelling of spotOrg', () => caseA({ live: live({ tags: { managedBy: OURS, SpotOrg: '' } }) }), 'stray-spelling', 'condition 7'],
      ['7 a spot machine with a BLANK managedBy (not unmanaged, not ours — and not recovery\'s: ordinary adoption refuses it too)', () => make({ boxRows: [Q_ROW], unmanaged: [], live: live({ tags: { managedBy: '' } }) }), 'shape-unsupported', 'condition 7'],
    ];
    it.each(refusals)('%s → 409 `readopt-refused` with the reason, the words of §14.5, and the condition in the refusal row', async (_n, build, reason, cond) => {
      const h = build();
      const err = await h.svc.readoptQuarantined(ctx, 'v1', 'user:u').then(() => null, (e: unknown) => e) as { status: number; response: { code: string; reason: string; message: string } };
      expect(err.status).toBe(409);
      expect(err.response).toMatchObject({ code: 'readopt-refused', reason });
      expect(err.response.message).toBe(REFUSAL_WORDS[reason as RecoveryReason]);
      expect(rows(h, 're-adopt-refused')[0].detail).toContain(cond);
      expect(rows(h, 're-adopt-refused')[0].detail).toContain('nothing was changed in Azure');
      expect(JSON.stringify(err.response)).not.toMatch(/n[f]{24}/); // no value of anyone's tag, no organization
      untouched(h);
    });

    it('a VM that cannot be read back (gone) keeps today\'s "not found" answer', async () => {
      const h = caseA({ live: null });
      await expect(h.svc.readoptQuarantined(ctx, 'v1', 'user:u')).rejects.toBeInstanceOf(NotFoundException);
      untouched(h);
    });

    it('a box whose record is not quarantined and has no unfinished re-adopt is still a no-op (no read, no row)', async () => {
      const h = caseA({ boxRows: [{ ...Q_ROW, quarantinedAt: null }] });
      await h.svc.readoptQuarantined(ctx, 'v1', 'user:u');
      expect(h.compute.getVmIdentityTags).not.toHaveBeenCalled();
      expect(h.audit.append).not.toHaveBeenCalled();
    });
  });

  it('AC3 a refusal in `resolving` (the SECOND check, under the per-VM mutex) restores op.prior: the failed edge, the same answer, nothing written', async () => {
    const h = caseA();
    const { RecoveryRefusedBeforeWriteError } = jest.requireActual('../ownership/recovery-proof');
    h.compute.recoverOwnershipTags.mockRejectedValueOnce(new RecoveryRefusedBeforeWriteError({ condition: 4, reason: 'other-owner' }));
    await expect(h.svc.readoptQuarantined(ctx, 'v1', 'user:u')).rejects.toMatchObject({ status: 409, response: { code: 'readopt-refused', reason: 'other-owner' } });
    expect(h.registry.doc()).toBeNull(); // the prior (absent) shape is back
    expect(h.vmsRepo.clearQuarantineIfUnchanged).not.toHaveBeenCalled();
    expect(h.admissions.admitOrReuse).not.toHaveBeenCalled();
    expect(h.admissions.discovered).not.toHaveBeenCalled();
    expect(h.disk.stampOrgOnVmDisks).not.toHaveBeenCalled();
    const refusal = rows(h, 're-adopt-refused');
    expect(refusal).toHaveLength(1);
    expect(refusal[0].detail).toContain('condition 4: other-owner');
  });

  it.each(['recover-a', 'recover-b'] as const)('AC4 the ambiguity check runs BEFORE the kind is known, so on %s too (and on adopt and repair): a yes/unknown refuses everything, no read of the VM', async (kind) => {
    for (const scan of ['found', 'unknown'] as const) {
      const h = kind === 'recover-a' ? caseA({ scan }) : caseB({ scan });
      await expect(h.svc.readoptQuarantined(ctx, 'v1', 'user:u')).rejects.toMatchObject({ status: 409, response: { code: 'ownership-ambiguous' } });
      expect(h.stores.scanMirrorsFor).toHaveBeenCalledTimes(1);
      expect(h.compute.getVmIdentityTags).not.toHaveBeenCalled();
      expect(h.compute.recoverOwnershipTags).not.toHaveBeenCalled();
      expect(rows(h, 're-adopt-refused')[0].detail).toContain('condition 3: ambiguous');
    }
  });

  it('AC4 the check runs on ALL FOUR kinds: adopt · repair · recover-a · recover-b each call the scan exactly once, with the row\'s instance id', async () => {
    const builds: Array<[string, ReturnType<typeof make>]> = [
      ['adopt', make({ boxRows: [Q_ROW] })],
      ['repair', make({ boxRows: [Q_ROW], unmanaged: [], managedTags: { managedBy: OURS, spotOrg: NONCE } })],
      ['recover-a', caseA()],
      ['recover-b', caseB()],
    ];
    for (const [kind, h] of builds) {
      await h.svc.readoptQuarantined(ctx, 'v1', 'user:u');
      expect(h.registry.doc()!.receipts[0]).toMatchObject({ kind, outcome: 're-adopted' });
      expect(h.stores.scanMirrorsFor).toHaveBeenCalledTimes(1);
      expect(h.stores.scanMirrorsFor).toHaveBeenCalledWith(SPOT_VM.azureId, 'inst-1', 'oeng', expect.any(Function));
    }
  });

  it('AC6 a tag write with NO ANSWER stops the attempt: no success row, the quarantine is not cleared, the operation stays at `resolving` with 409 not-yet-confirmed', async () => {
    const h = caseA();
    h.compute.recoverOwnershipTags.mockRejectedValueOnce(new OwnershipWriteAnswerError('no answer', { state: 'unknown', reason: 'timeout' }, 0));
    await expect(h.svc.readoptQuarantined(ctx, 'v1', 'user:u')).rejects.toMatchObject({ status: 409, response: { code: 'ownership-write-unconfirmed', operationId: expect.any(String) } });
    expect(h.registry.doc()).toMatchObject({ state: 'op', op: { kind: 'recover-a', phase: 'resolving', attempt: 'none' } });
    expect(rows(h, 're-adopt').map((r) => r.providerEventId)).toEqual([expect.stringMatching(/:requested$/)]); // the attempt fact only
    expect(h.vmsRepo.clearQuarantineIfUnchanged).not.toHaveBeenCalled();
    expect(h.admissions.discovered).not.toHaveBeenCalled();
    expect(rows(h, 'ownership-write-unconfirmed')).toHaveLength(1);
  });

  it('AC6 a REJECTED (answered) write is not an unknown one: the failed edge restores the prior shape and the answer comes back', async () => {
    const h = caseA();
    h.compute.recoverOwnershipTags.mockRejectedValue(new OwnershipWriteAnswerError('forbidden', { state: 'rejected', status: 403 }, 0));
    await expect(h.svc.readoptQuarantined(ctx, 'v1', 'user:u')).rejects.toBeInstanceOf(OwnershipWriteAnswerError);
    expect(h.registry.doc()).toBeNull();
    expect(h.vmsRepo.clearQuarantineIfUnchanged).not.toHaveBeenCalled();
    expect(rows(h, 're-adopt-refused')).toHaveLength(1);
  });

  it('RESUME: a VERIFIED recovery whose current VM is still ours is not written again before billing and children', async () => {
    const h = caseA({
      live: live({ tags: { managedBy: OURS, spotOrg: NONCE } }),
      doc: storedDoc({ op: { request: 'readopt', attempt: 'none', phase: 'resolving', kind: 'recover-a', target: { mirrorId: 'v1', quarantineEpisode: 1 },
        writes: [{ seq: 0, kind: 'vm-tags-merge', resourceId: KEY, intent: {}, state: 'verified', issueBy: new Date() }] } }),
    });
    await h.svc.readoptQuarantined(ctx, 'v1', 'user:u');
    expect(h.compute.recoverOwnershipTags).not.toHaveBeenCalled();
    expect(h.admissions.discovered).toHaveBeenCalled();
    expect(h.disk.stampOrgOnVmDisks).toHaveBeenCalled();
    expect(h.registry.doc()).toMatchObject({ state: 'confirmed' });
    expect(h.registry.doc()!.receipts[0]).toMatchObject({ opId: 'op-held', kind: 'recover-a' });
  });

  it('RESUME: a write that LANDED but was never verified is confirmed by a FRESH read (ours) — never sent again', async () => {
    const h = caseA({
      live: live({ tags: { managedBy: OURS, spotOrg: NONCE } }), // the write landed: the box reads as ours now
      doc: storedDoc({ op: { request: 'readopt', attempt: 'none', phase: 'resolving', kind: 'recover-a', target: { mirrorId: 'v1', quarantineEpisode: 1 },
        writes: [{ seq: 0, kind: 'vm-tags-merge', resourceId: KEY, intent: {}, state: 'landed', issueBy: new Date() }] } }),
    });
    const fenced = h.registry.repo.fencedStep;
    h.registry.repo.fencedStep = jest.fn(async (key: never, write: never, p: never) => {
      const out = await fenced(key, write, p);
      const d = h.registry.doc()!; if (d.op?.writes?.[0]?.state === 'landed') { d.op.writes[0].state = 'verified'; h.registry.put(d); } // what `recordVerified` does on a server
      return out;
    });
    await h.svc.readoptQuarantined(ctx, 'v1', 'user:u');
    expect(h.compute.recoverOwnershipTags).not.toHaveBeenCalled();
    expect(h.registry.doc()).toMatchObject({ state: 'confirmed' });
  });

  it('RESUME pins the machine of the ACCEPTANCE: a successor does not follow a replacement the worker mirrored meanwhile (the instance id comes from the registry document)', async () => {
    const h = caseA({
      boxRows: [{ ...Q_ROW, vmId: 'inst-NEW' }], // the worker mirrored a replacement after the first attempt stopped
      doc: storedDoc({ azure: { resourceId: KEY, subscriptionId: 'sub-1', resourceGroup: 'rg', name: 'box', instanceId: 'inst-1' },
        op: { request: 'readopt', attempt: 'none', phase: 'resolving', kind: 'recover-a', target: { mirrorId: 'v1', quarantineEpisode: 1 } } }),
    });
    await h.svc.readoptQuarantined(ctx, 'v1', 'user:u');
    expect(h.compute.recoverOwnershipTags.mock.calls[0][5]).toMatchObject({ instanceId: 'inst-1' });
  });

  it('the row\'s recorded kind is pinned on the operation (target.mirroredPriority) so a successor with the mirror row gone still compares the SAME kind', async () => {
    const h = caseB();
    let seen: unknown;
    h.compute.recoverOwnershipTags.mockImplementation(async () => { seen = h.registry.doc()!.op.target; });
    await h.svc.readoptQuarantined(ctx, 'v1', 'user:u');
    expect(seen).toEqual({ mirrorId: 'v1', quarantineEpisode: 0, mirroredPriority: 'on-demand' });
  });

  it('a SPOT (or unrecorded) kind is not stored: the target of an ordinary re-adopt stays exactly {mirrorId, quarantineEpisode}', async () => {
    for (const priority of [undefined, 'spot']) {
      const h = caseA({ boxRows: [{ ...Q_ROW, ...(priority ? { priority } : {}) }] });
      let seen: unknown;
      h.compute.recoverOwnershipTags.mockImplementation(async () => { seen = h.registry.doc()!.op.target; });
      await h.svc.readoptQuarantined(ctx, 'v1', 'user:u');
      expect(seen).toEqual({ mirrorId: 'v1', quarantineEpisode: 0 });
    }
  });
});
