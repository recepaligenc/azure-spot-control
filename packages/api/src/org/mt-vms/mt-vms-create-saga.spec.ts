import { BadRequestException, ConflictException, HttpException, RequestTimeoutException } from '@nestjs/common';
import { azureOperationError } from '../../azure/azure-error';
import { MtVmsService } from './mt-vms.service';
import { CreateTimeoutError } from './mt-vm-provisioner';
import type { OrgContext } from '../org.service';

/**
 * The create saga around the provisioning seam (design/CREATE-BOX-LIVE-DESIGN.md §3.2.8 + codex R2-B1/B2):
 * reserve → provision → confirm, with the timeout branch MARKING the row (cap kept, honest) instead of deleting,
 * and the duplicate-name gate refusing before any reservation.
 */
const ctx: OrgContext = { userId: 'u1', orgId: 'oeng', role: 'org-admin', subtreeIds: ['oeng'] };
const account = { _id: 'a1', orgId: 'oeng', subscriptionId: 'sub1', azureTenantId: 't1', source: 'sp-secret', spOrgNonce: 'n0123456789abcdef01234567', scopeRg: 'granted-rg' };
const spec = { accountId: 'a1', name: 'devbox', region: 'eastus', size: 'Standard_D2as_v5', maxPrice: -1 };

function make(over: { provision?: jest.Mock; existingByName?: unknown; account?: unknown } = {}) {
  const stored: Record<string, unknown> = {};
  const repo = {
    findByName: jest.fn(async () => over.existingByName ?? null),
    get: jest.fn(async (_c: unknown, id: string) => ({
      _id: id, azureId: 'az', name: 'devbox', region: 'eastus', size: 'Standard_D2as_v5', priority: 'spot',
      powerState: 'starting', desiredState: 'running', project: null, maxPrice: -1,
    })),
    remove: jest.fn(async () => true),
    markProvisioned: jest.fn(async () => undefined),
    markCreateTimedOut: jest.fn(async () => undefined),
  };
  const accounts = { get: jest.fn(async () => over.account ?? account), stampCapability: jest.fn(async () => undefined) };
  const entitlement = { finishServerAdmission: jest.fn(), reserveServerSlot: jest.fn(async (_o: string, doc: Record<string, unknown>) => { stored.pending = doc; }) };
  const auditRepo = { append: jest.fn(async () => ({})) };
  const provisioner = { provision: over.provision ?? jest.fn(async () => '/subscriptions/s/resourceGroups/granted-rg/providers/Microsoft.Compute/virtualMachines/devbox') };
  const svc = new MtVmsService(repo as never, accounts as never, entitlement as never, auditRepo as never, provisioner as never);
  return { svc, repo, entitlement, provisioner, stored, accounts, auditRepo };
}

/**
 * FINDING 7 (cross-model review, 2026-09-25). Creating a box left NO audit row naming it, while start, stop,
 * delete, observe and release all do — so the per-VM timeline began mid-story, and the refund rule (D17) lost its
 * evidence entirely: it answers from the live `vms` rows plus any audit row naming a box, and removing the ACCOUNT
 * deletes the rows. Create a box, remove the account, claim a refund — reproduced by the reviewer.
 */
describe('MtVmsService.createServer — the created box leaves an audit row naming it', () => {
  it('appends vm.create carrying the box\'s azureId', async () => {
    const { svc, auditRepo } = make();
    await svc.createServer(ctx, spec as never);
    expect(auditRepo.append).toHaveBeenCalledWith(ctx, expect.objectContaining({ action: 'vm.create', vmAzureId: 'az' }));
  });

  it('a failed audit write does NOT fail the create — the box already exists in Azure by then', async () => {
    const { svc, auditRepo } = make();
    auditRepo.append.mockRejectedValue(new Error('mongo down'));
    // Deliberate trade, not an oversight: refusing the operator's create over a bookkeeping write would be worse
    // than the gap it closes, and the live vms row still answers `everUsed` for as long as it exists.
    await expect(svc.createServer(ctx, spec as never)).resolves.toMatchObject({ name: 'devbox' });
  });
});

