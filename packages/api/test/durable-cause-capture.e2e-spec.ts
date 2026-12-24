process.env.COST_SNAPSHOT_DISABLED = '1';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { MongoService } from '../src/mongo/mongo.service';
import { OrgStore } from '../src/org/org-store';
import type { OrgContext } from '../src/org/org.service';
import { DurableCauseStore } from '../src/mt-events/stop-runtime/evidence-store';
import { assertMongoIfRequired } from './mongo-guard';
import { causeDigest } from '../src/mt-events/stop-runtime/normalization';

const a: OrgContext = { userId: 'trusted-source-fixture', orgId: 'causea', role: 'org-admin', subtreeIds: ['causea'] };
const b: OrgContext = { ...a, orgId: 'causeb', subtreeIds: ['causeb'] };
const path = '/subscriptions/shared/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/box';
const instant = (s: number) => new Date(Date.UTC(2026, 10, 3, 10, 0, s));
const observation = (observationId: string, vmId: string | null, sec: number) => ({
  observationId, accountId: 'account', resourceId: path, vmId, at: instant(sec), ownership: 'owned' as const, priority: 'spot' as const,
});
const cause = (id: string, sec = 10) => ({ accountId: 'account', resourceId: path, sourceId: 'endpoint', providerEventId: id,
  facts: { occurredAt: instant(sec).toISOString(), kind: 'operation' as const,
    operation: { verb: 'deallocate' as const, status: 'Succeeded' as const, caller: 'absent' as const } } });

