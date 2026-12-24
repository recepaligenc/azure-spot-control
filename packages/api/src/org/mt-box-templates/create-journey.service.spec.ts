import { createPayloadHash, requestedManifestOf, CreateJourneyService } from './create-journey.service';

/**
 * The create journey's PURE rules: the replay identity of a request and the expected-outcome manifest written with the
 * reservation (design §3.2 F1-02). The I/O around them is tested against real Mongo in test/box-templates-wired-*.e2e-spec.ts.
 */
describe('createPayloadHash — the replay identity of a create', () => {
  const base = { name: 'devbox', accountId: 'a1', region: 'eastus', size: 'Standard_D2as_v5', maxPrice: -1 };

  it('does not depend on key order, on undefined members, or on the request id itself', () => {
    const a = createPayloadHash({ ...base, requestId: 'one' });
    expect(createPayloadHash({ requestId: 'two', maxPrice: -1, size: base.size, region: base.region, accountId: 'a1', name: 'devbox', publicIp: undefined })).toBe(a);
  });

  it.each([
    ['name', { name: 'other' }], ['account', { accountId: 'a2' }], ['region', { region: 'westus2' }], ['size', { size: 'Standard_D4as_v5' }],
    ['max price', { maxPrice: 0.5 }], ['public ip', { publicIp: false }], ['data disk', { dataDiskGb: 64 }], ['kept disk', { existingDataDiskId: '/x/d' }],
    ['schedule', { schedule: { enabled: true, openUk: '09:00', closeUk: '17:00', days: [1], tz: 'Europe/London' } }],
    ['template', { fromTemplate: { templateId: 'tpl1', versionId: 'tv1' } }], ['ssh key', { sshPublicKey: 'ssh-ed25519 AAAA' }],
    ['mode', { provisionMode: 'live' }], ['project', { project: 'p' }], ['os disk', { osDiskGb: 100 }], ['cidr', { sshSourceCidr: '203.0.113.7/32' }],
    ['on-demand confirm', { confirmOnDemand: true }], ['priority', { priority: 'on-demand' }],
  ])('a different %s is a different request', (_what, change) => {
    expect(createPayloadHash({ ...base, ...change })).not.toBe(createPayloadHash(base));
  });

  it('a nested schedule is hashed by value (key order inside it does not matter)', () => {
    const s1 = { enabled: true, openUk: '09:00', closeUk: '17:00', days: [1, 2], tz: 'Europe/London' };
    const s2 = { tz: 'Europe/London', days: [1, 2], closeUk: '17:00', openUk: '09:00', enabled: true };
    expect(createPayloadHash({ ...base, schedule: s1 })).toBe(createPayloadHash({ ...base, schedule: s2 }));
  });

  it('a field outside the request grammar is NOT part of the identity (the server-set instance id cannot move it)', () => {
    expect(createPayloadHash({ ...base, existingDataDiskInstanceId: 'uid', scheduleTz: 'x' })).toBe(createPayloadHash(base));
  });
});

describe('requestedManifestOf — what the request asked for', () => {
  const base = { size: 'Standard_D2as_v5', region: 'eastus' };

  it('defaults: public ip yes, no data disk, the default OS disk, no schedule', () => {
    expect(requestedManifestOf(base)).toEqual({ publicIp: true, dataDisk: { kind: 'none' }, osDiskGb: 64, schedule: null, size: base.size, region: base.region });
  });

  it('a new data disk names its size and the SKU the provisioner creates it with', () => {
    expect(requestedManifestOf({ ...base, dataDiskGb: 128 }).dataDisk).toEqual({ kind: 'new', sizeGb: 128, sku: 'Premium_LRS' });
    expect(requestedManifestOf({ ...base, dataDiskGb: 0 }).dataDisk).toEqual({ kind: 'none' });
  });

  it('a kept disk names the disk (lower-cased) and the instance the pre-spend check approved', () => {
    expect(requestedManifestOf({ ...base, existingDataDiskId: '/Subscriptions/S/Disks/D', existingDataDiskInstanceId: 'uid' }).dataDisk)
      .toEqual({ kind: 'kept', diskId: '/subscriptions/s/disks/d', instanceId: 'uid' });
  });

  it('a kept disk wins over dataDiskGb (the two are exclusive upstream, so this is only the manifest\'s tiebreak)', () => {
    expect(requestedManifestOf({ ...base, existingDataDiskId: '/d', existingDataDiskInstanceId: 'u', dataDiskGb: 64 }).dataDisk.kind).toBe('kept');
  });

  it('publicIp false and an explicit OS disk are carried; a DISABLED schedule is none', () => {
    const m = requestedManifestOf({ ...base, publicIp: false, osDiskGb: 100, schedule: { enabled: false } });
    expect(m).toMatchObject({ publicIp: false, osDiskGb: 100, schedule: null });
    const sched = { enabled: true, openUk: '09:00', closeUk: '17:00', days: [1] };
    expect(requestedManifestOf({ ...base, schedule: sched }).schedule).toEqual(sched);
  });
});

describe('CreateJourneyService — the progress port', () => {
  function make() {
    const recorder = { recordIntent: jest.fn(async () => undefined), recordVerified: jest.fn(async () => undefined), recordOperation: jest.fn(async () => undefined) };
    const j = new CreateJourneyService(
      {} as never, recorder as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never,
    );
    return { j, recorder };
  }
  const ctx = { orgId: 'o1' } as never;

  it('intend / verified write to the ATTEMPT\'S OWN row with the identity and a timestamp', async () => {
    const { j, recorder } = make();
    const port = j.progressPort(ctx, 'v1');
    await port.intend('nic', 'devbox-nic', '/arm/nic');
    await port.verified('vm', 'guid-1');
    expect(recorder.recordIntent).toHaveBeenCalledWith(ctx, 'v1', { key: 'nic', name: 'devbox-nic', id: '/arm/nic', at: expect.any(String) });
    expect(recorder.recordVerified).toHaveBeenCalledWith(ctx, 'v1', { key: 'vm', instanceId: 'guid-1', at: expect.any(String) });
  });

  it('`deleted` records a DELETE operation under the url the evidence reader will accept — and nothing else', async () => {
    const { j, recorder } = make();
    await j.progressPort(ctx, 'v1').deleted('nsg', 'devbox-nsg');
    expect(recorder.recordOperation).toHaveBeenCalledWith(ctx, 'v1', { key: 'nsg', purpose: 'delete', url: 'awaited:delete:nsg:devbox-nsg', acceptedAt: expect.any(String) });
    expect(recorder.recordIntent).not.toHaveBeenCalled();
  });

  it('a journal write that fails is NOT swallowed: the provisioner must see it (so it can stop before the write)', async () => {
    const { j, recorder } = make();
    recorder.recordIntent.mockRejectedValue(new Error('mongo down'));
    await expect(j.progressPort(ctx, 'v1').intend('vm', 'devbox', null)).rejects.toThrow('mongo down');
  });
});