describe('MtVmsService.createServer — saga branches', () => {
  it('stamps the pending row with the ACCOUNT\'s granted scopeRg (codex R1-M5), then confirms', async () => {
    const { svc, repo, stored, accounts } = make();
    await svc.createServer(ctx, spec as never);
    expect((stored.pending as Record<string, unknown>).resourceGroup).toBe('granted-rg');
    expect(repo.markProvisioned).toHaveBeenCalled();
    expect(repo.remove).not.toHaveBeenCalled();
    // HONESTY (§6): a MOCK (dry-run) create mutates NOTHING in Azure, so it must NOT stamp provenAt — else `create`
    // would falsely show GRANTED off a dry run (the read≠write dishonesty the model forbids). Default here = mock
    // (IDLEZERO_ALLOW_LIVE_CREATE unset), so no stamp.
    expect(accounts.stampCapability).not.toHaveBeenCalled();
  });

  it('a LIVE create (gate on + provisionMode live) STAMPS provenAt[create] — a REAL write is proven', async () => {
    const prev = process.env.IDLEZERO_ALLOW_LIVE_CREATE;
    const prevConsent = process.env.ALLOW_LIVE_VM_CREATE;
    process.env.IDLEZERO_ALLOW_LIVE_CREATE = '1';
    process.env.ALLOW_LIVE_VM_CREATE = 'true'; // BOX-GATE-01: "live create on" means BOTH switches
    try {
      const { svc, accounts } = make();
      await svc.createServer(ctx, { ...spec, provisionMode: 'live' } as never);
      expect(accounts.stampCapability).toHaveBeenCalledWith(ctx, 'a1', 'provenAt', 'create', expect.any(Date), expect.objectContaining({ actions: ['Microsoft.Compute/virtualMachines/write'] }));
    } finally {
      if (prev === undefined) delete process.env.IDLEZERO_ALLOW_LIVE_CREATE;
      else process.env.IDLEZERO_ALLOW_LIVE_CREATE = prev;
      if (prevConsent === undefined) delete process.env.ALLOW_LIVE_VM_CREATE;
      else process.env.ALLOW_LIVE_VM_CREATE = prevConsent;
    }
  });

  /**
   * BOX-GATE-01 at the service: with the deployment gate on but no per-run money consent, a 'live' request is
   * refused BEFORE a cap slot is reserved or the provisioner runs, the wizard is told live is unavailable, and
   * nothing is stamped as proven.
   */
  it("deployment gate ON without money consent: 'live' → 400 before any reservation/provision; the wizard sees live as off", async () => {
    const prev = process.env.IDLEZERO_ALLOW_LIVE_CREATE;
    process.env.IDLEZERO_ALLOW_LIVE_CREATE = '1';
    delete process.env.ALLOW_LIVE_VM_CREATE;
    try {
      const { svc, entitlement, provisioner, accounts } = make();
      expect(svc.provisionConfig()).toEqual({ liveCreateEnabled: false, spendEnabled: false }); // no money switch → neither
      await expect(svc.createServer(ctx, { ...spec, provisionMode: 'live' } as never)).rejects.toThrow(BadRequestException);
      await expect(svc.createServer(ctx, { ...spec, provisionMode: 'live' } as never)).rejects.toThrow(/ALLOW_LIVE_VM_CREATE is not true/);
      expect(entitlement.reserveServerSlot).not.toHaveBeenCalled();
      expect(provisioner.provision).not.toHaveBeenCalled();
      expect(accounts.stampCapability).not.toHaveBeenCalled();
    } finally {
      if (prev === undefined) delete process.env.IDLEZERO_ALLOW_LIVE_CREATE;
      else process.env.IDLEZERO_ALLOW_LIVE_CREATE = prev;
    }
  });

  it('CAPABILITY §6: create DISABLED by admin → 403 capability-disabled BEFORE any reservation/provision (no side effect)', async () => {
    const { svc, entitlement, provisioner } = make({ account: { ...account, capabilityIntent: { create: false } } });
    await expect(svc.createServer(ctx, spec as never)).rejects.toThrow(/capability-disabled/);
    expect(entitlement.reserveServerSlot).not.toHaveBeenCalled();
    expect(provisioner.provision).not.toHaveBeenCalled();
  });

  it('refuses a duplicate box name in the org BEFORE reserving cap (409, codex R2-B2)', async () => {
    const { svc, entitlement } = make({ existingByName: { _id: 'vOld', name: 'devbox' } });
    await expect(svc.createServer(ctx, spec as never)).rejects.toThrow(ConflictException);
    expect(entitlement.reserveServerSlot).not.toHaveBeenCalled();
  });

  it('TZ-3: an INVALID active-hours schedule (overnight window) is rejected 400 BEFORE reserving cap / provisioning', async () => {
    const { svc, entitlement, provisioner } = make();
    const schedule = { enabled: true, openUk: '20:00', closeUk: '08:00', days: [1, 2, 3, 4, 5] }; // close < open
    await expect(svc.createServer(ctx, { ...spec, schedule } as never)).rejects.toThrow(/openUk must be strictly before closeUk/);
    expect(entitlement.reserveServerSlot).not.toHaveBeenCalled(); // no cap slot consumed on a bad schedule
    expect(provisioner.provision).not.toHaveBeenCalled();
  });

  it('TZ-3: a bad schedule TZ is rejected 400 (worker could never resolve the window), no side effect', async () => {
    const { svc, entitlement } = make();
    const schedule = { enabled: true, openUk: '09:00', closeUk: '17:00', days: [1], tz: 'Mars/Phobos' };
    await expect(svc.createServer(ctx, { ...spec, schedule } as never)).rejects.toThrow(/not a valid IANA zone/);
    expect(entitlement.reserveServerSlot).not.toHaveBeenCalled();
  });

  it('TZ-3: a VALID schedule flows through to the provisioner (create persists it)', async () => {
    const { svc, provisioner } = make();
    const schedule = { enabled: true, openUk: '09:00', closeUk: '17:00', days: [1, 2, 3, 4, 5], tz: 'America/New_York' };
    await svc.createServer(ctx, { ...spec, schedule } as never);
    expect(provisioner.provision).toHaveBeenCalledWith(
      expect.anything(), expect.anything(),
      expect.objectContaining({ schedule: expect.objectContaining({ enabled: true, tz: 'America/New_York' }) }),
      expect.any(String),
      expect.any(Function), // LIFE-1 P1: the creation-identity callback onto this reservation row
    );
  });

  it('TIMEOUT marks the row create-timeout and KEEPS it (cap honest; the reaper resolves it) — 408, no delete', async () => {
    const { svc, repo } = make({ provision: jest.fn(async () => { throw new CreateTimeoutError(); }) });
    await expect(svc.createServer(ctx, spec as never)).rejects.toThrow(RequestTimeoutException);
    expect(repo.markCreateTimedOut).toHaveBeenCalled();
    expect(repo.remove).not.toHaveBeenCalled(); // the LRO may still land — never delete blind (codex R2-B1)
  });

  /**
   * F3 (test-box readiness, 2026-10-07): an Azure step failure used to reach the operator as "Internal server error"
   * — the step's error was a plain Error, and the global filter never returns a 5xx's text. Captured shape: Azure's
   * 409 MissingSubscriptionRegistration for Microsoft.Network, sanitized.
   */
  it('an Azure STEP failure → 502 naming the step and the cause, reservation compensated, admission accounting unchanged', async () => {
    const raw = { statusCode: 409, code: 'MissingSubscriptionRegistration', message: "The subscription is not registered to use namespace 'Microsoft.Network'. See https://aka.ms/rps-not-found for how to register subscriptions." };
    const { svc, repo, entitlement } = make({ provision: jest.fn(async () => { throw azureOperationError('ensure vnet/subnet', raw); }) });
    const err = await svc.createServer(ctx, spec as never).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(HttpException);
    const http = err as HttpException;
    expect(http.getStatus()).toBe(502);
    const body = http.getResponse() as Record<string, string>;
    expect(body.code).toBe('azure-provider_not_registered');
    expect(body.step).toBe('ensure vnet/subnet');
    expect(body.message).toMatch(/^Creating the box failed: ensure vnet\/subnet failed: .*Microsoft\.Network.*subscription owner/);
    expect(body.message).not.toContain('aka.ms'); // only the safe text, never the raw Azure body
    expect(repo.remove).toHaveBeenCalled();
    // not a 400: a VM write may have begun at a later step, so the admission stays open for recovery to prove absence
    expect(entitlement.finishServerAdmission).not.toHaveBeenCalledWith('oeng', expect.anything(), 'definitely-not-created');
  });

  it('a missing role on a network step reads as a permission problem, not "retry shortly"', async () => {
    const raw = { statusCode: 403, code: 'AuthorizationFailed', message: "The client 'app' does not have authorization to perform action 'Microsoft.Network/networkInterfaces/write' over scope '/subscriptions/s/resourceGroups/rg'." };
    const { svc } = make({ provision: jest.fn(async () => { throw azureOperationError('create NIC', raw); }) });
    const body = await svc.createServer(ctx, spec as never).then(() => null, (e: HttpException) => e.getResponse() as Record<string, string>);
    expect(body?.code).toBe('azure-forbidden');
    expect(body?.message).toMatch(/lacks permission/);
    expect(body?.message).not.toMatch(/retry/i);
  });

  it('any OTHER provisioning failure compensates the reservation (row removed) and rethrows', async () => {
    const { svc, repo } = make({ provision: jest.fn(async () => { throw new Error('create VM failed: capacity'); }) });
    await expect(svc.createServer(ctx, spec as never)).rejects.toThrow(/capacity/);
    expect(repo.remove).toHaveBeenCalled();
    expect(repo.markCreateTimedOut).not.toHaveBeenCalled();
  });
});

