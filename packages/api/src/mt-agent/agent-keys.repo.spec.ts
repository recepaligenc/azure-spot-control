import { MongoAgentKeysRegistry, AgentVerifierCrypto, type AgentKeyDoc } from './agent-keys.repo';
import type { MongoService } from '../mongo/mongo.service';
import type { CryptoService } from '../crypto/crypto.service';

/** A tiny in-memory stand-in for a Mongo collection (the subset the repo uses). */
function fakeCollection(initial: AgentKeyDoc[] = []) {
  const docs = new Map(initial.map((d) => [d._id, { ...d }]));
  return {
    docs,
    findOne: async (filter: { _id: string }) => docs.get(filter._id) ?? null,
    insertOne: async (doc: AgentKeyDoc) => { docs.set(doc._id, { ...doc }); return { insertedId: doc._id }; },
    updateOne: async (filter: { _id: string }, update: { $set: Partial<AgentKeyDoc> }) => {
      const cur = docs.get(filter._id);
      if (!cur) return { matchedCount: 0 };
      docs.set(filter._id, { ...cur, ...update.$set });
      return { matchedCount: 1 };
    },
  };
}

function makeRegistry(initial: AgentKeyDoc[] = []) {
  const coll = fakeCollection(initial);
  let registryName: string | undefined;
  const mongo = {
    registryCollection: (name: string) => { registryName = name; return coll as never; },
  } as unknown as MongoService;
  return { registry: new MongoAgentKeysRegistry(mongo), coll, getRegistryName: () => registryName };
}

function doc(over: Partial<AgentKeyDoc> = {}): AgentKeyDoc {
  return {
    _id: 'k1', kid: 'k1', orgId: 'o', accountId: 'a', vmResourceId: '/vm1', spotOrgNonce: 'n',
    authMode: 'agent-token', verifierMaterialEnc: 'enc', revocationEpoch: 1, status: 'active',
    enrolledAt: new Date(0), ...over,
  };
}

describe('MongoAgentKeysRegistry (§1.1b — the GLOBAL per-box credential registry, NOT a tenant collection)', () => {
  it('reads via the GLOBAL registry path `agent_keys` (NOT an o_<org>_* tenant namespace)', async () => {
    const { registry, getRegistryName } = makeRegistry([doc()]);
    await registry.findByKid('k1');
    expect(getRegistryName()).toBe('agent_keys');
    expect(getRegistryName()!.startsWith('o_')).toBe(false); // never a tenant namespace
  });

  it('findByKid resolves a row; an empty/unknown kid → null', async () => {
    const { registry } = makeRegistry([doc()]);
    expect(await registry.findByKid('k1')).toMatchObject({ kid: 'k1', vmResourceId: '/vm1' });
    expect(await registry.findByKid('nope')).toBeNull();
    expect(await registry.findByKid('')).toBeNull();
  });

  it('bumpRevocationEpoch increments the epoch (instant revoke of all live tokens)', async () => {
    const { registry } = makeRegistry([doc({ revocationEpoch: 4 })]);
    expect(await registry.bumpRevocationEpoch('k1')).toBe(5);
    expect(await registry.bumpRevocationEpoch('missing')).toBeNull();
  });

  it('setStatus disables a credential (offboarding/abuse → fail closed thereafter)', async () => {
    const { registry } = makeRegistry([doc()]);
    const updated = await registry.setStatus('k1', 'disabled');
    expect(updated?.status).toBe('disabled');
    expect(await registry.setStatus('missing', 'disabled')).toBeNull();
  });

  it('markReport stamps lastReportAt (diagnosability — the agent-health panel)', async () => {
    const { registry, coll } = makeRegistry([doc()]);
    const at = new Date(123456);
    await registry.markReport('k1', at);
    expect(coll.docs.get('k1')?.lastReportAt).toEqual(at);
  });

  it('one row binds exactly one box (vmResourceId) — the structural cross-box defense (T3)', async () => {
    const { registry } = makeRegistry([doc({ vmResourceId: '/vmA' })]);
    const row = await registry.findByKid('k1');
    expect(row?.vmResourceId).toBe('/vmA'); // a credential is per-BOX; it cannot name another box
  });
});

describe('AgentVerifierCrypto (§5.3 — verifier material AES-256-GCM at rest, never API-returned)', () => {
  it('encrypt/decrypt round-trips through the CryptoService seam', () => {
    const crypto = {
      encrypt: (s: string) => `enc(${s})`,
      decrypt: (s: string) => s.replace(/^enc\(/, '').replace(/\)$/, ''),
    } as unknown as CryptoService;
    const av = new AgentVerifierCrypto(crypto);
    const enc = av.encrypt('per-box-public-key');
    expect(enc).toBe('enc(per-box-public-key)');
    expect(av.decrypt(enc)).toBe('per-box-public-key');
  });
});
