import test from 'node:test';
import assert from 'node:assert/strict';
import { migrateGatewaySessions, migrateGatewayLogoutIndex } from './migrate-gateway-sessions.mjs';

const codec = {
  activeKid: 'new', isCiphertext: value => typeof value === 'string' && value.startsWith('gw-session:v1:'),
  crypto: { encrypt: async raw => 'gw-session:v1:new:' + Buffer.from(raw).toString('base64'), decrypt: async raw => Buffer.from(raw.split(':').at(-1), 'base64').toString() },
  serialize: (sid, session) => JSON.stringify({ sid, session }),
  deserialize: (sid, raw) => { const value = JSON.parse(raw); if (sid !== value.sid) throw Error(); return value.session; },
};
function fixture(extra = []) {
  const rows = [{ _id: 'a', expires: new Date(Date.now() + 10000), session: { cookie: {}, refreshToken: 'DO-NOT-PRINT' } }, ...extra];
  const calls = [];
  const col = { find: () => rows.values(), updateOne: async (q, u) => { calls.push(q); const row = rows.find(r => r._id === q._id && r.session === q.session && r.expires === q.expires); if (!row) return { matchedCount: 0 }; row.session = u.$set.session; return { matchedCount: 1 }; } };
  return { rows, calls, col };
}
test('default dry-run performs zero writes and returns counts only', async () => {
  const h = fixture(); const before = structuredClone(h.rows);
  const result = await migrateGatewaySessions(h.col, codec);
  assert.equal(result.planned, 1); assert.equal(result.written, 0); assert.equal(h.calls.length, 0); assert.deepEqual(h.rows, before);
  assert.equal(JSON.stringify(result).includes('DO-NOT-PRINT'), false);
});
test('apply is idempotent and preserves expiration and session identity', async () => {
  const h = fixture(); const expires = h.rows[0].expires;
  assert.equal((await migrateGatewaySessions(h.col, codec, { apply: true })).written, 1);
  assert.equal(h.rows[0].expires, expires);
  assert.equal((await migrateGatewaySessions(h.col, codec, { apply: true })).written, 0);
  const decoded = codec.deserialize('a', await codec.crypto.decrypt(h.rows[0].session));
  assert.equal(decoded.refreshToken, 'DO-NOT-PRINT');
});
test('a malformed row blocks ALL writes before migration starts', async () => {
  const h = fixture([{ _id: 'b', expires: new Date(), session: 'not a session' }]);
  const result = await migrateGatewaySessions(h.col, codec, { apply: true });
  assert.equal(result.invalid, 1); assert.equal(result.written, 0); assert.equal(h.calls.length, 0);
});
test('CAS conflicts are reported and not overwritten', async () => {
  const h = fixture(); h.col.updateOne = async () => ({ matchedCount: 0 });
  const result = await migrateGatewaySessions(h.col, codec, { apply: true });
  assert.equal(result.conflicts, 1); assert.equal(result.written, 0);
});
test('rotation validates old ciphertext and writes the active key only when explicitly requested', async () => {
  const h = fixture(); await migrateGatewaySessions(h.col, codec, { apply: true });
  h.rows[0].session = h.rows[0].session.replace(':new:', ':old:');
  assert.equal((await migrateGatewaySessions(h.col, codec, { apply: true })).written, 0);
  assert.equal((await migrateGatewaySessions(h.col, codec, { apply: true, rotate: true })).written, 1);
  assert.ok(h.rows[0].session.startsWith('gw-session:v1:new:'));
});
test('logout index dry-run reports old retention without mutation; explicit apply verifies and is idempotent', async () => {
  const indexes = [{ name: 'createdAt_1', key: { createdAt: 1 }, expireAfterSeconds: 28800 }], calls = [];
  const db = { collection: () => ({ listIndexes: () => ({ toArray: async () => structuredClone(indexes) }) }),
    command: async cmd => { calls.push(cmd); indexes[0].expireAfterSeconds = cmd.index.expireAfterSeconds; } };
  assert.deepEqual(await migrateGatewayLogoutIndex(db, 691200), { currentSeconds: 28800, targetSeconds: 691200, action: 'update', written: false });
  assert.equal(calls.length, 0);
  assert.equal((await migrateGatewayLogoutIndex(db, 691200, { apply: true })).written, true);
  assert.equal(calls.length, 1);
  assert.equal((await migrateGatewayLogoutIndex(db, 691200, { apply: true })).action, 'none');
  assert.equal(calls.length, 1);
});
test('failed logout index migration remains a failure and never claims completion', async () => {
  const db = { collection: () => ({ listIndexes: () => ({ toArray: async () => [{ name: 'createdAt_1', key: { createdAt: 1 }, expireAfterSeconds: 28800 }] }) }), command: async () => { throw new Error('maintenance privilege required'); } };
  await assert.rejects(migrateGatewayLogoutIndex(db, 691200, { apply: true }), /maintenance privilege/);
  db.command = async () => {}; // simulated acknowledged command that did not actually set the index
  await assert.rejects(migrateGatewayLogoutIndex(db, 691200, { apply: true }), /verification failed/);
});