describe('LIFE-1 P1 — the create flow reports its identity onto THIS reservation row', () => {
  it('provisionSpotVm hands the provisioner a callback that writes the identity onto the reservation id', async () => {
    const recordCreationIdentity = jest.fn(async () => undefined);
    const provision = jest.fn(async (_c: unknown, _a: unknown, _s: unknown, _id: string, onIdentity?: (i: unknown) => Promise<void>) => {
      await onIdentity?.({ createdVmId: 'vm-1', createdOsDiskId: 'os-1' });
      return '/subscriptions/s/resourceGroups/granted-rg/providers/Microsoft.Compute/virtualMachines/devbox';
    });
    const svc = new MtVmsService({ recordCreationIdentity } as never, {} as never, {} as never, {} as never, { provision } as never);
    await (svc as unknown as { provisionSpotVm: (...a: unknown[]) => Promise<string> }).provisionSpotVm({ orgId: 'o1' }, {}, {}, 'v-res-7');
    expect(recordCreationIdentity).toHaveBeenCalledWith({ orgId: 'o1' }, 'v-res-7', { createdVmId: 'vm-1', createdOsDiskId: 'os-1' });
  });
});

describe('LIFE-1 D5 — creating a box with a kept disk is checked before any spend', () => {
  const kept = '/subscriptions/sub1/resourceGroups/granted-rg/providers/Microsoft.Compute/disks/kept';
  const live = <T>(fn: () => Promise<T>) => async () => {
    const prev = [process.env.IDLEZERO_ALLOW_LIVE_CREATE, process.env.ALLOW_LIVE_VM_CREATE];
    process.env.IDLEZERO_ALLOW_LIVE_CREATE = '1'; process.env.ALLOW_LIVE_VM_CREATE = 'true';
    try { await fn(); } finally {
      if (prev[0] === undefined) delete process.env.IDLEZERO_ALLOW_LIVE_CREATE; else process.env.IDLEZERO_ALLOW_LIVE_CREATE = prev[0];
      if (prev[1] === undefined) delete process.env.ALLOW_LIVE_VM_CREATE; else process.env.ALLOW_LIVE_VM_CREATE = prev[1];
    }
  };
  const withKept = (keptDisks: unknown) => {
    const m = make();
    const svc = new MtVmsService(m.repo as never, m.accounts as never, m.entitlement as never, m.auditRepo as never, m.provisioner as never,
      undefined, undefined, undefined, undefined, undefined, undefined, keptDisks as never);
    return { ...m, svc };
  };

  it('both a new data disk and a kept disk → 400, nothing reserved', live(async () => {
    const h = withKept({ assertUsableForNewBox: jest.fn() });
    await expect(h.svc.createServer(ctx, { ...spec, provisionMode: 'live', dataDiskGb: 32, existingDataDiskId: kept, sshPublicKey: 'x' } as never)).rejects.toThrow(/not both/);
    expect(h.entitlement.reserveServerSlot).not.toHaveBeenCalled();
  }));

  it('a mock box cannot take a kept disk → 400', async () => {
    const h = withKept({ assertUsableForNewBox: jest.fn() });
    await expect(h.svc.createServer(ctx, { ...spec, provisionMode: 'mock', existingDataDiskId: kept } as never)).rejects.toThrow(/real box/);
    expect(h.entitlement.reserveServerSlot).not.toHaveBeenCalled();
  });

  it('an unusable kept disk is refused BEFORE the cap slot is reserved or the provisioner runs', live(async () => {
    const assertUsableForNewBox = jest.fn(async () => { throw new BadRequestException('that disk cannot be attached to the new box: zone'); });
    const h = withKept({ assertUsableForNewBox });
    await expect(h.svc.createServer(ctx, { ...spec, provisionMode: 'live', existingDataDiskId: kept, sshPublicKey: 'x' } as never)).rejects.toThrow(/cannot be attached/);
    expect(assertUsableForNewBox).toHaveBeenCalledWith(ctx, expect.objectContaining({ _id: 'a1' }), kept, 'eastus');
    expect(h.entitlement.reserveServerSlot).not.toHaveBeenCalled();
    expect(h.provisioner.provision).not.toHaveBeenCalled();
  }));

  it('without the kept-disk service wired, a create naming a kept disk is refused — never guessed', live(async () => {
    const h = withKept(undefined);
    await expect(h.svc.createServer(ctx, { ...spec, provisionMode: 'live', existingDataDiskId: kept, sshPublicKey: 'x' } as never)).rejects.toThrow(/not available/);
  }));
});

