import { BadRequestException } from '@nestjs/common';
import { CreateTimeoutError, MtVmProvisioner, CREATE_BOX_IMAGE } from './mt-vm-provisioner';
import { TAG, MANAGED_BY_VALUE } from '../../azure/vm-tags';
import type { OrgContext } from '../org.service';
import { effectiveDesired } from '../../reconcile-shared/desired-state';
import { nowAt } from '../../reconcile-shared/now';

const ctx: OrgContext = { userId: 'u1', orgId: 'oeng', role: 'org-admin', subtreeIds: ['oeng'] };
const account = {
  _id: 'a1', orgId: 'oeng', subscriptionId: 'sub1', azureTenantId: 't1', source: 'sp-secret',
  spClientId: 'c1', spOrgNonce: 'n0123456789abcdef01234567', scopeRg: 'granted-rg',
} as never;
const spec = {
  accountId: 'a1', name: 'devbox', region: 'eastus', size: 'Standard_D2as_v5', maxPrice: -1,
  sshPublicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIB3BJ2mZ4pYQZ7f8Q2n9X1o5T6u7v8w9x0y1z2A3b4C5 dev@laptop',
  sshSourceCidr: '203.0.113.7/32', osDiskGb: 64, dataDiskGb: 0, publicIp: true,
};

const VM_ARM_ID = '/subscriptions/sub1/resourceGroups/granted-rg/providers/Microsoft.Compute/virtualMachines/devbox';
const OS_DISK_ID = '/subscriptions/sub1/resourceGroups/granted-rg/providers/Microsoft.Compute/disks/devbox-osdisk';

function make() {
  const creds = { toAccountRef: jest.fn(async () => ({ subscriptionId: 'sub1', tenantId: 't1', source: 'sp', scopeRg: 'granted-rg', spClientId: 'c1', spSecret: 's' })) };
  const compute = {
    vmExists: jest.fn(async () => false),
    createSpotVm: jest.fn(async () => ({ id: VM_ARM_ID, vmId: 'vm-guid-1', osDiskId: OS_DISK_ID })),
    deleteVm: jest.fn(async () => undefined),
  };
  const network = {
    ensureVnetSubnet: jest.fn(async () => '/subscriptions/sub1/resourceGroups/granted-rg/providers/Microsoft.Network/virtualNetworks/spot-vnet/subnets/default'),
    createNsgWithSshRule: jest.fn(async () => '/subscriptions/sub1/resourceGroups/granted-rg/providers/Microsoft.Network/networkSecurityGroups/devbox-nsg'),
    createNic: jest.fn(async () => '/subscriptions/sub1/resourceGroups/granted-rg/providers/Microsoft.Network/networkInterfaces/devbox-nic'),
    attachPublicIp: jest.fn(async () => ({ created: true })), // the IP was made by this attempt (BOX-PROV-02 contract)
    deleteNic: jest.fn(async () => undefined),
    deletePublicIp: jest.fn(async () => undefined),
    deleteNsg: jest.fn(async () => undefined),
  };
  const disks = { attachDisk: jest.fn(async () => undefined), deleteDisk: jest.fn(async () => undefined), attachExistingDisk: jest.fn(async () => undefined) };
  // LIFE-1 Part P1: the read-only identity reads right after the VM lands
  const identityReads = {
    readVm: jest.fn(async () => ({ vmId: 'vm-guid-1', osDisk: { id: OS_DISK_ID } })),
    readResource: jest.fn(async () => ({ instanceId: 'os-uid-1', attachedTo: VM_ARM_ID })),
  };
  const p = new MtVmProvisioner(creds as never, compute as never, network as never, disks as never, identityReads as never);
  return { p, creds, compute, network, disks, identityReads };
}

afterEach(() => {
  delete process.env.IDLEZERO_ALLOW_LIVE_CREATE;
  delete process.env.ALLOW_LIVE_VM_CREATE;
});

/** Every Azure-touching call the provisioner can make — a refusal must leave ALL of them untouched. */
const azureCalls = (m: ReturnType<typeof make>) => [
  m.creds.toAccountRef, m.compute.vmExists, m.compute.createSpotVm, m.network.ensureVnetSubnet,
  m.network.createNsgWithSshRule, m.network.createNic, m.network.attachPublicIp, m.disks.attachDisk,
].reduce((n, fn) => n + fn.mock.calls.length, 0);

/**
 * BOX-GATE-01 (test-box readiness, 2026-10-07): the per-run money consent (ALLOW_LIVE_VM_CREATE) is part of "may a
 * live create run", checked BEFORE any Azure write. It used to be checked only inside createSpotVm — after the vnet,
 * NSG, NIC and a static public IP (billed from creation) had been built — so with consent off a create made billable
 * resources, refused, and deleted them again.
 */
