import { NotFoundException } from '@nestjs/common';
import type { OrgContext } from '../org.service';
import { AssistantReadPortImpl } from './assistant-read-port';

/**
 * ASSIST-F-004 live finding (2026-12-06): in a general chat the model only knows the machine NAME the person typed, and
 * `findVm` looked machines up by id only, so "evi2-5b09fcf33a deki sorun nedir" found nothing although the machine is
 * in the organisation. `findVm` now takes the id or, failing that, the exact name — both through this organisation's
 * own lookups. Happy path (§1.22).
 */
const ctx: OrgContext = { userId: 'u1', orgId: 'org-a', role: 'org-admin', subtreeIds: ['org-a'] };
const BOX = { id: 'v584d32eb45cbb639243a792c', name: 'evi2-5b09fcf33a', priority: 'spot', powerState: 'deallocated' };

function portWith() {
  const vms = { get: jest.fn(async (_c: OrgContext, id: string) => { if (id === BOX.id) return BOX; throw new NotFoundException('vm not found'); }) };
  const vmsRepo = { findByName: jest.fn(async (_c: OrgContext, name: string) => (name === BOX.name ? { _id: BOX.id, name: BOX.name } : null)) };
  const none = {} as never;
  const port = new AssistantReadPortImpl(vms as never, none, none, none, none, none, none, vmsRepo as never, none);
  return { port, vms, vmsRepo };
}

describe('AssistantReadPortImpl.findVm', () => {
  it('finds a machine by its id', async () => {
    const { port, vmsRepo } = portWith();
    expect(await port.findVm(ctx, BOX.id)).toEqual({ id: BOX.id, name: BOX.name, priority: 'spot', powerState: 'deallocated' });
    expect(vmsRepo.findByName).not.toHaveBeenCalled();
  });

  it('finds a machine by the exact name the person typed, through the same organisation', async () => {
    const { port, vms, vmsRepo } = portWith();
    expect(await port.findVm(ctx, 'evi2-5b09fcf33a')).toEqual({ id: BOX.id, name: BOX.name, priority: 'spot', powerState: 'deallocated' });
    expect(vmsRepo.findByName).toHaveBeenCalledWith(ctx, 'evi2-5b09fcf33a');
    expect(vms.get).toHaveBeenLastCalledWith(ctx, BOX.id);
  });
});

describe('AssistantReadPortImpl.read vm-list (ASSIST-F-005)', () => {
  it("lists this organisation's machines with only id, name, power state and priority (L2)", async () => {
    const full = { ...BOX, tags: { owner: 'x' }, azureId: '/subscriptions/s/rg/vm', hourlyCost: 0.02, schedule: { tz: 'UTC' } };
    const vms = { list: jest.fn(async () => [full]) };
    const none = {} as never;
    const port = new AssistantReadPortImpl(vms as never, none, none, none, none, none, none, none, none);
    const out = await port.read(ctx, 'vm-list', null, new AbortController().signal);
    expect(vms.list).toHaveBeenCalledWith(ctx);
    expect(out).toEqual({ machines: [{ id: BOX.id, name: BOX.name, powerState: 'deallocated', priority: 'spot' }] });
  });
});