describe('P-3 — the zone the worker will read the window in travels to the provisioner (server-set)', () => {
  it('org default Istanbul over deployment London, no box tz: the provisioner receives scheduleTz Europe/Istanbul', async () => {
    const prev = process.env.SCHEDULE_TZ;
    process.env.SCHEDULE_TZ = 'Europe/London';
    try {
      const m = make();
      const settingsRepo = { load: jest.fn(async () => ({ scheduleTzDefault: 'Europe/Istanbul' })) };
      const svc = new MtVmsService(m.repo as never, m.accounts as never, m.entitlement as never, m.auditRepo as never, m.provisioner as never, settingsRepo as never);
      const schedule = { enabled: true, openUk: '08:00', closeUk: '18:00', days: [1, 2, 3, 4, 5] };
      await svc.createServer(ctx, { ...spec, schedule } as never);
      const passed = (m.provisioner.provision.mock.calls[0] as unknown[])[2] as Record<string, unknown>;
      expect(passed.scheduleTz).toBe('Europe/Istanbul');
      // the org default is not copied into the box's own schedule
      expect((passed.schedule as Record<string, unknown>).tz).toBeUndefined();
    } finally {
      if (prev === undefined) delete process.env.SCHEDULE_TZ; else process.env.SCHEDULE_TZ = prev;
    }
  });

  it("the box's own tz wins over the org default; with no settings the deployment zone is passed", async () => {
    const prev = process.env.SCHEDULE_TZ;
    process.env.SCHEDULE_TZ = 'Europe/London';
    try {
      const own = make();
      const svcOwn = new MtVmsService(own.repo as never, own.accounts as never, own.entitlement as never, own.auditRepo as never, own.provisioner as never,
        { load: jest.fn(async () => ({ scheduleTzDefault: 'Europe/Istanbul' })) } as never);
      await svcOwn.createServer(ctx, { ...spec, schedule: { enabled: true, openUk: '08:00', closeUk: '18:00', days: [1], tz: 'America/New_York' } } as never);
      expect(((own.provisioner.provision.mock.calls[0] as unknown[])[2] as Record<string, unknown>).scheduleTz).toBe('America/New_York');
      const bare = make();
      await bare.svc.createServer(ctx, { ...spec, schedule: { enabled: true, openUk: '08:00', closeUk: '18:00', days: [1] } } as never);
      expect(((bare.provisioner.provision.mock.calls[0] as unknown[])[2] as Record<string, unknown>).scheduleTz).toBe('Europe/London');
    } finally {
      if (prev === undefined) delete process.env.SCHEDULE_TZ; else process.env.SCHEDULE_TZ = prev;
    }
  });

  // P-18: createServer resolved the zone twice (once to validate, once for the handoff). It now resolves ONCE and reuses
  // it, so the zone the schedule was validated in IS the zone the provisioner is given. NOTE: validateScheduleInput only
  // checks the zone is a real IANA zone and the window is same-day (it does not depend on the zone's DST), so no window
  // is valid in one zone and invalid in the other — the observable is the single resolution and the handoff, asserted here.
  it('P-18: the zone is resolved ONCE — org default Istanbul over deployment London is read a single time and handed over', async () => {
    const prev = process.env.SCHEDULE_TZ;
    process.env.SCHEDULE_TZ = 'Europe/London';
    try {
      const m = make();
      const load = jest.fn(async () => ({ scheduleTzDefault: 'Europe/Istanbul' }));
      const svc = new MtVmsService(m.repo as never, m.accounts as never, m.entitlement as never, m.auditRepo as never, m.provisioner as never, { load } as never);
      await svc.createServer(ctx, { ...spec, schedule: { enabled: true, openUk: '08:00', closeUk: '18:00', days: [1, 2, 3, 4, 5] } } as never);
      expect(load).toHaveBeenCalledTimes(1);
      expect(((m.provisioner.provision.mock.calls[0] as unknown[])[2] as Record<string, unknown>).scheduleTz).toBe('Europe/Istanbul');
    } finally {
      if (prev === undefined) delete process.env.SCHEDULE_TZ; else process.env.SCHEDULE_TZ = prev;
    }
  });

  it('P-18: an EXPLICIT bad tz is still a 400 (strict input rule), nothing provisioned', async () => {
    const m = make();
    await expect(m.svc.createServer(ctx, { ...spec, schedule: { enabled: true, openUk: '08:00', closeUk: '18:00', days: [1], tz: 'Mars/Phobos' } } as never)).rejects.toThrow(/not a valid IANA zone/);
    expect(m.provisioner.provision).not.toHaveBeenCalled();
  });

  it('a box created without a schedule is handed no scheduleTz', async () => {
    const m = make();
    await m.svc.createServer(ctx, spec as never);
    expect(((m.provisioner.provision.mock.calls[0] as unknown[])[2] as Record<string, unknown>).scheduleTz).toBeUndefined();
  });
});

