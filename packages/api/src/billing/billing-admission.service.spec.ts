import { BillingAdmissionService, type ManagedUsage } from './billing-admission.service';
import type { BillingAdmissionRoot } from './billing-admission.repo';

/** In-memory transaction fake copies and commits only on success; the replica-set e2e proves real arbitration. */
function harness(history: BillingAdmissionRoot['history'] = 'verified-unused') {
  let state: BillingAdmissionRoot = { _id: 'root', v: 1, version: 0, everManaged: false, history, pending: [], cancel: null, updatedAt: new Date() };
  let tail = Promise.resolve();
  const facts: Record<string, { vms?: string[]; audit?: Array<{ action: string; vmAzureId?: string }> }> = {};
  const repo = {
    ensure: jest.fn(),
    locked: (_id: string, fn: (r: BillingAdmissionRoot, s: unknown) => Promise<unknown>) => {
      const run = tail.then(async () => {
        const working = structuredClone(state);
        const result = await fn(working, {});
        state = working;
        return result;
      });
      tail = run.then(() => undefined, () => undefined);
      return run;
    },
    save: jest.fn(),
  };
  const orgs = { subtreeIdsIncludingSuspended: jest.fn().mockResolvedValue(['root', 'suspended-child']) };
  const stores = { for: (org: string) => ({ collection: (name: string) => ({
    countDocuments: async (filter: { azureId?: { $not: RegExp } | RegExp; action?: { $in?: string[]; $nin?: string[] } }) => {
      if (name === 'vms') return (facts[org]?.vms ?? []).filter((id) => filter.azureId instanceof RegExp
        ? filter.azureId.test(id) : !filter.azureId?.$not.test(id)).length;
      return (facts[org]?.audit ?? []).filter((a) => a.vmAzureId && (filter.action?.$in
        ? filter.action.$in.includes(a.action) : !filter.action?.$nin?.includes(a.action))).length;
    },
  }) }) };
  const service = new BillingAdmissionService(repo as never, { billingRootId: async () => 'root' } as never, orgs as never, stores as never);
  return { service, facts, orgs, state: () => state };
}

