import { AzureDiskService } from '../src/azure/azure-disk.service';
/** Fresh design regressions, isolated Mongo and controlled Azure ports; never customer Azure. */
import { MtGovernanceService } from '../src/org/mt-governance/mt-governance.service';
import { OwnershipAdminService } from '../src/org/ownership/ownership-admin.service';
import { MongoAuditRepo } from '../src/org/repos/audit.repo';
import * as records from '../src/org/ownership/ownership-record';
import { MtVmOpsService } from '../src/org/mt-vms/mt-vmops.service';
import { OwnershipOperationsService, type BeginInput } from '../src/org/ownership/ownership-operations.service';
import { OperationLostError } from '../src/org/ownership/ownership-fence';
import { OP_MAX_AGE_MS } from '../src/org/ownership/ownership-record';
import { boot, shutdown, seedUsers, adminOfNewOrg, armId, claimDoc, seedBox, CrashError, type Booted, type Actor, SUB, RG } from './ownership-ops-harness';
import { NAMES, strangerCode } from './connection-names';

describe('ownership acceptance completion rights (real Mongo)', () => {
  let b: Booted;
  let A: Actor;
  let seq = 0;
  const ops = () => b.app.get(OwnershipOperationsService);
  const input = (): BeginInput => {
    const name = `acceptance-${++seq}`;
    return { ctx: A.ctx, accountId: A.accountId, request: 'adopt', actor: `user:${A.username}`,
      azure: { resourceId: armId(name).toLowerCase(), subscriptionId: SUB, resourceGroup: RG, name },
      vmAzureId: armId(name), account: null, observe: async () => ({ observed: 'unmanaged', tagNames: [], readAt: new Date() }) };
  };
  beforeAll(async () => {
    b = await boot();
    await seedUsers(b.app, ['acceptance-own']);
    A = await adminOfNewOrg(b.app, 'acceptance-own', 'Acceptance ownership');
  }, 180_000);
  afterAll(async () => { await shutdown(b); });
  afterEach(() => { ops().clocks = { wallNow: Date.now, monoNow: () => performance.now() }; });

  it.each(['wall', 'monotonic'] as const)('terminal and compensation refuse %s expiry before a renewal tick', async clock => {
    let wall = Date.now(); let mono = 0;
    ops().clocks = { wallNow: () => wall, monoNow: () => mono };
    const req = input();
    const result = await ops().begin(req);
    if (result.kind !== 'run') throw new Error('expected running operation');
    const h = result.handle;
    const write = jest.fn();
    try {
      if (clock === 'wall') wall += OP_MAX_AGE_MS + 1_000;
      else mono += OP_MAX_AGE_MS + 1_000;
      await expect(ops().terminal(h, 'confirmed', 'adopted', write)).rejects.toBeInstanceOf(OperationLostError);
      await expect(ops().fail(h, 'refused', write)).rejects.toBeInstanceOf(OperationLostError);
      expect(write).not.toHaveBeenCalled();
      expect(await claimDoc(b, req.vmAzureId)).toMatchObject({ state: 'op', op: { id: h.opId } });
    } finally { h.stop(); }
  });
  it.each(['terminal', 'fail'] as const)('Mongo refuses expired %s even when the process clocks and handle are still valid', async kind => {
    const req = input();
    const result = await ops().begin(req);
    if (result.kind !== 'run') throw new Error('expected running operation');
    const h = result.handle;
    const write = jest.fn();
    try {
      await b.mongo.registryCollection('vm_claims').updateOne({ _id: h.id, orgId: A.orgId } as never, { $set: { 'op.maxAgeAt': new Date(0) } });
      const complete = kind === 'terminal' ? ops().terminal(h, 'confirmed', 'adopted', write) : ops().fail(h, 'refused', write);
      await expect(complete).rejects.toBeInstanceOf(OperationLostError);
      expect(write).not.toHaveBeenCalled();
      expect(await claimDoc(b, req.vmAzureId)).toMatchObject({ state: 'op', op: { id: h.opId } });
    } finally { h.stop(); }
  });
  it('a lost failed response can be replayed after restoring an absent claim', async () => {
    const req = input(); const result = await ops().begin(req);
    if (result.kind !== 'run') throw new Error('expected running operation');
    const h = result.handle;
    try {
      await ops().fail(h, 'provider refused before send');
      expect(await claimDoc(b, req.vmAzureId)).toBeNull();
      const replay = await ops().begin({ ...req, operationId: h.opId });
      if (replay.kind === 'run') replay.handle.stop();
      expect(replay).toMatchObject({ kind: 'receipt', receipt: { opId: h.opId, request: 'adopt', outcome: 'failed' } });
      expect(await claimDoc(b, req.vmAzureId)).toBeNull();
    } finally { h.stop(); }
  });
  it('an unknown named retry cannot create a new operation', async () => {
    const req = input();
    const result = await ops().begin({ ...req, operationId: 'unknown-operation' }).then(r => {
      if (r.kind === 'run') r.handle.stop();
      return r;
    }, (err: unknown) => err);
    expect(result).toMatchObject({ status: 404 });
    expect(await claimDoc(b, req.vmAzureId)).toBeNull();
  });

  it('failure archive and claim removal roll back together when the protected audit fails', async () => {
    const req = input(); const result = await ops().begin(req);
    if (result.kind !== 'run') throw new Error('expected running operation');
    const h = result.handle;
    try {
      await expect(ops().fail(h, '$literal-reason', async () => { throw new Error('audit unavailable'); })).rejects.toThrow('audit unavailable');
      expect(await claimDoc(b, req.vmAzureId)).toMatchObject({ op: { id: h.opId } });
      expect(await ops().repo.archivedReceipt(A.orgId, h.id, h.opId)).toBeNull();
      await ops().fail(h, '$literal-reason');
      expect(await ops().repo.archivedReceipt(A.orgId, h.id, h.opId)).toMatchObject({ reason: '$literal-reason' });
    } finally { h.stop(); }
  });
  it('keeps five archived failures and binds replay to request, resource and account', async () => {
    const req = input(); const ids: string[] = [];
    for (let n = 0; n < 7; n++) {
      const result = await ops().begin(req);
      if (result.kind !== 'run') throw new Error('expected running operation');
      try { ids.push(result.handle.opId); await ops().fail(result.handle, 'not sent'); }
      finally { result.handle.stop(); }
    }
    expect(await ops().repo.archivedReceipt(A.orgId, req.vmAzureId, ids[0])).toBeNull();
    const operationId = ids.at(-1)!;
    for (const other of [{ ...req, accountId: 'different' }, { ...req, request: 'release' as const }, input(), { ...req, ctx: { ...req.ctx, orgId: 'foreign' } }]) {
      await expect(ops().begin({ ...other, operationId })).rejects.toMatchObject({ status: 404 });
    }
    expect(await ops().begin({ ...req, operationId })).toMatchObject({ kind: 'receipt', receipt: { opId: operationId, outcome: 'failed' } });
    expect(await claimDoc(b, req.vmAzureId)).toBeNull();
  });

  it('restoring another owner cannot give it the failing organization receipt', async () => {
    const req = input(); const id = req.azure.resourceId;
    await b.mongo.registryCollection('vm_claims').insertOne({ _id: id, orgId: 'old-org', accountId: 'old-account',
      state: 'released', nonce: 'none', claimedAt: new Date(), releasedAt: new Date(), gen: 2, azure: req.azure, receipts: [] } as never);
    const result = await ops().begin(req);
    if (result.kind !== 'run') throw new Error('expected running operation');
    const h = result.handle;
    try {
      await ops().fail(h, 'not sent');
      const restored = await claimDoc(b, id);
      expect(restored).toMatchObject({ state: 'released', orgId: 'old-org', accountId: 'old-account', receipts: [] });
      expect(await ops().begin({ ...req, operationId: h.opId })).toMatchObject({ kind: 'receipt', receipt: { opId: h.opId, outcome: 'failed' } });
      expect(await ops().repo.archivedReceipt('old-org', id, h.opId)).toBeNull();
    } finally { h.stop(); }
  });
  it.each(['adopt', 'readopt'] as const)('public named %s returns a failure receipt even after the claim and mirror are gone', async request => {
    const req = { ...input(), request, ...(request === 'readopt' ? { target: { mirrorId: 'gone-mirror' } } : {}) };
    const result = await ops().begin(req);
    if (result.kind !== 'run') throw new Error('expected running operation');
    const h = result.handle;
    try {
      await ops().fail(h, 'not sent');
      const url = request === 'adopt' ? '/api/mt/governance/adopt' : '/api/mt/vms/gone-mirror/re-adopt';
      const body = request === 'adopt' ? { accountId: A.accountId, azureId: req.vmAzureId, operationId: h.opId } : { operationId: h.opId };
      const response = await A.agent.post(url).set('x-csrf-token', A.csrf).send(body).expect(request === 'adopt' ? 200 : 201);
      expect(response.body).toEqual({ operationId: h.opId, request, outcome: 'failed', reason: 'failed-before-write' });
      await A.agent.post(url).set('x-csrf-token', A.csrf).send({ ...body, operationId: 'unknown-id' }).expect(404);
      await A.agent.post(url).set('x-csrf-token', A.csrf).send({ ...body, operationId: { injected: true } }).expect(400);
      await A.agent.post(url).set('x-csrf-token', A.csrf).send({ ...body, operationId: null }).expect(400);
      expect(await claimDoc(b, req.vmAzureId)).toBeNull();
      expect(b.azure.sends).toEqual({ claim: 0, remove: 0, disk: 0, ip: 0 });
    } finally { h.stop(); }
  });

  it('named readopt returns its receipt if a peer completes between named lookup and mirror lookup', async () => {
    const req = input(); const name = req.azure.name;
    const box = await seedBox(b, A, name, { quarantinedAt: new Date(), quarantineReason: 'tag-drift', quarantineVersion: 1 });
    const result = await ops().begin({ ...req, request: 'readopt', target: { mirrorId: box._id, quarantineEpisode: 1 } });
    if (result.kind !== 'run') throw new Error('expected operation');
    const h = result.handle; const original = ops().namedMirrorReceipt.bind(ops()); let first = true;
    const spy = jest.spyOn(ops(), 'namedMirrorReceipt').mockImplementation(async (...args) => {
      const receipt = await original(...args);
      if (first) { first = false; await ops().terminal(h, 'confirmed', 're-adopted', async session => {
        await b.store.for(A.orgId).collection('vms').updateOne({ _id: box._id } as never, { $set: { quarantinedAt: null, quarantineReason: null } }, { session });
      }); }
      return receipt;
    });
    try {
      const response = await A.agent.post(`/api/mt/vms/${box._id}/re-adopt`).set('x-csrf-token', A.csrf).send({ operationId: h.opId }).expect(201);
      expect(response.body).toEqual({ operationId: h.opId, request: 'readopt', outcome: 're-adopted' });
    } finally { spy.mockRestore(); h.stop(); }
  });
  it('named release cannot return a newer receipt when a peer completes after named lookup', async () => {
    const req = { ...input(), request: 'release' as const, target: { mirrorId: 'gone-release' } };
    const result = await ops().begin(req); if (result.kind !== 'run') throw new Error('expected operation');
    const h = result.handle; const original = ops().namedMirrorReceipt.bind(ops()); let first = true;
    const spy = jest.spyOn(ops(), 'namedMirrorReceipt').mockImplementation(async (...args) => {
      const receipt = await original(...args);
      if (first) {
        first = false; await ops().terminal(h, 'released', 'released-first');
        const next = await ops().begin(req); if (next.kind !== 'run') throw new Error('expected successor');
        try { await ops().terminal(next.handle, 'released', 'released-second'); } finally { next.handle.stop(); }
      }
      return receipt;
    });
    try {
      expect(await b.app.get(MtVmOpsService).release(A.ctx, 'gone-release', { operationId: h.opId })).toEqual({ operationId: h.opId, outcome: 'released-first' });
    } finally { spy.mockRestore(); h.stop(); }
  });
  it.each(['ended', 'unknown'] as const)('unnamed retry through another account cannot resume or settle an %s operation', async state => {
    const req = input(); const result = await ops().begin(req); if (result.kind !== 'run') throw new Error('expected operation');
    const h = result.handle; await ops().endAttempt(h); h.stop();
    if (state === 'unknown') await b.mongo.registryCollection('vm_claims').updateOne({ _id: h.id, orgId: A.orgId } as never,
      { $set: { 'op.writes': [{ seq: 0, kind: 'vm-tags-merge', resourceId: h.id, state: 'unknown', issueBy: new Date(0), intent: {} }] } });
    const observe = jest.fn(async () => ({ observed: 'unmanaged' as const, tagNames: [], readAt: new Date() }));
    const response = await ops().begin({ ...req, accountId: 'other-account', observe }).then(r => { if (r.kind === 'run') r.handle.stop(); return r; }, (err: unknown) => err);
    expect(response).toMatchObject({ status: 409 }); expect(observe).not.toHaveBeenCalled();
    expect(await claimDoc(b, h.id)).toMatchObject({ accountId: A.accountId, op: { id: h.opId, attempt: 'none' } });
  });

  it('an original recorded instance survives changed and omitted retry hints', async () => {
    const req = input(); req.azure.instanceId = 'recorded-instance';
    const first = await ops().begin(req); if (first.kind !== 'run') throw new Error('expected operation');
    await ops().endAttempt(first.handle); first.handle.stop();
    const changedHint = await ops().begin({ ...req, azure: { ...req.azure, instanceId: 'replacement' } });
    if (changedHint.kind !== 'run') throw new Error('expected original operation');
    expect(changedHint.handle.azure.instanceId).toBe('recorded-instance');
    await ops().endAttempt(changedHint.handle); changedHint.handle.stop();
    const resumed = await ops().begin({ ...req, azure: { ...req.azure, instanceId: undefined } });
    if (resumed.kind !== 'run') throw new Error('expected resumed operation');
    try {
      expect(resumed.handle.opId).toBe(first.handle.opId);
      expect(resumed.handle.azure.instanceId).toBe('recorded-instance');
      await ops().terminal(resumed.handle, 'confirmed', 'adopted');
      const next = await ops().begin({ ...req, accountId: 'new-account-after-completion' });
      if (next.kind !== 'run') throw new Error('expected new operation');
      try { expect(next.handle.opId).not.toBe(first.handle.opId); await ops().fail(next.handle, 'not sent'); }
      finally { next.handle.stop(); }
    } finally { resumed.handle.stop(); }
  });

  it.each([true, false])('override must lose to an intervening renewal (renewed=%s)', async renewed => {
    const req = { ...input(), accountId: 'deleted-account' };
    const result = await ops().begin(req); if (result.kind !== 'run') throw new Error('expected operation');
    const h = result.handle; h.stop();
    await b.mongo.registryCollection('vm_claims').updateOne({ _id: h.id, orgId: A.orgId } as never, { $set: {
      'op.renewedAt': new Date(Date.now() - 6 * 60_000), 'op.writes': [{ seq: 0, kind: 'disk-tags', resourceId: h.id, state: 'accepted', poller: 'test-poller', intent: {}, issueBy: new Date() }],
    } });
    const audit = (b.app.get(OwnershipAdminService) as unknown as { audit: MongoAuditRepo }).audit; const prepare = audit.prepare.bind(audit);
    const spy = jest.spyOn(audit, 'prepare').mockImplementationOnce(async ctx => {
      await prepare(ctx);
      if (renewed) expect(await ops().repo.renew({ id: h.id, orgId: h.orgId, opId: h.opId, attempt: h.session.attempt })).toBe(true);
    });
    try {
      const override = b.app.get(OwnershipAdminService).override('operator-test', h.id);
      if (renewed) {
        await expect(override).rejects.toMatchObject({ status: 409 });
        expect((await claimDoc(b, h.id))!.op.writes[0].state).toBe('accepted');
        expect(await b.store.for(A.orgId).collection('audit').countDocuments({ action: 'ownership-override', vmAzureId: h.id })).toBe(0);
      } else {
        expect(await override).toMatchObject({ operationId: h.opId, abandonedWrites: 1 });
        expect((await claimDoc(b, h.id))!.op.writes[0].state).toBe('unknown-abandoned');
      }
    } finally { expect(spy).toHaveBeenCalledTimes(1); spy.mockRestore(); }
  });
  it('server-live override is refused even if the application predicts a stale lease', async () => {
    const req = { ...input(), accountId: 'deleted-account' };
    const result = await ops().begin(req); if (result.kind !== 'run') throw new Error('expected operation');
    const h = result.handle; h.stop();
    await b.mongo.registryCollection('vm_claims').updateOne({ _id: h.id, orgId: A.orgId } as never, { $set: {
      'op.writes': [{ seq: 0, kind: 'disk-tags', resourceId: h.id, state: 'accepted', poller: 'test-poller', intent: {}, issueBy: new Date() }],
    } });
    const clockPrediction = jest.spyOn(records, 'leaseIsLive').mockReturnValue(false);
    try {
      await expect(b.app.get(OwnershipAdminService).override('operator-test', h.id)).rejects.toMatchObject({ status: 409 });
      expect((await claimDoc(b, h.id))!.op.writes[0].state).toBe('accepted');
    } finally { clockPrediction.mockRestore(); }
  });

  it('override refuses an account that recovers after the initial health check', async () => {
    const req = { ...input(), accountId: 'recovered-account' };
    await b.store.for(A.orgId).collection('accounts').insertOne({ _id: req.accountId, orgId: A.orgId, source: 'sp-secret',
      lastError: null, lastTokenOkAt: null, secretExpiresAt: new Date(0) } as never);
    const result = await ops().begin(req); if (result.kind !== 'run') throw new Error('expected operation');
    const h = result.handle; await ops().endAttempt(h); h.stop();
    await b.mongo.registryCollection('vm_claims').updateOne({ _id: h.id, orgId: A.orgId } as never, { $set: {
      'op.writes': [{ seq: 0, kind: 'disk-tags', resourceId: h.id, state: 'accepted', poller: 'test-poller', intent: {}, issueBy: new Date() }],
    } });
    const audit = (b.app.get(OwnershipAdminService) as unknown as { audit: MongoAuditRepo }).audit; const original = audit.prepare.bind(audit);
    const spy = jest.spyOn(audit, 'prepare').mockImplementationOnce(async ctx => {
      await original(ctx);
      await b.store.for(A.orgId).collection('accounts').updateOne({ _id: req.accountId } as never,
        { $set: { secretExpiresAt: new Date(Date.now() + 365 * 86400_000), lastTokenOkAt: new Date() } });
    });
    try {
      await expect(b.app.get(OwnershipAdminService).override('operator-test', h.id)).rejects.toMatchObject({ status: 409 });
      expect((await claimDoc(b, h.id))!.op.writes[0].state).toBe('accepted');
      expect(await b.store.for(A.orgId).collection('audit').countDocuments({ action: 'ownership-override', vmAzureId: h.id })).toBe(0);
    } finally { expect(spy).toHaveBeenCalledTimes(1); spy.mockRestore(); }
  });

  it.each(['foreign', 'unmanaged', 'absent', 'unreadable', 'ours'] as const)('resumed repair re-proves parent ownership before touching a child (parent=%s)', async parent => {
    const req = input(); const name = req.azure.name;
    b.azure.addVm(name, { tags: { managedBy: NAMES.managedValue, [NAMES.owner]: A.nonce } });
    b.azure.diskIds = [req.vmAzureId.replace(`/virtualMachines/${name}`, `/disks/${name}-disk`)]; b.azure.diskTagged.clear();
    b.azure.sends = { claim: 0, remove: 0, disk: 0, ip: 0 };
    const gov = b.app.get(MtGovernanceService); const advance = ops().advance.bind(ops());
    const crash = jest.spyOn(ops(), 'advance').mockImplementation(async (...args: Parameters<typeof advance>) => {
      const result = await advance(...args); if (args[1] === 'resolving') throw new CrashError(); return result;
    });
    const noCompensation = jest.spyOn(ops(), 'settleFailure').mockImplementation(async (_h, err) => { throw err; });
    try { await expect(gov.adopt(A.ctx, A.accountId, req.vmAzureId, 'test')).rejects.toBeInstanceOf(CrashError); }
    finally { crash.mockRestore(); noCompensation.mockRestore(); }
    expect(await claimDoc(b, req.vmAzureId)).toMatchObject({ op: { phase: 'resolving', kind: 'repair' } });
    await b.mongo.registryCollection('vm_claims').updateOne({ _id: req.azure.resourceId, orgId: A.orgId } as never, { $set: { 'op.renewedAt': new Date(0) } });
    if (parent === 'foreign') b.azure.vm(name).tags = { managedBy: NAMES.managedValue, [NAMES.owner]: strangerCode('b') };
    if (parent === 'unmanaged') b.azure.vm(name).tags = {};
    if (parent === 'absent') b.azure.vm(name).exists = false;
    if (parent === 'unreadable') b.azure.revokedStatus = 403;
    try {
      const retry = gov.adopt(A.ctx, A.accountId, req.vmAzureId, 'test');
      if (parent === 'ours') {
        await retry; expect(b.azure.sends.disk).toBe(1);
        expect(await claimDoc(b, req.vmAzureId)).toMatchObject({ state: 'confirmed' });
      } else {
        await expect(retry).rejects.toMatchObject({ status: 409 });
        expect(b.azure.sends.disk).toBe(0);
        expect(b.azure.diskTagged.size).toBe(0);
      }
      expect(b.azure.sends.claim).toBe(0); expect(b.azure.sends.ip).toBe(0);
    } finally { b.azure.revokedStatus = null; b.azure.diskIds = []; }
  });

  it.each(['adopt', 'recovery'] as const)('a historical verified %s claim requires current ownership on takeover', async mode => {
    for (const parent of ['foreign', 'unmanaged', 'ours'] as const) {
      const req = input(); const name = req.azure.name;
      const gov = b.app.get(MtGovernanceService);
      const box = mode === 'recovery' ? await seedBox(b, A, name, { quarantinedAt: new Date(), quarantineVersion: 1, quarantineReason: 'tag-drift' }) : null;
      b.azure.addVm(name, { tags: mode === 'recovery' ? { managedBy: NAMES.managedValue } : {} });
      b.azure.diskIds = [req.vmAzureId.replace(`/virtualMachines/${name}`, `/disks/${name}-disk`)]; b.azure.diskTagged.clear();
      b.azure.sends = { claim: 0, remove: 0, disk: 0, ip: 0 };
      const advance = ops().advance.bind(ops());
      const crash = jest.spyOn(ops(), 'advance').mockImplementation(async (...args: Parameters<typeof advance>) => {
        if (args[1] === 'claim-issued') throw new CrashError();
        return advance(...args);
      });
      const noCompensation = jest.spyOn(ops(), 'settleFailure').mockImplementation(async (_h, err) => { throw err; });
      try {
        await expect(mode === 'recovery' ? gov.readoptQuarantined(A.ctx, box!._id, 'test') : gov.adopt(A.ctx, A.accountId, req.vmAzureId, 'test')).rejects.toBeInstanceOf(CrashError);
      } finally { crash.mockRestore(); noCompensation.mockRestore(); }
      const before = await claimDoc(b, req.vmAzureId);
      expect(before).toMatchObject({ state: 'op', op: { phase: mode === 'recovery' ? 'resolving' : 'admitted', writes: [expect.objectContaining({ state: 'verified' })] } });
      await b.mongo.registryCollection('vm_claims').updateOne({ _id: req.azure.resourceId, orgId: A.orgId } as never, { $set: { 'op.renewedAt': new Date(0) } });
      const parentTags: Record<string, string> = parent === 'foreign' ? { managedBy: NAMES.managedValue, [NAMES.owner]: strangerCode('c') }
        : parent === 'unmanaged' ? {} : { managedBy: NAMES.managedValue, [NAMES.owner]: A.nonce };
      b.azure.vm(name).tags = parentTags;
      const sends = { ...b.azure.sends };
      try {
        const retry = mode === 'recovery' ? gov.readoptQuarantined(A.ctx, box!._id, 'test') : gov.adopt(A.ctx, A.accountId, req.vmAzureId, 'test');
        if (parent === 'ours') {
          await retry; expect(b.azure.sends.disk).toBe(sends.disk + 1);
          expect(await claimDoc(b, req.vmAzureId)).toMatchObject({ state: 'confirmed' });
        } else {
          await expect(retry).rejects.toMatchObject({ status: 409 });
          expect(b.azure.sends).toEqual(sends); expect(b.azure.diskTagged.size).toBe(0);
          expect(b.azure.vm(name).tags).toEqual(parentTags);
          expect(await claimDoc(b, req.vmAzureId)).toMatchObject({ state: 'op', op: { id: before!.op.id, phase: before!.op.phase } });
        }
        expect(b.azure.sends.claim).toBe(sends.claim);
      } finally { b.azure.diskIds = []; }
    }
  });

  it.each(['foreign-org', 'same-org'] as const)('a delayed absent acquisition cannot borrow a %s successor fence', async successorKind => {
    const req = input(); b.azure.addVm(req.azure.name);
    let successorActor = A;
    if (successorKind === 'foreign-org') {
      await seedUsers(b.app, ['delayed-acquire-peer']);
      successorActor = await adminOfNewOrg(b.app, 'delayed-acquire-peer', 'Delayed acquisition peer');
    }
    let enter!: () => void; const entered = new Promise<void>(resolve => { enter = resolve; });
    let release!: () => void; const held = new Promise<void>(resolve => { release = resolve; });
    let intercepted = false;
    const registry = b.mongo.registryCollection.bind(b.mongo);
    const access = jest.spyOn(b.mongo, 'registryCollection').mockImplementation(name => {
      const collection = registry(name);
      if (name !== 'vm_claims') return collection;
      return new Proxy(collection, { get(target, property) {
        const method = Reflect.get(target, property);
        if (typeof method !== 'function') return method;
        if (property !== 'updateOne' && property !== 'findOneAndUpdate') return method.bind(target);
        return async (...args: unknown[]) => {
          const result = await Reflect.apply(method, target, args);
          const filter = args[0] as { _id?: string };
          const options = args[2] as { upsert?: boolean } | undefined;
          if (!intercepted && options?.upsert && filter._id === req.azure.resourceId) {
            intercepted = true; enter(); await held;
          }
          return result;
        };
      } });
    });
    const pending = ops().begin(req);
    try {
      await entered;
      const inserted = await claimDoc(b, req.vmAzureId);
      expect(inserted).toMatchObject({ orgId: A.orgId, accountId: A.accountId, state: 'op' });
      await registry('vm_claims').updateOne({ _id: req.azure.resourceId, orgId: A.orgId } as never, { $set: { 'op.renewedAt': new Date(0) } });
      await b.app.get(OwnershipAdminService).abandon(A.ctx, req.vmAzureId, 'test');
      expect(await claimDoc(b, req.vmAzureId)).toBeNull();
      const next = await ops().begin({ ...req, ctx: successorActor.ctx, accountId: successorActor.accountId });
      if (next.kind !== 'run') throw new Error('expected successor operation');
      try {
        const before = await claimDoc(b, req.vmAzureId);
        release();
        const original = await pending;
        if (original.kind !== 'run') throw new Error('expected original post-image');
        try {
          expect(original.handle.orgId).toBe(A.orgId);
          expect(original.handle.opId).toBe(inserted!.op.id);
          expect(original.handle.session.attempt).toBe(inserted!.op.attempt);
          expect(original.handle.azure).toEqual(inserted!.azure);
          const protectedWrite = jest.fn();
          await expect(ops().terminal(original.handle, 'confirmed', 'adopted', protectedWrite)).rejects.toBeInstanceOf(OperationLostError);
          expect(protectedWrite).not.toHaveBeenCalled();
          expect(await claimDoc(b, req.vmAzureId)).toEqual(before);
        } finally { original.handle.stop(); }
      } finally { next.handle.stop(); }
    } finally { release(); await pending.then(r => { if (r.kind === 'run') r.handle.stop(); }, () => undefined); access.mockRestore(); }
  });

  it.each(['wall', 'monotonic', 'lost', 'server'] as const)('a child disk read crossing %s expiry cannot mint a new send', async expiry => {
    let wall = Date.now(); let mono = 0;
    ops().clocks = { wallNow: () => wall, monoNow: () => mono };
    const req = input(); const started = await ops().begin(req);
    if (started.kind !== 'run') throw new Error('expected operation');
    const h = started.handle; const diskId = req.vmAzureId.replace(`/virtualMachines/${req.azure.name}`, '/disks/expiry-child');
    let enter!: () => void; const entered = new Promise<void>(resolve => { enter = resolve; });
    let release!: () => void; const held = new Promise<void>(resolve => { release = resolve; });
    let diskTags: Record<string, string> = {};
    const get = jest.fn(async () => { enter(); await held; return { tags: { ...diskTags } }; });
    const beginUpdate = jest.fn(async (_rg: string, _name: string, body: { tags: Record<string, string> }) => {
      diskTags = body.tags;
      return { isDone: () => true, toString: () => 'completed-test-poller', getOperationState: () => ({ status: 'succeeded' }) };
    });
    const disk = new AzureDiskService();
    const client = jest.spyOn(disk as never, 'clientFor').mockReturnValue({ disks: { get, beginUpdate } } as never);
    const list = jest.spyOn(disk, 'listDisks').mockResolvedValue([{ id: diskId, name: 'expiry-child', ephemeral: false }] as never);
    const oldGate = process.env.ALLOW_LIVE_TAG_WRITES; process.env.ALLOW_LIVE_TAG_WRITES = 'true';
    const pending = disk.stampOrgOnVmDisks({ subscriptionId: SUB } as never, RG, req.azure.name, A.nonce,
      { subscriptionId: SUB, resourceGroup: RG }, h.token);
    try {
      await entered;
      if (expiry === 'wall') wall = h.op.maxAgeAt.getTime();
      else if (expiry === 'monotonic') mono += OP_MAX_AGE_MS;
      else if (expiry === 'lost') h.lost = true;
      else await b.mongo.registryCollection('vm_claims').updateOne({ _id: h.id, orgId: A.orgId } as never, { $set: { 'op.maxAgeAt': new Date(0) } });
      release();
      await expect(pending).rejects.toBeInstanceOf(OperationLostError);
      expect(beginUpdate).not.toHaveBeenCalled();
      expect((await claimDoc(b, h.id))!.op.writes).toEqual([]);
    } finally {
      release(); await pending.catch(() => undefined); h.stop(); client.mockRestore(); list.mockRestore();
      if (oldGate === undefined) delete process.env.ALLOW_LIVE_TAG_WRITES; else process.env.ALLOW_LIVE_TAG_WRITES = oldGate;
    }
  });

  it('expiry blocks an existing ticket send but permits its answer and unsent bookkeeping', async () => {
    const req = input(); const started = await ops().begin(req);
    if (started.kind !== 'run') throw new Error('expected operation');
    const h = started.handle;
    try {
      const sent = await h.token.recordIntent({ kind: 'disk-tags', resourceId: 'disk-sent', intent: {} });
      sent.handOff(); await sent.issuedAtRecorded();
      const unsent = await h.token.recordIntent({ kind: 'disk-tags', resourceId: 'disk-unsent', intent: {} });
      expect(unsent.mayIssue()).toBe(true);
      h.lost = true;
      await b.mongo.registryCollection('vm_claims').updateOne({ _id: h.id, orgId: A.orgId } as never, { $set: { 'op.maxAgeAt': new Date(0) } });
      expect(unsent.mayIssue()).toBe(false);
      await sent.recordAnswer({ state: 'landed', status: 200 });
      await sent.recordVerified({ claimedByUs: true });
      await unsent.recordUnsent();
      expect((await claimDoc(b, h.id))!.op.writes.map((w: { state: string }) => w.state)).toEqual(['verified', 'unsent']);
      await expect(h.token.recordIntent({ kind: 'disk-tags', resourceId: 'new-disk', intent: {} })).rejects.toBeInstanceOf(OperationLostError);
    } finally { h.stop(); }
  });

  it.each(['wall', 'monotonic', 'server'] as const)('phase advance refuses %s expiry before protected billing or audit work', async expiry => {
    let wall = Date.now(); let mono = 0;
    ops().clocks = { wallNow: () => wall, monoNow: () => mono };
    const req = input(); const started = await ops().begin(req);
    if (started.kind !== 'run') throw new Error('expected operation');
    const h = started.handle; const protectedWrite = jest.fn();
    try {
      if (expiry === 'wall') wall = h.op.maxAgeAt.getTime();
      else if (expiry === 'monotonic') mono += OP_MAX_AGE_MS;
      else await b.mongo.registryCollection('vm_claims').updateOne({ _id: h.id, orgId: A.orgId } as never, { $set: { 'op.maxAgeAt': new Date(0) } });
      await expect(ops().advance(h, 'admitted', { write: protectedWrite })).rejects.toBeInstanceOf(OperationLostError);
      expect(protectedWrite).not.toHaveBeenCalled();
      expect(await claimDoc(b, h.id)).toMatchObject({ state: 'op', op: { phase: 'accepted' } });
      await ops().endAttempt(h); // expiry does not prevent safe attempt termination
      expect((await claimDoc(b, h.id))!.op.attempt).toBe('none');
    } finally { h.stop(); }
  });

});
