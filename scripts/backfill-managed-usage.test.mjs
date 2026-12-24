import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyEvidence, parseOptions, subtreeIds } from './backfill-managed-usage.mjs';

test('dry-run is the default and apply requires exact explicit database confirmation', () => {
  const env = { MONGO_URI: 'mongodb://localhost:27018', MONGO_DB: 'isolated' };
  assert.equal(parseOptions([], env).apply, false);
  assert.throws(() => parseOptions(['--apply'], env));
  assert.throws(() => parseOptions(['--apply', '--confirm-db', 'other'], env));
  assert.equal(parseOptions(['--apply', '--confirm-db', 'isolated'], env).apply, true);
  assert.throws(() => parseOptions(['--clear-history'], env));
  assert.throws(() => parseOptions([], {}));
});
test('deleted/retained managed-use fact is monotonic; absence and observe-only legacy history stay unknown', () => {
  assert.equal(classifyEvidence({ everManaged: true, pending: 4 }), 'used');
  assert.equal(classifyEvidence({ managed: 1, history: 'unknown' }), 'used');
  assert.equal(classifyEvidence({ managed: 0 }), 'unknown');
  assert.equal(classifyEvidence({ managed: 0, history: 'verified-unused' }), 'unused');
  assert.equal(classifyEvidence({ history: 'verified-unused', unknown: 1 }), 'unknown');
  assert.equal(classifyEvidence({ pending: 1 }), 'pending');
});
test('subtree includes suspended descendants and rejects missing/cyclic ancestry', () => {
  const orgs = [{ _id: 'a', parentId: null }, { _id: 'b', parentId: 'a', suspendedAt: new Date() }, { _id: 'c', parentId: 'b' }, { _id: 'z', parentId: null }];
  assert.deepEqual(subtreeIds(orgs, 'a'), ['a', 'b', 'c']);
  assert.throws(() => subtreeIds([...orgs, { _id: 'x', parentId: 'missing' }], 'a'));
  assert.throws(() => subtreeIds([{ _id: 'x', parentId: 'y' }, { _id: 'y', parentId: 'x' }], 'a'));
});