describe('Durable cause capture foundation — real Mongo transactions, not runtime publication', () => {
  let app: INestApplication, mongo: MongoService, orgs: OrgStore, capture: DurableCauseStore;
  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = module.createNestApplication(); configureApp(app); await app.init(); mongo = app.get(MongoService);
    assertMongoIfRequired(mongo.isConnected()); if (!mongo.isConnected()) throw Error('Real Mongo required');
    await mongo.tenantDbForOrgStore().dropDatabase(); await mongo.reconcileRegistryIndexes();
    orgs = app.get(OrgStore); capture = new DurableCauseStore(orgs, mongo);
  }, 60000);
  afterAll(async () => { await app?.close(); });
  it('concurrent history changes serialize initial bindings and retain discoverable rebind work across restart', async () => {
    const context: OrgContext = { ...b, orgId: 'bindingrace', subtreeIds: ['bindingrace'] };
    for (let n = 0; n < 12; n++) {
      const accountId = 'binding-race-' + n;
      await capture.observe(context, { ...observation('old', 'vm-old', 0), accountId });
      const [event] = await Promise.all([
        capture.capture(context, { ...cause('race', 21), accountId }),
        capture.observe(context, { ...observation('new', 'vm-new', 20), accountId }),
      ]);
      const group = await orgs.for(context.orgId).collection('stop_groups').findOne({ _id: event.event.groupId } as never);
      expect([1, 2]).toContain(event.event.bindingVersion);
      expect(group?.identity).toEqual({ status: 'bound', vmId: event.event.bindingVersion === 1 ? 'vm-old' : 'vm-new' });
      const head = await orgs.for(context.orgId).collection('stop_resource_heads').findOne({ _id: causeDigest([accountId, path.toLowerCase()]) } as never);
      expect(head).toMatchObject({ version: 2, captureFence: 1, rebindPending: true });
      const restarted = new DurableCauseStore(orgs, mongo);
      const duplicate = await restarted.capture(context, { ...cause('race', 21), accountId });
      expect(duplicate.event.bindingVersion).toBe(event.event.bindingVersion); expect(duplicate.duplicate).toBe(true);
    }
  });
  it('capture head fencing rolls back with evidence and does not consume a power/history version', async () => {
    const context: OrgContext = { ...b, orgId: 'bindingabort', subtreeIds: ['bindingabort'] };
    const accountId = 'binding-abort', headId = causeDigest([accountId, path.toLowerCase()]);
    await capture.observe(context, { ...observation('proof', 'vm', 0), accountId });
    await expect(mongo.withTransaction(async session => {
      await capture.capture(context, { ...cause('abort'), accountId }, session); throw Error('binding abort');
    })).rejects.toThrow('binding abort');
    const head = await orgs.for(context.orgId).collection('stop_resource_heads').findOne({ _id: headId } as never);
    expect(head?.version).toBe(1); expect(head?.captureFence).toBeUndefined(); expect(head?.rebindPending).toBe(true);
    const event = await capture.capture(context, { ...cause('abort'), accountId }); expect(event.event.bindingVersion).toBe(1);
    expect((await orgs.for(context.orgId).collection('stop_resource_heads').findOne({ _id: headId } as never))?.version).toBe(1);
  });
  it('source-qualified redelivery is one atomic evidence row and one permanent pending generation across concurrent calls', async () => {
    await capture.observe(a, observation('initial', 'vm-one', 0));
    const copies = await Promise.all(Array.from({ length: 4 }, () => capture.capture(a, cause('same'))));
    expect(copies.filter(c => !c.duplicate)).toHaveLength(1);
    expect(new Set(copies.map(c => c.event.groupId)).size).toBe(1);
    const group = await orgs.for(a.orgId).collection('stop_groups').findOne({} as never);
    expect(group?.generation).toBe(1); expect(group?.pending).toBe(true);
    expect(copies[0].event.item.ownership).toBe('owned'); expect(copies[0].event.item.priority).toBe('spot');
    expect(await orgs.for(a.orgId).collection('stop_evidence').countDocuments({})).toBe(1);
    await expect(capture.capture(a, { ...cause('same'), facts: { ...cause('same').facts, occurredAt: instant(11).toISOString() } })).rejects.toThrow('different facts');
  });
  it('same subscription/resource/event values in another org or account cannot share evidence or generations', async () => {
    await capture.observe(b, observation('initial', 'vm-other-org', 0));
    const foreign = await capture.capture(b, cause('same'));
    const own = await capture.capture(a, cause('same'));
    expect(foreign.event.groupId).not.toBe(own.event.groupId);
    expect(foreign.event.orgId).toBe(b.orgId); expect(foreign.event.ingestSeq).toBe(1);
    const account = { ...cause('same'), accountId: 'other-account' };
    const otherAccount = await capture.capture(a, account);
    expect(otherAccount.event.groupId).not.toBe(own.event.groupId);
    expect(otherAccount.event.item.ownership).toBe('unknown');
  });
  it('delete/recreate uses half-open incarnation intervals; unknown/overlapping history remains unresolved', async () => {
    await capture.observe(a, observation('replacement', 'vm-two', 20));
    const old = await capture.capture(a, cause('before-replacement', 19));
    const newer = await capture.capture(a, cause('at-replacement', 20));
    expect(newer.event.groupId).not.toBe(old.event.groupId);
    const beforeProof = await capture.capture(a, cause('older-than-history', -1));
    expect(beforeProof.event.item.ownership).toBe('unknown');
    await capture.observe(a, observation('conflicting-at-same-instant', 'vm-conflicting', 20));
    const ambiguous = await capture.capture(a, cause('ambiguous', 21));
    const group = await orgs.for(a.orgId).collection('stop_groups').findOne({ _id: ambiguous.event.groupId } as never);
    expect(group?.identity).toEqual({ status: 'unresolved', reason: 'ambiguous-history' });
  });
  it('identical equal-time observations do not manufacture ambiguity; old mismatches remain forensic rows', async () => {
    await capture.observe(b, observation('same-proof-new-id', 'vm-other-org', 0));
    const result = await capture.capture(b, cause('same-time-proof', 2));
    expect(result.event.item.ownership).toBe('owned');
    await capture.observe(b, observation('newer', 'vm-new', 30));
    expect(await capture.observe(b, { ...observation('late-mismatch', 'vm-old', 1), ownership: 'mismatch' })).toBe('stale');
    const latest = await capture.capture(b, cause('after-stale', 31));
    expect(latest.event.item.ownership).toBe('owned');
    expect(await orgs.for(b.orgId).collection('stop_history').countDocuments({ stale: true, ownership: 'mismatch' })).toBe(1);
  });
  it('caller transaction abort removes both evidence and pending generation, while prior committed history survives', async () => {
    const count = await orgs.for(b.orgId).collection('stop_evidence').countDocuments({});
    await expect(mongo.withTransaction(async session => {
      await capture.capture(b, cause('must-rollback', 32), session); throw Error('forced downstream abort');
    })).rejects.toThrow('forced downstream abort');
    expect(await orgs.for(b.orgId).collection('stop_evidence').countDocuments({})).toBe(count);
    const replay = await capture.capture(b, cause('must-rollback', 32));
    expect(replay.duplicate).toBe(false);
    const group = await orgs.for(b.orgId).collection('stop_groups').findOne({ _id: replay.event.groupId } as never);
    expect(group?.generation).toBe(replay.event.ingestSeq);
  });
  it('restart rediscovery uses permanent pending/generation and rejects malformed facts without consuming a token', async () => {
    const restarted = new DurableCauseStore(orgs, mongo);
    const first = await restarted.capture(b, cause('after-restart', 33));
    const count = await orgs.for(b.orgId).collection('stop_evidence').countDocuments({});
    await expect(restarted.capture(b, { ...cause('bad-facts', 33), facts: { ...cause('bad-facts').facts,
      operation: { ...cause('bad-facts').facts.operation, caller: 'invented' as 'absent' } } })).rejects.toThrow();
    expect(await orgs.for(b.orgId).collection('stop_evidence').countDocuments({})).toBe(count);
    const group = await orgs.for(b.orgId).collection('stop_groups').findOne({ _id: first.event.groupId } as never);
    expect(group?.pending).toBe(true); expect(group?.generation).toBe(first.event.ingestSeq);
  });
  it('opaque provider identifiers are hashed as values and cannot become paths, field names or ambiguous separator joins', async () => {
    const one = await capture.capture(b, cause('opaque/a\u0000b', 34));
    const duplicate = await capture.capture(b, cause('opaque/a\u0000b', 34));
    const other = await capture.capture(b, cause('opaque/a\u0000c', 34));
    expect(duplicate.duplicate).toBe(true); expect(duplicate.event._id).toBe(one.event._id);
    expect(other.event._id).not.toBe(one.event._id); expect(one.event._id).toMatch(/^[a-f0-9]{64}$/);
    expect(one.event).not.toHaveProperty('providerEventId');
    await expect(capture.capture(b, cause('x'.repeat(2049), 34))).rejects.toThrow('source identity');
  });
  it('changed source facts hidden by sanitizing/bounding still conflict under the same immutable cause identity', async () => {
    const health = (suffix: string) => ({ kind: 'health' as const, occurredAt: instant(35).toISOString(),
      health: { reason: 'preempted' + ' '.repeat(300) + suffix, reasonType: null, summary: null } });
    await capture.capture(b, { ...cause('raw-bounded', 35), facts: health('one') });
    await expect(capture.capture(b, { ...cause('raw-bounded', 35), facts: health('two') })).rejects.toThrow('different facts');
    const fixed = { ...cause('source-digest', 35), facts: health('same'), sourceDigest: 'a'.repeat(64) };
    await capture.capture(b, fixed);
    await expect(capture.capture(b, { ...fixed, sourceDigest: 'b'.repeat(64) })).rejects.toThrow('different facts');
  });
  it('an observation identity is scoped to its account and resource, not accidentally shared by sibling VMs', async () => {
    const sibling = path.replace('/box', '/sibling');
    expect(await capture.observe(a, { ...observation('initial', 'vm-sibling', 0), resourceId: sibling })).toBe('recorded');
    const saved = await capture.capture(a, { ...cause('sibling-event', 10), resourceId: sibling });
    const group = await orgs.for(a.orgId).collection('stop_groups').findOne({ _id: saved.event.groupId } as never);
    expect(group?.identity).toEqual({ status: 'bound', vmId: 'vm-sibling' });
  });
});