describe('W5-F1 — the instance the pre-spend check approved travels to the provisioner (server-set)', () => {
  it('the spec the provisioner gets carries existingDataDiskInstanceId from the check', async () => {
    const prev = [process.env.IDLEZERO_ALLOW_LIVE_CREATE, process.env.ALLOW_LIVE_VM_CREATE];
    process.env.IDLEZERO_ALLOW_LIVE_CREATE = '1'; process.env.ALLOW_LIVE_VM_CREATE = 'true';
    try {
      const m = make();
      const keptDisks = { assertUsableForNewBox: jest.fn(async () => ({ instanceId: 'uid-approved' })) };
      const svc = new MtVmsService(m.repo as never, m.accounts as never, m.entitlement as never, m.auditRepo as never, m.provisioner as never,
        undefined, undefined, undefined, undefined, undefined, undefined, keptDisks as never);
      const kept = '/subscriptions/sub1/resourceGroups/granted-rg/providers/Microsoft.Compute/disks/kept';
      await svc.createServer(ctx, { ...spec, provisionMode: 'live', existingDataDiskId: kept, sshPublicKey: 'x', publicIp: false } as never).catch(() => undefined);
      const passed = (m.provisioner.provision.mock.calls[0] as unknown[] | undefined)?.[2] as Record<string, unknown> | undefined;
      expect(passed).toMatchObject({ existingDataDiskId: kept, existingDataDiskInstanceId: 'uid-approved' });
    } finally {
      if (prev[0] === undefined) delete process.env.IDLEZERO_ALLOW_LIVE_CREATE; else process.env.IDLEZERO_ALLOW_LIVE_CREATE = prev[0];
      if (prev[1] === undefined) delete process.env.ALLOW_LIVE_VM_CREATE; else process.env.ALLOW_LIVE_VM_CREATE = prev[1];
    }
  });
});