describe('billing admission — one durable boundary for managed use and unused cancellation', () => {
  it.each(['create', 'clone', 'adopt'] as const)('%s admitted first prevents cancellation before any cloud work completes', async (kind) => {
    const h = harness();
    await h.service.admit('root', kind, 'resource');
    await expect(h.service.claimUnusedCancellation('root', 'sub', 'cancel')).rejects.toMatchObject({ response: { reason: 'usage-pending' } });
  });
  it.each(['create', 'clone', 'adopt', 'discovery'] as const)('cancel admitted first refuses %s, including new discovery', async (kind) => {
    const h = harness();
    await h.service.claimUnusedCancellation('root', 'sub', 'cancel');
    await expect(kind === 'discovery' ? h.service.discovered('root', '/vm') : h.service.admit('root', kind, 'resource'))
      .rejects.toMatchObject({ response: { reason: 'cancellation-in-flight' } });
    expect(h.state().everManaged).toBe(false);
  });
  it('observing an external VM is unused; a managed VM in a suspended child is used', async () => {
    const h = harness();
    h.facts.root = { audit: [{ action: 'observe.start', vmAzureId: '/external' }, { action: 'observe.reactivate', vmAzureId: '/external' }] };
    expect(await h.service.managedUsage('root')).toBe('unused');
    h.facts['suspended-child'] = { audit: [{ action: 'adopt', vmAzureId: '/managed' }] };
    expect(await h.service.managedUsage('root')).toBe('used');
    delete h.facts['suspended-child'];
    expect(await h.service.managedUsage('root')).toBe('used'); // removal/retention cannot erase the fact
    expect(h.orgs.subtreeIdsIncludingSuspended).toHaveBeenCalled();
  });
  it.each([
    ['unknown', {}, 'unknown'],
    ['verified-unused', { root: { audit: [{ action: 'new-unknown-action', vmAzureId: '/vm' }] } }, 'unknown'],
    ['verified-unused', { root: { vms: ['pending:x'] } }, 'pending'],
  ] as const)('historical absence/unknown actions/pending writes hold rather than authorize money', async (history, facts, expected) => {
    const h = harness(history); Object.assign(h.facts, facts);
    expect(await h.service.managedUsage('root')).toBe(expected as ManagedUsage);
    await expect(h.service.claimUnusedCancellation('root', 'sub', 'cancel')).rejects.toMatchObject({ response: { reason: `usage-${expected}` } });
  });
  it('ownership bookkeeping rows (refusals, unconfirmed/settled writes, abandon, override) are neither use nor unknown; a re-adopt is use (money decision 2026-10-27)', async () => {
    const h = harness('verified-unused');
    h.facts.root = { audit: [
      { action: 'adopt-refused', vmAzureId: '/vm' }, { action: 'release-refused', vmAzureId: '/vm' }, { action: 're-adopt-refused', vmAzureId: '/vm' },
      { action: 'ownership-write-unconfirmed', vmAzureId: '/vm' }, { action: 'ownership-write-settled', vmAzureId: '/vm' },
      { action: 'ownership-abandon', vmAzureId: '/vm' }, { action: 'ownership-override', vmAzureId: '/vm' },
    ] };
    expect(await h.service.managedUsage('root')).toBe('unused');
    h.facts.root = { audit: [{ action: 're-adopt', vmAzureId: '/vm' }] };
    expect(await h.service.managedUsage('root')).toBe('used');
  });
  it("finish('definitely-not-created') over a missing admission is a silent, non-granting replay; 'managed' over a missing one with no prior use is still a conflict", async () => {
    const h = harness();
    await expect(h.service.finish({ rootOrgId: 'root', admissionId: 'root:create:ghost' }, 'definitely-not-created')).resolves.toBeUndefined();
    expect(h.state().everManaged).toBe(false);
    expect(await h.service.managedUsage('root')).not.toBe('used'); // nothing was granted by the silent replay
    await expect(h.service.finish({ rootOrgId: 'root', admissionId: 'root:create:ghost' }, 'managed')).rejects.toMatchObject({ response: { reason: 'admission-not-found' } });
  });
  it('a definitely failed admission is not permanent use; a successful admission is permanent', async () => {
    const h = harness();
    const failed = await h.service.admit('root', 'create', 'one');
    await h.service.finish(failed, 'definitely-not-created');
    expect(await h.service.managedUsage('root')).toBe('unused');
    const ok = await h.service.admit('root', 'create', 'two');
    await h.service.finish(ok, 'managed');
    expect(await h.service.managedUsage('root')).toBe('used');
  });
  it('timeout and process-owner expiry never reopen admissions; a retry resumes the same cancellation', async () => {
    const h = harness();
    await h.service.claimUnusedCancellation('root', 'sub', 'first');
    await h.service.cancellationOutcome('root', 'sub', 'indeterminate', 'first');
    h.state().cancel!.at = new Date(0);
    await expect(h.service.admit('root', 'create', 'vm')).rejects.toThrow();
    await h.service.claimUnusedCancellation('root', 'sub', 'second');
    await h.service.cancellationOutcome('root', 'sub', 'definitely-active', 'first');
    expect(h.state().cancel?.operationId).toBe('second'); // stale callback cannot free the current fence
    await h.service.cancellationOutcome('root', 'sub', 'canceled');
    await expect(h.service.admit('root', 'create', 'free-vm')).resolves.toBeDefined();
  });
  it('a crashed owner can be resumed but another subscription cannot steal its fence', async () => {
    const h = harness(); await h.service.claimUnusedCancellation('root', 'sub', 'one');
    h.state().cancel!.at = new Date(0);
    await expect(h.service.claimUnusedCancellation('root', 'other-sub', 'two')).rejects.toThrow();
    await h.service.claimUnusedCancellation('root', 'sub', 'two');
    expect(h.state().cancel).toMatchObject({ subscriptionId: 'sub', operationId: 'two', state: 'claimed' });
  });
  it('discovery commits managed use before the first power action and resolves a timed-out create by identity', async () => {
    const h = harness(); await h.service.admit('root', 'create', 'create-id');
    await h.service.discovered('root', '/actual-vm', 'create-id');
    expect(h.state()).toMatchObject({ everManaged: true, pending: [] });
    await expect(h.service.claimUnusedCancellation('root', 'sub', 'cancel')).rejects.toMatchObject({ response: { reason: 'usage-used' } });
  });
});