describe('MtVmProvisioner — both switches gate a live create, before any Azure write', () => {
  it("deployment gate ON, money consent OFF, 'live' → 400 naming ALLOW_LIVE_VM_CREATE, ZERO Azure calls", async () => {
    process.env.IDLEZERO_ALLOW_LIVE_CREATE = '1';
    const m = make();
    await expect(m.p.provision(ctx, account, { ...spec, provisionMode: 'live' } as never, 'v1')).rejects.toThrow(/ALLOW_LIVE_VM_CREATE is not true/);
    expect(azureCalls(m)).toBe(0);
  });
  it('deployment gate ON, money consent OFF, mode omitted → the MOCK path, ZERO Azure calls (never a half-built live box)', async () => {
    process.env.IDLEZERO_ALLOW_LIVE_CREATE = '1';
    const m = make();
    expect(await m.p.provision(ctx, account, spec as never, 'v2')).toMatch(/^\/subscriptions\/mock\//);
    expect(azureCalls(m)).toBe(0);
  });
  it("money consent ON but the deployment gate OFF, 'live' → 400 naming IDLEZERO_ALLOW_LIVE_CREATE, ZERO Azure calls", async () => {
    process.env.ALLOW_LIVE_VM_CREATE = 'true';
    const m = make();
    await expect(m.p.provision(ctx, account, { ...spec, provisionMode: 'live' } as never, 'v3')).rejects.toThrow(/IDLEZERO_ALLOW_LIVE_CREATE is not 1/);
    expect(azureCalls(m)).toBe(0);
  });
  it("consent counts only as the exact string 'true' — '1' or 'TRUE' is off, like the SDK-side assert", async () => {
    process.env.IDLEZERO_ALLOW_LIVE_CREATE = '1';
    for (const v of ['1', 'TRUE', 'yes', ' true']) {
      process.env.ALLOW_LIVE_VM_CREATE = v;
      expect(MtVmProvisioner.liveEnabled()).toBe(false);
    }
    process.env.ALLOW_LIVE_VM_CREATE = 'true';
    expect(MtVmProvisioner.liveEnabled()).toBe(true);
    expect(MtVmProvisioner.liveGateOffReason()).toBeNull();
  });
  it('names every switch that is off, so the refusal says what to change', () => {
    expect(MtVmProvisioner.liveGateOffReason()).toMatch(/IDLEZERO_ALLOW_LIVE_CREATE is not 1.*ALLOW_LIVE_VM_CREATE is not true/);
  });
});

describe('MtVmProvisioner — the create-box seam (design/CREATE-BOX-LIVE-DESIGN.md §3.2)', () => {
  it('flag OFF (default) → the MOCK path: fake ARM id, ZERO Azure/credential calls (GATE-D honored)', async () => {
    const { p, creds, compute, network } = make();
    const id = await p.provision(ctx, account, spec as never, 'v123');
    expect(id).toBe('/subscriptions/mock/resourceGroups/spot-rg/providers/Microsoft.Compute/virtualMachines/v123');
    expect(creds.toAccountRef).not.toHaveBeenCalled();
    expect(compute.createSpotVm).not.toHaveBeenCalled();
    expect(network.createNic).not.toHaveBeenCalled();
  });

  // Defense-in-depth: the provisioner RE-CHECKS the double-gate even though the service fail-fasts (owner rule).
  it("explicit provisionMode 'live' with the gate OFF → 400 at the provisioner, ZERO Azure/credential calls", async () => {
    const { p, creds, compute } = make();
    await expect(p.provision(ctx, account, { ...spec, provisionMode: 'live' } as never, 'v1')).rejects.toThrow(/live gate is off/i);
    expect(creds.toAccountRef).not.toHaveBeenCalled();
    expect(compute.createSpotVm).not.toHaveBeenCalled();
  });

  it("explicit provisionMode 'mock' with the gate ON → still the MOCK path (per-box opt-out), ZERO Azure calls", async () => {
    process.env.IDLEZERO_ALLOW_LIVE_CREATE = '1';
    try {
      const { p, compute } = make();
      const id = await p.provision(ctx, account, { ...spec, provisionMode: 'mock' } as never, 'v2');
      expect(id).toMatch(/^\/subscriptions\/mock\//);
      expect(compute.createSpotVm).not.toHaveBeenCalled();
    } finally {
      delete process.env.IDLEZERO_ALLOW_LIVE_CREATE;
    }
  });

  describe('flag ON (live path, ARM mocked)', () => {
    beforeEach(() => {
      process.env.IDLEZERO_ALLOW_LIVE_CREATE = '1';
      process.env.ALLOW_LIVE_VM_CREATE = 'true'; // BOX-GATE-01: the per-run consent is part of "live create on"
    });

    it('refuses an account with NO granted scopeRg (400, no ARM call) — least-priv placement, never RG-create', async () => {
      const { p, compute } = make();
      await expect(p.provision(ctx, { ...(account as object), scopeRg: null } as never, spec as never, 'v1')).rejects.toThrow(/no-granted-scope/);
      expect(compute.vmExists).not.toHaveBeenCalled();
    });

    it('requires a VALID sshPublicKey (400 with the precise §4.8 message, no ARM call)', async () => {
      const { p, compute } = make();
      await expect(p.provision(ctx, account, { ...spec, sshPublicKey: undefined } as never, 'v1')).rejects.toThrow(/sshPublicKey is required/);
      await expect(p.provision(ctx, account, { ...spec, sshPublicKey: 'not-a-key' } as never, 'v1')).rejects.toThrow(/not a valid OpenSSH public key/);
      expect(compute.vmExists).not.toHaveBeenCalled();
    });

    it('a PUBLIC box requires sshSourceCidr — never internet-open (design §3.1b)', async () => {
      const { p } = make();
      await expect(p.provision(ctx, account, { ...spec, sshSourceCidr: undefined } as never, 'v1')).rejects.toThrow(/sshSourceCidr is required/);
      await expect(p.provision(ctx, account, { ...spec, sshSourceCidr: '0.0.0.0/0' } as never, 'v1')).rejects.toThrow(/never internet-open/);
    });

    it('happy path: subnet → NSG → NIC(+nsg) → static IP → spot VM (+tags: nonce, spotCreateId, sticky run, project)', async () => {
      const { p, compute, network } = make();
      const azureId = await p.provision(ctx, account, { ...spec, project: 'demo' } as never, 'v123');
      expect(azureId).toMatch(/virtualMachines\/devbox$/);
      expect(network.ensureVnetSubnet).toHaveBeenCalledWith(expect.anything(), 'granted-rg', 'eastus', 'n0123456789abcdef01234567');
      expect(network.createNsgWithSshRule).toHaveBeenCalledWith(expect.anything(), 'granted-rg', 'devbox-nsg', 'eastus', '203.0.113.7/32', expect.anything());
      expect(network.createNic).toHaveBeenCalledWith(expect.anything(), 'granted-rg', 'devbox-nic', 'eastus', expect.stringMatching(/subnets\/default$/), expect.anything(), expect.objectContaining({ orgNonce: 'n0123456789abcdef01234567' }));
      expect(network.attachPublicIp).toHaveBeenCalledWith(expect.anything(), 'granted-rg', 'devbox-nic', 'eastus', 'devbox-ip', 'n0123456789abcdef01234567', expect.objectContaining({ spotCreateId: 'v123' })); // provenance on the billable IP too (R3-M4)
      const vmArgs = (compute.createSpotVm.mock.calls[0] as unknown[])[1] as Record<string, unknown>;
      expect(vmArgs).toMatchObject({ rg: 'granted-rg', name: 'devbox', size: 'Standard_D2as_v5', image: CREATE_BOX_IMAGE, maxPrice: -1, osDiskGb: 64 });
      const tags = vmArgs.tags as Record<string, string>;
      expect(tags[TAG.managedBy]).toBe(MANAGED_BY_VALUE);
      expect(tags[TAG.spotOrg]).toBe('n0123456789abcdef01234567'); // the org claim — the isolation nonce
      expect(tags[TAG.spotCreateId]).toBe('v123'); // provenance → the reaper can match a late-landing VM
      expect(tags[TAG.manualOverride]).toBe('run'); // sticky run — not reaped by the schedule before first use
      expect(tags[TAG.project]).toBe('demo');
    });

    it('TZ-3: an ENABLED active-hours schedule writes the schedule tags (in the box\'s own tz) at birth', async () => {
      const { p, compute } = make();
      const schedule = { enabled: true, openUk: '09:00', closeUk: '17:00', days: [1, 2, 3, 4, 5], tz: 'America/New_York' };
      await p.provision(ctx, account, { ...spec, schedule } as never, 'v9');
      const tags = ((compute.createSpotVm.mock.calls[0] as unknown[])[1] as Record<string, unknown>).tags as Record<string, string>;
      expect(tags[TAG.scheduleEnabled]).toBe('true');
      expect(tags[TAG.openUk]).toBe('09:00');
      expect(tags[TAG.closeUk]).toBe('17:00');
      expect(tags[TAG.days]).toBe('1,2,3,4,5');
      expect(tags[TAG.scheduleTz]).toBe('America/New_York'); // per-box tz — the worker converges in NY local time
      expect(tags[TAG.manualOverride]).toBe('run'); // sticky run still wins first (unchanged)
    });

    it('WATCHER=WIRE (2026-10-27): the live create sends the rendered cloud-init as customData (project + admin user substituted)', async () => {
    const m = make();
    await m.p.provision(ctx, account, { ...spec, project: 'orion' } as never, 'vci');
    const args = (m.compute.createSpotVm.mock.calls[0] as unknown[])[1] as { customData?: string };
    expect(typeof args.customData).toBe('string');
    const yaml = Buffer.from(args.customData as string, 'base64').toString('utf8');
    expect(yaml.startsWith('#cloud-config')).toBe(true);
    expect(yaml).toContain('project: orion');
    expect(yaml).toContain('usermod -aG docker azureuser');
    expect(yaml).toContain('devbox-evict-watch.service');
  });

  it('WATCHER=WIRE: an unusable project label never refuses a live create — the cloud-init carries the safe label (review P-1)', async () => {
    const m = make();
    await m.p.provision(ctx, account, { ...spec, project: 'My Project', name: 'web-eu' } as never, 'vcl');
    const args = (m.compute.createSpotVm.mock.calls[0] as unknown[])[1] as { customData?: string };
    const yaml = Buffer.from(args.customData as string, 'base64').toString('utf8');
    expect(yaml).toContain('project: web-eu');
    expect(yaml).not.toContain('My Project');
  });

  describe('OVERRIDE=NONE (owner decision 2026-10-27): the birth run override is bounded by the schedule', () => {
      const istanbulWindow = { enabled: true, openUk: '08:00', closeUk: '18:00', days: [1, 2, 3, 4, 5], tz: 'Europe/Istanbul' };
      const tagsOf = (compute: { createSpotVm: { mock: { calls: unknown[] } } }) =>
        ((compute.createSpotVm.mock.calls[0] as unknown[])[1] as Record<string, unknown>).tags as Record<string, string>;
      afterEach(() => { jest.useRealTimers(); });

      it('a box created WITH a schedule gets a run override bounded to the next scheduled close in its zone', async () => {
        // Wed 2026-10-28 10:00 Istanbul (UTC+3) = 07:00Z → inside the window → the same day's 18:00 Istanbul = 15:00Z
        jest.useFakeTimers({ now: new Date('2026-10-28T07:00:00Z') });
        const wed = make();
        await wed.p.provision(ctx, account, { ...spec, schedule: istanbulWindow } as never, 'vw');
        const wedTags = tagsOf(wed.compute);
        expect(wedTags[TAG.manualOverride]).toBe('run');
        expect(Date.parse(wedTags[TAG.manualOverrideUntil])).toBe(Date.parse('2026-10-28T15:00:00Z'));
        // Sat 2026-10-31 12:00 Istanbul = 09:00Z → the window is closed all weekend → next Monday 18:00 Istanbul = 15:00Z
        jest.setSystemTime(new Date('2026-10-31T09:00:00Z'));
        const sat = make();
        await sat.p.provision(ctx, account, { ...spec, schedule: istanbulWindow } as never, 'vs');
        expect(Date.parse(tagsOf(sat.compute)[TAG.manualOverrideUntil])).toBe(Date.parse('2026-11-02T15:00:00Z'));
      });

      // FIRSTRUN=MIN-30-MIN (owner, 2026-10-27): 15 minutes before the 18:00 close is under the 30-minute floor.
      it('a box created at 17:45 (15 minutes before the close) runs until the NEXT weekday close, through the provisioner', async () => {
        jest.useFakeTimers({ now: new Date('2026-10-28T14:45:00Z') }); // Wed 17:45 Istanbul
        const m = make();
        await m.p.provision(ctx, account, { ...spec, schedule: istanbulWindow, scheduleTz: 'Europe/Istanbul' } as never, 'vf');
        expect(Date.parse(tagsOf(m.compute)[TAG.manualOverrideUntil])).toBe(Date.parse('2026-10-29T15:00:00Z')); // Thu 18:00 Istanbul
      });

      it("a box created WITHOUT a schedule keeps the sticky run override ('')", async () => {
        const none = make();
        await none.p.provision(ctx, account, spec as never, 'v1');
        const off = make();
        await off.p.provision(ctx, account, { ...spec, schedule: { enabled: false } } as never, 'v2');
        for (const m of [none, off]) {
          const tags = tagsOf(m.compute);
          expect(tags[TAG.manualOverride]).toBe('run');
          expect(tags[TAG.manualOverrideUntil]).toBe('');
        }
      });

      // P-3: the service resolves the worker's zone chain (box tz -> ORG DEFAULT -> SCHEDULE_TZ) and hands it over. With
      // org default Istanbul and deployment London, a box with no tz of its own must be bounded at 18:00 ISTANBUL.
      it('uses the zone the service resolved (org default Istanbul over deployment London), not the deployment zone', async () => {
        const prevTz = process.env.SCHEDULE_TZ;
        process.env.SCHEDULE_TZ = 'Europe/London';
        try {
          // Wed 2026-10-28 16:00 Istanbul = 13:00Z
          jest.useFakeTimers({ now: new Date('2026-10-28T13:00:00Z') });
          const noTz = { enabled: true, openUk: '08:00', closeUk: '18:00', days: [1, 2, 3, 4, 5] };
          const m = make();
          await m.p.provision(ctx, account, { ...spec, schedule: noTz, scheduleTz: 'Europe/Istanbul' } as never, 'vz');
          const tags = tagsOf(m.compute);
          expect(Date.parse(tags[TAG.manualOverrideUntil])).toBe(Date.parse('2026-10-28T15:00:00Z')); // 18:00 Istanbul
          expect(Date.parse(tags[TAG.manualOverrideUntil])).not.toBe(Date.parse('2026-10-28T18:00:00Z')); // not 18:00 London (GMT)
          // the org default is NOT written onto the box: the worker resolves it live, so a later change must still apply
          expect(tags[TAG.scheduleTz]).toBeUndefined();
          // the open edge, stated: a direct caller that did not resolve the zone still falls back to the deployment zone
          const direct = make();
          await direct.p.provision(ctx, account, { ...spec, schedule: noTz } as never, 'vd');
          expect(Date.parse(tagsOf(direct.compute)[TAG.manualOverrideUntil])).toBe(Date.parse('2026-10-28T18:00:00Z'));
        } finally {
          if (prevTz === undefined) delete process.env.SCHEDULE_TZ; else process.env.SCHEDULE_TZ = prevTz;
        }
      });

      it("an unusable passed zone is ignored: the bound falls back to the box's own tz tag", async () => {
        jest.useFakeTimers({ now: new Date('2026-10-28T07:00:00Z') });
        const m = make();
        await m.p.provision(ctx, account, { ...spec, schedule: istanbulWindow, scheduleTz: 'Mars/Phobos' } as never, 'vi');
        // falls back to the box's own tag (Istanbul) -> 18:00 Istanbul = 15:00Z
        expect(Date.parse(tagsOf(m.compute)[TAG.manualOverrideUntil])).toBe(Date.parse('2026-10-28T15:00:00Z'));
      });

      // P-10: the written bound, fed back into the worker's own rule.
      it('ROUND TRIP: the written until keeps the box running one minute before, and hands over to the schedule one minute after', async () => {
        jest.useFakeTimers({ now: new Date('2026-10-31T09:00:00Z') }); // Sat 12:00 Istanbul — the window is closed all weekend
        const m = make();
        await m.p.provision(ctx, account, { ...spec, schedule: istanbulWindow, scheduleTz: 'Europe/Istanbul' } as never, 'vr');
        const tags = tagsOf(m.compute);
        const until = Date.parse(tags[TAG.manualOverrideUntil]);
        expect(until).toBe(Date.parse('2026-11-02T15:00:00Z')); // Mon 18:00 Istanbul
        // right after creation (Sat noon, schedule closed) only the override keeps it up
        expect(effectiveDesired(tags, nowAt(Date.parse('2026-10-31T09:00:00Z'), 'Europe/Istanbul'))).toMatchObject({ desired: 'running', overrideActive: true, source: 'override' });
        // one minute before the bound: still the override (Mon 17:59 Istanbul)
        expect(effectiveDesired(tags, nowAt(until - 60_000, 'Europe/Istanbul'))).toMatchObject({ desired: 'running', overrideActive: true, source: 'override' });
        // one minute after: the override has expired, the schedule governs (Mon 18:01 Istanbul = closed)
        expect(effectiveDesired(tags, nowAt(until + 60_000, 'Europe/Istanbul'))).toMatchObject({ desired: 'stopped', overrideActive: false, source: 'schedule' });
      });

      it('HOLIDAYS: a birth on a configured holiday is bounded at the next non-holiday close', async () => {
        const prevHol = process.env.SCHEDULE_HOLIDAYS;
        process.env.SCHEDULE_HOLIDAYS = '2026-10-28';
        try {
          jest.useFakeTimers({ now: new Date('2026-10-28T07:00:00Z') }); // Wed 10:00 Istanbul — inside the window but a holiday
          const m = make();
          await m.p.provision(ctx, account, { ...spec, schedule: istanbulWindow, scheduleTz: 'Europe/Istanbul' } as never, 'vh');
          // Wed is skipped -> Thu 2026-10-29 18:00 Istanbul = 15:00Z
          expect(Date.parse(tagsOf(m.compute)[TAG.manualOverrideUntil])).toBe(Date.parse('2026-10-29T15:00:00Z'));
        } finally {
          if (prevHol === undefined) delete process.env.SCHEDULE_HOLIDAYS; else process.env.SCHEDULE_HOLIDAYS = prevHol;
        }
      });

      it("FAIL-OPEN: a schedule with no usable close (no active days) leaves the override sticky ('') — asserted, not assumed", async () => {
        jest.useFakeTimers({ now: new Date('2026-10-28T07:00:00Z') });
        const m = make();
        await m.p.provision(ctx, account, { ...spec, schedule: { ...istanbulWindow, days: [] }, scheduleTz: 'Europe/Istanbul' } as never, 'vn');
        const tags = tagsOf(m.compute);
        expect(tags[TAG.scheduleEnabled]).toBe('true'); // the schedule IS enabled; only its close is unfindable
        expect(tags[TAG.manualOverride]).toBe('run');
        expect(tags[TAG.manualOverrideUntil]).toBe('');
      });
    });

    it('TZ-3: an invalid tz is NOT written as a tag (worker never resolves a bad zone → NaN)', async () => {
      const { p, compute } = make();
      const schedule = { enabled: true, openUk: '09:00', closeUk: '17:00', days: [1], tz: 'Mars/Phobos' };
      await p.provision(ctx, account, { ...spec, schedule } as never, 'v9');
      const tags = ((compute.createSpotVm.mock.calls[0] as unknown[])[1] as Record<string, unknown>).tags as Record<string, string>;
      expect(tags[TAG.scheduleEnabled]).toBe('true'); // the window still applies (falls back to org/env tz)
      expect(tags[TAG.scheduleTz]).toBeUndefined();
    });

    it('TZ-3: no schedule / a DISABLED schedule writes NO schedule tags (box keeps scale-to-zero)', async () => {
      const { p, compute } = make();
      await p.provision(ctx, account, spec as never, 'v1'); // no schedule at all
      await p.provision(ctx, account, { ...spec, schedule: { enabled: false } } as never, 'v2');
      for (const call of compute.createSpotVm.mock.calls) {
        const tags = ((call as unknown[])[1] as Record<string, unknown>).tags as Record<string, string>;
        expect(tags[TAG.scheduleEnabled]).toBeUndefined();
        expect(tags[TAG.scheduleTz]).toBeUndefined();
      }
    });

    it('a PRIVATE box (publicIp=false) needs no cidr and creates neither NSG nor IP', async () => {
      const { p, network } = make();
      await p.provision(ctx, account, { ...spec, publicIp: false, sshSourceCidr: undefined } as never, 'v1');
      expect(network.createNsgWithSshRule).not.toHaveBeenCalled();
      expect(network.attachPublicIp).not.toHaveBeenCalled();
    });

    it('LIFE-1 P1: right after the VM lands, the VM instance id and its OS disk uniqueId are recorded — before the next step', async () => {
      const { p, disks, identityReads } = make();
      const order: string[] = [];
      disks.attachDisk.mockImplementation(async () => { order.push('data-disk'); });
      const onIdentity = jest.fn(async () => { order.push('identity'); });
      await p.provision(ctx, account, { ...spec, dataDiskGb: 32 } as never, 'v9', onIdentity);
      expect(onIdentity).toHaveBeenCalledWith({ createdVmId: 'vm-guid-1', createdOsDiskId: 'os-uid-1' });
      expect(identityReads.readVm).toHaveBeenCalledWith(expect.anything(), '/subscriptions/sub1/resourceGroups/granted-rg/providers/Microsoft.Compute/virtualMachines/devbox');
      expect(order).toEqual(['identity', 'data-disk']);
    });

    it('LIFE-1 P1: an identity read that fails does NOT fail the create (the VM bills either way) — nothing is recorded', async () => {
      const { p, identityReads, compute } = make();
      identityReads.readVm.mockRejectedValue(new Error('throttled'));
      const onIdentity = jest.fn(async () => undefined);
      await expect(p.provision(ctx, account, spec as never, 'v8', onIdentity)).resolves.toMatch(/virtualMachines\/devbox$/);
      expect(onIdentity).not.toHaveBeenCalled();
      expect(compute.deleteVm).not.toHaveBeenCalled(); // never compensated away for a bookkeeping miss
    });

    it.each([
      ['the VM at the address is a DIFFERENT instance than the create made', { readVm: { vmId: 'vm-OTHER', osDisk: { id: OS_DISK_ID } } }],
      ['the VM now has a different OS disk than the create made', { readVm: { vmId: 'vm-guid-1', osDisk: { id: OS_DISK_ID.replace('osdisk', 'swapped') } } }],
      ['the disk is not attached to this VM', { readResource: { instanceId: 'os-uid-1', attachedTo: '/subscriptions/sub1/resourceGroups/granted-rg/providers/Microsoft.Compute/virtualMachines/other' } }],
      ['the create answer named no instance id', { create: { id: VM_ARM_ID, vmId: null, osDiskId: OS_DISK_ID } }],
    ])('W4B-C1: nothing is recorded when %s — the create\'s own answer is the authority', async (_why, o) => {
      const { p, identityReads, compute } = make();
      if ('readVm' in o) identityReads.readVm.mockResolvedValue(o.readVm as never);
      if ('readResource' in o) identityReads.readResource.mockResolvedValue(o.readResource as never);
      if ('create' in o) compute.createSpotVm.mockResolvedValue(o.create as never);
      const onIdentity = jest.fn(async () => undefined);
      await expect(p.provision(ctx, account, spec as never, 'v6', onIdentity)).resolves.toBe(VM_ARM_ID);
      expect(onIdentity).not.toHaveBeenCalled();
    });

    it('LIFE-1 P1: a VM read with no instance id records nothing (a missing id is never guessed)', async () => {
      const { p, identityReads } = make();
      identityReads.readVm.mockResolvedValue({ vmId: null, osDisk: null } as never);
      const onIdentity = jest.fn(async () => undefined);
      await p.provision(ctx, account, spec as never, 'v7', onIdentity);
      expect(onIdentity).not.toHaveBeenCalled();
    });

    const KEPT = '/subscriptions/sub1/resourceGroups/granted-rg/providers/Microsoft.Compute/disks/kept';
    const keptDisk = (over: Record<string, unknown> = {}) => ({
      id: KEPT, instanceId: 'uid-kept', attachedTo: null, diskState: 'Unattached',
      tags: { managedBy: 'spot-gatekeeper', spotOrg: 'n0123456789abcdef01234567', spotCreatedBy: 'n0123456789abcdef01234567' }, ...over,
    });
    const keptReads = (identityReads: { readResource: jest.Mock }, over: Record<string, unknown> = {}) =>
      identityReads.readResource.mockImplementation(async (_r: unknown, _k: unknown, id: string) => (id === KEPT ? keptDisk(over) : { instanceId: 'os-uid-1', attachedTo: VM_ARM_ID }));

    it('LIFE-1 D5: a kept disk is ATTACHED (no new disk is created) as the last step', async () => {
      const { p, disks, identityReads } = make();
      keptReads(identityReads);
      const kept = KEPT;
      await p.provision(ctx, account, { ...spec, existingDataDiskId: kept, existingDataDiskInstanceId: 'uid-kept' } as never, 'v5');
      expect(disks.attachExistingDisk).toHaveBeenCalledWith(expect.anything(), 'granted-rg', 'devbox', kept);
      expect(disks.attachDisk).not.toHaveBeenCalled();
    });

    it.each([
      ['replaced by another disk of the same name', { instanceId: 'uid-OTHER' }],
      ['attached elsewhere meanwhile', { attachedTo: '/x/vm', diskState: 'Attached' }],
      ['no longer carrying the app\'s marker', { tags: {} }],
    ])('W5-F1: a kept disk %s since the check is NOT attached; the create fails and compensates', async (_w, over) => {
      const { p, disks, identityReads, compute } = make();
      keptReads(identityReads, over);
      await expect(p.provision(ctx, account, { ...spec, existingDataDiskId: KEPT, existingDataDiskInstanceId: 'uid-kept' } as never, 'v3')).rejects.toThrow(/changed since the create was checked/);
      expect(disks.attachExistingDisk).not.toHaveBeenCalled();
      expect(compute.deleteVm).toHaveBeenCalled(); // the half-built VM is compensated
    });

    it('LIFE-1 D5: a create that fails AFTER attaching a kept disk deletes the new VM and its OS disk — NEVER the kept disk', async () => {
      const { p, disks, compute, identityReads } = make();
      keptReads(identityReads);
      const kept = KEPT;
      disks.attachExistingDisk.mockRejectedValue(new Error('attached elsewhere meanwhile'));
      await expect(p.provision(ctx, account, { ...spec, existingDataDiskId: kept, existingDataDiskInstanceId: 'uid-kept' } as never, 'v4')).rejects.toThrow(/attached elsewhere/);
      expect(compute.deleteVm).toHaveBeenCalledWith(expect.anything(), 'granted-rg', 'devbox', { deleteDisks: false, deletePublicIp: false }, true);
      expect(disks.deleteDisk).toHaveBeenCalledWith(expect.anything(), 'granted-rg', 'devbox-osdisk');
      expect(disks.deleteDisk).not.toHaveBeenCalledWith(expect.anything(), expect.anything(), 'kept');
    });

    it('dataDiskGb 0 → no disk call; >0 → attachDisk with the org nonce (last step, self-compensating)', async () => {
      const { p, disks } = make();
      await p.provision(ctx, account, spec as never, 'v1');
      expect(disks.attachDisk).not.toHaveBeenCalled();
      await p.provision(ctx, account, { ...spec, dataDiskGb: 256 } as never, 'v2');
      expect(disks.attachDisk).toHaveBeenCalledWith(expect.anything(), 'granted-rg', 'devbox', 256, 'Premium_LRS', 'n0123456789abcdef01234567', expect.objectContaining({ spotCreateId: 'v2' })); // provenance on the data disk too (R3-M4)
    });

    it('an existing same-name VM is refused BEFORE creating anything (upsert-overwrite guard, codex R1-B1)', async () => {
      const { p, compute, network } = make();
      compute.vmExists.mockResolvedValueOnce(true);
      await expect(p.provision(ctx, account, spec as never, 'v1')).rejects.toThrow(BadRequestException);
      expect(network.ensureVnetSubnet).not.toHaveBeenCalled();
    });

    it('VM-create failure compensates in reverse attachment order (NIC → IP → NSG), then rethrows the ORIGINAL error', async () => {
      const { p, compute, network, disks } = make();
      compute.createSpotVm.mockRejectedValueOnce(new Error('create VM failed: SkuNotAvailable'));
      await expect(p.provision(ctx, account, spec as never, 'v1')).rejects.toThrow(/SkuNotAvailable/);
      expect(compute.deleteVm).not.toHaveBeenCalled(); // the VM was never created
      expect(disks.deleteDisk).not.toHaveBeenCalled();
      expect(network.deleteNic).toHaveBeenCalledWith(expect.anything(), 'granted-rg', 'devbox-nic');
      expect(network.deletePublicIp).toHaveBeenCalledWith(expect.anything(), 'granted-rg', 'devbox-ip');
      expect(network.deleteNsg).toHaveBeenCalledWith(expect.anything(), 'granted-rg', 'devbox-nsg');
    });

    it('failure AFTER the VM landed deletes the VM (waited) AND its named OS disk (codex R1-B3)', async () => {
      const { p, compute, disks } = make();
      disks.attachDisk.mockRejectedValueOnce(new Error('attach disk failed: boom'));
      await expect(p.provision(ctx, account, { ...spec, dataDiskGb: 128 } as never, 'v1')).rejects.toThrow(/attach disk failed/);
      expect(compute.deleteVm).toHaveBeenCalledWith(expect.anything(), 'granted-rg', 'devbox', { deleteDisks: false, deletePublicIp: false }, true);
      expect(disks.deleteDisk).toHaveBeenCalledWith(expect.anything(), 'granted-rg', 'devbox-osdisk');
    });

    it('BOX-PROV-02: an IP this attempt REUSED (created:false) is never deleted by the compensation', async () => {
      const { p, compute, network } = make();
      network.attachPublicIp.mockResolvedValueOnce({ created: false } as never);
      compute.createSpotVm.mockRejectedValueOnce(new Error('create VM failed: SkuNotAvailable'));
      await expect(p.provision(ctx, account, spec as never, 'v1')).rejects.toThrow(/SkuNotAvailable/);
      expect(network.deleteNic).toHaveBeenCalled(); // what this attempt created is still cleaned up
      expect(network.deletePublicIp).not.toHaveBeenCalled(); // the reused IP survives
    });

    it('every resource this attempt creates carries the creation marker (LIFE-1 Part P)', async () => {
      const { p, compute } = make();
      await p.provision(ctx, account, spec as never, 'v7');
      const tags = ((compute.createSpotVm.mock.calls[0] as unknown[])[1] as Record<string, unknown>).tags as Record<string, string>;
      expect(tags[TAG.spotCreatedBy]).toBe('n0123456789abcdef01234567');
    });

    it('a cleanup failure is logged but the ORIGINAL error still surfaces (never swallowed into a cleanup error)', async () => {
      const { p, compute, network } = make();
      compute.createSpotVm.mockRejectedValueOnce(new Error('create VM failed: QuotaExceeded'));
      network.deleteNic.mockRejectedValueOnce(new Error('delete NIC failed: transient'));
      await expect(p.provision(ctx, account, spec as never, 'v1')).rejects.toThrow(/QuotaExceeded/);
    });

    it('timeout wins the race, the DETACHED flow later fails → its resources still compensate (codex R4-M1)', async () => {
      jest.useFakeTimers();
      try {
        const { p, network } = make();
        let releaseNic: (() => void) | undefined;
        // the NSG lands (created.nsg=true), then the NIC step HANGS — the wall-clock budget elapses mid-step
        network.createNic.mockImplementationOnce(
          () => new Promise((_, rej) => { releaseNic = () => rej(new Error('create NIC failed: transient')); }),
        );
        const pending = p.provision(ctx, account, spec as never, 'v1');
        pending.catch(() => undefined); // observed below — silence the interim unhandled-rejection warning
        for (let i = 0; i < 10 && !releaseNic; i++) await Promise.resolve(); // let the flow reach the hanging NIC step
        expect(releaseNic).toBeDefined();
        jest.advanceTimersByTime(10 * 60_000 + 1); // the hard race rejects NOW — the caller gets 408
        await expect(pending).rejects.toThrow(CreateTimeoutError);
        expect(network.deleteNsg).not.toHaveBeenCalled(); // nothing compensated YET — the flow is still in flight
        releaseNic!(); // the detached flow now fails AFTER the caller already returned
        for (let i = 0; i < 10; i++) await Promise.resolve(); // drain the detached catch → compensate chain
        expect(network.deleteNsg).toHaveBeenCalledWith(expect.anything(), 'granted-rg', 'devbox-nsg'); // late failure still cleans up
      } finally {
        jest.useRealTimers();
      }
    });

    it('budget exceeded between steps → CreateTimeoutError with NO compensation (the LRO may still land, codex R2-B1)', async () => {
      jest.useFakeTimers();
      try {
        const { p, network, compute } = make();
        network.ensureVnetSubnet.mockImplementationOnce(async () => {
          jest.advanceTimersByTime(10 * 60_000 + 1); // the budget elapses INSIDE a step; the NEXT checkpoint throws
          return '/subscriptions/sub1/resourceGroups/granted-rg/providers/Microsoft.Network/virtualNetworks/spot-vnet/subnets/default';
        });
        await expect(p.provision(ctx, account, spec as never, 'v1')).rejects.toThrow(CreateTimeoutError);
        expect(compute.createSpotVm).not.toHaveBeenCalled();
        expect(network.deleteNic).not.toHaveBeenCalled(); // NO blind cleanup on timeout — unknown terminal state
        expect(network.deleteNsg).not.toHaveBeenCalled();
      } finally {
        jest.useRealTimers();
      }
    });
  });
});

// The DEV provision-mode DOUBLE-GATE (owner rule 2026-07-25): pure decision — the env gate is the OUTER deployment
// permit, the per-box mode the INNER choice. A 'live' request can NEVER become live past a gate that is off.
describe('MtVmProvisioner.resolveLiveDecision (provision-mode double-gate)', () => {
  const r = MtVmProvisioner.resolveLiveDecision;
  it("'live' + gate ON → live", () => {
    expect(r('live', true)).toEqual({ live: true });
  });
  it("'live' + gate OFF → REFUSE (no live, a clear reason; a UI/client can never force a spend past the gate)", () => {
    const d = r('live', false);
    expect(d.live).toBe(false);
    expect(d.refuse).toMatch(/live gate is off/i);
  });
  it("'mock' → mock even when the gate is ON (the per-box opt-out)", () => {
    expect(r('mock', true)).toEqual({ live: false });
  });
  it("'mock' + gate OFF → mock", () => {
    expect(r('mock', false)).toEqual({ live: false });
  });
  it('OMITTED follows the gate (backward-compat): gate ON → live', () => {
    expect(r(undefined, true)).toEqual({ live: true });
  });
  it('OMITTED follows the gate: gate OFF → mock', () => {
    expect(r(undefined, false)).toEqual({ live: false });
  });
  it('the refusal carries the reason it was given, and names both switches when none is given', () => {
    expect(r('live', false, 'ALLOW_LIVE_VM_CREATE is not true').refuse).toContain('ALLOW_LIVE_VM_CREATE is not true');
    expect(r('live', false).refuse).toMatch(/IDLEZERO_ALLOW_LIVE_CREATE and ALLOW_LIVE_VM_CREATE/);
  });
});

/**
 * REQ-BOX-TEMPLATE (design §3.2 R4-05): a journaled create reports to the attempt journal through a PORT — `intend` is awaited
 * BEFORE each Azure write (a journal that cannot be written stops the create before anything is sent), `verified` follows each
 * read-back, and `deleted` records a compensation delete its own awaited call completed. An id-less create passes no port.
 */
describe('MtVmProvisioner — journals through the progress port', () => {
  beforeEach(() => {
    process.env.IDLEZERO_ALLOW_LIVE_CREATE = '1';
    process.env.ALLOW_LIVE_VM_CREATE = 'true';
  });
  const KEPT = '/subscriptions/sub1/resourceGroups/granted-rg/providers/Microsoft.Compute/disks/kept';
  const keptDisk = () => ({
    id: KEPT, instanceId: 'uid-kept', attachedTo: null, diskState: 'Unattached',
    tags: { managedBy: 'spot-gatekeeper', spotOrg: 'n0123456789abcdef01234567', spotCreatedBy: 'n0123456789abcdef01234567' },
  });
  const port = () => ({
    intend: jest.fn(async () => undefined),
    verified: jest.fn(async () => undefined),
    deleted: jest.fn(async () => undefined),
  });
  const keys = (fn: jest.Mock) => fn.mock.calls.map((c) => c[0]);
  const net = (leaf: string, type = 'Microsoft.Network') => `/subscriptions/sub1/resourceGroups/granted-rg/providers/${type}/${leaf}`;

  it('a full create intends every resource BEFORE its write, with its deterministic ARM id, and verifies each after', async () => {
    const m = make();
    const pr = port();
    m.disks.attachDisk.mockImplementation((async (...args: unknown[]) => {
      await (args[8] as (name: string, id: string) => Promise<void>)('generated-data-abc', net('disks/generated-data-abc', 'Microsoft.Compute'));
    }) as never);
    m.identityReads.readVm.mockImplementation((async () => ({ vmId: 'vm-guid-1', osDisk: { id: OS_DISK_ID }, dataDisks: [{ id: 'x' }] })) as never);
    await m.p.provision(ctx, account, { ...spec, dataDiskGb: 64 } as never, 'v1', jest.fn(async () => undefined), pr);
    expect(pr.intend.mock.calls).toEqual([
      ['nsg', 'devbox-nsg', net('networkSecurityGroups/devbox-nsg')],
      ['nic', 'devbox-nic', net('networkInterfaces/devbox-nic')],
      ['public-ip', 'devbox-ip', net('publicIPAddresses/devbox-ip')],
      ['os-disk', 'devbox-osdisk', net('disks/devbox-osdisk', 'Microsoft.Compute')],
      ['vm', 'devbox', net('virtualMachines/devbox', 'Microsoft.Compute')],
      ['data-disk', 'generated-data-abc', net('disks/generated-data-abc', 'Microsoft.Compute')],
    ]);
    expect(pr.verified.mock.calls).toEqual([
      ['nsg', null], ['nic', null], ['public-ip', null], ['vm', 'vm-guid-1'], ['os-disk', 'os-uid-1'], ['data-disk', null],
    ]);
    const order = (fn: jest.Mock, key: string) => fn.mock.invocationCallOrder[fn.mock.calls.findIndex((c) => c[0] === key)];
    expect(order(pr.intend, 'nsg')).toBeLessThan(m.network.createNsgWithSshRule.mock.invocationCallOrder[0]);
    expect(order(pr.intend, 'nic')).toBeLessThan(m.network.createNic.mock.invocationCallOrder[0]);
    expect(order(pr.intend, 'public-ip')).toBeLessThan(m.network.attachPublicIp.mock.invocationCallOrder[0]);
    expect(order(pr.intend, 'vm')).toBeLessThan(m.compute.createSpotVm.mock.invocationCallOrder[0]);
    expect(order(pr.intend, 'data-disk')).toBeGreaterThan(m.disks.attachDisk.mock.invocationCallOrder[0]); // callback runs inside service, before its first disk write
    expect(order(pr.verified, 'nic')).toBeGreaterThan(m.network.createNic.mock.invocationCallOrder[0]);
  });

  it('a journal that cannot be written stops the create BEFORE the write it was about to journal, and compensates what exists', async () => {
    const m = make();
    const pr = port();
    pr.intend.mockImplementation((async (key: string) => { if (key === 'nic') throw new Error('journal down'); }) as never);
    await expect(m.p.provision(ctx, account, spec as never, 'v1', undefined, pr)).rejects.toThrow('journal down');
    expect(m.network.createNic).not.toHaveBeenCalled();
    expect(m.compute.createSpotVm).not.toHaveBeenCalled();
    expect(m.network.deleteNsg).toHaveBeenCalled(); // the NSG made before it is still compensated
  });

  it('a VM-create failure records `deleted` for exactly what compensation removed (NIC, IP, NSG) — never for the VM it never made', async () => {
    const m = make();
    const pr = port();
    m.compute.createSpotVm.mockRejectedValueOnce(new Error('create VM failed: SkuNotAvailable'));
    await expect(m.p.provision(ctx, account, spec as never, 'v1', undefined, pr)).rejects.toThrow(/SkuNotAvailable/);
    expect(pr.deleted.mock.calls).toEqual([['nic', 'devbox-nic'], ['public-ip', 'devbox-ip'], ['nsg', 'devbox-nsg']]);
    expect(keys(pr.intend)).toContain('vm'); // intended, never verified, never deleted: the journal reads it as UNPROVEN
    expect(keys(pr.verified)).not.toContain('vm');
  });

  it('a failure after the VM landed records `deleted` for the VM and its OS disk as well', async () => {
    const m = make();
    const pr = port();
    m.disks.attachDisk.mockRejectedValueOnce(new Error('attach disk failed'));
    await expect(m.p.provision(ctx, account, { ...spec, dataDiskGb: 64 } as never, 'v1', jest.fn(async () => undefined), pr)).rejects.toThrow(/attach disk failed/);
    expect(pr.deleted.mock.calls).toEqual([['vm', 'devbox'], ['os-disk', 'devbox-osdisk'], ['nic', 'devbox-nic'], ['public-ip', 'devbox-ip'], ['nsg', 'devbox-nsg']]);
  });

  it('a compensation delete that FAILED records nothing (no evidence it happened) and the original error still surfaces', async () => {
    const m = make();
    const pr = port();
    m.compute.createSpotVm.mockRejectedValueOnce(new Error('create VM failed: SkuNotAvailable'));
    m.network.deleteNic.mockRejectedValueOnce(new Error('delete NIC failed'));
    await expect(m.p.provision(ctx, account, spec as never, 'v1', undefined, pr)).rejects.toThrow(/SkuNotAvailable/);
    expect(pr.deleted.mock.calls).toEqual([['public-ip', 'devbox-ip'], ['nsg', 'devbox-nsg']]);
  });

  it('a REUSED public IP is intended (it was about to be written) but never recorded as deleted', async () => {
    const m = make();
    const pr = port();
    m.network.attachPublicIp.mockResolvedValueOnce({ created: false } as never);
    m.compute.createSpotVm.mockRejectedValueOnce(new Error('create VM failed'));
    await expect(m.p.provision(ctx, account, spec as never, 'v1', undefined, pr)).rejects.toThrow();
    expect(keys(pr.deleted)).not.toContain('public-ip');
  });

  it('a KEPT disk is never "intended" (compensation must not treat it as ours to remove); it is verified only if the VM\'s disk list shows it', async () => {
    const m = make();
    const pr = port();
    m.identityReads.readResource.mockImplementation((async (_r: unknown, _k: unknown, id: string) => (id === KEPT ? keptDisk() : { instanceId: 'os-uid-1', attachedTo: VM_ARM_ID })) as never);
    m.identityReads.readVm.mockImplementation((async () => ({ vmId: 'vm-guid-1', osDisk: { id: OS_DISK_ID }, dataDisks: [{ id: KEPT.toUpperCase() }] })) as never);
    await m.p.provision(ctx, account, { ...spec, existingDataDiskId: KEPT, existingDataDiskInstanceId: 'uid-kept' } as never, 'v1', jest.fn(async () => undefined), pr);
    expect(keys(pr.intend)).not.toContain('data-disk');
    expect(pr.verified.mock.calls).toContainEqual(['data-disk', 'uid-kept']);
  });

  it('a kept disk that the VM read-back does NOT show stays unverified (the hand-over then marks the box landed-incomplete) — the create still succeeds', async () => {
    const m = make();
    const pr = port();
    m.identityReads.readResource.mockImplementation((async (_r: unknown, _k: unknown, id: string) => (id === KEPT ? keptDisk() : { instanceId: 'os-uid-1', attachedTo: VM_ARM_ID })) as never);
    m.identityReads.readVm.mockImplementation((async () => ({ vmId: 'vm-guid-1', osDisk: { id: OS_DISK_ID }, dataDisks: [] })) as never);
    await expect(m.p.provision(ctx, account, { ...spec, existingDataDiskId: KEPT, existingDataDiskInstanceId: 'uid-kept' } as never, 'v1', jest.fn(async () => undefined), pr)).resolves.toBe(VM_ARM_ID);
    expect(keys(pr.verified)).not.toContain('data-disk');
    expect(m.compute.deleteVm).not.toHaveBeenCalled();
  });

  it('a read-back that THROWS does not fail (and so does not compensate away) a create whose disk step worked', async () => {
    const m = make();
    const pr = port();
    m.identityReads.readVm.mockImplementation((async () => { throw new Error('throttled'); }) as never);
    await expect(m.p.provision(ctx, account, { ...spec, dataDiskGb: 64 } as never, 'v1', jest.fn(async () => undefined), pr)).resolves.toBe(VM_ARM_ID);
    expect(keys(pr.verified)).not.toContain('data-disk');
    expect(m.compute.deleteVm).not.toHaveBeenCalled();
  });

  it('the OS disk is verified only when the identity read-back proved it is THIS VM\'s disk', async () => {
    const m = make();
    const pr = port();
    m.identityReads.readVm.mockImplementation((async () => ({ vmId: 'vm-OTHER', osDisk: { id: OS_DISK_ID } })) as never);
    await m.p.provision(ctx, account, spec as never, 'v1', jest.fn(async () => undefined), pr);
    expect(keys(pr.verified)).toEqual(['nsg', 'nic', 'public-ip', 'vm']); // no 'os-disk'
  });

  it('a PRIVATE box intends neither NSG nor public IP; with no port, nothing is journaled and nothing changes', async () => {
    const m = make();
    const pr = port();
    await m.p.provision(ctx, account, { ...spec, publicIp: false } as never, 'v1', jest.fn(async () => undefined), pr);
    expect(keys(pr.intend)).toEqual(['nic', 'os-disk', 'vm']);
    const bare = make();
    await expect(bare.p.provision(ctx, account, spec as never, 'v2')).resolves.toBe(VM_ARM_ID);
  });

  it('the MOCK path journals nothing (nothing is created, so nothing is intended)', async () => {
    delete process.env.IDLEZERO_ALLOW_LIVE_CREATE;
    const m = make();
    const pr = port();
    await m.p.provision(ctx, account, spec as never, 'v1', undefined, pr);
    expect(pr.intend).not.toHaveBeenCalled();
    expect(pr.verified).not.toHaveBeenCalled();
  });
});
