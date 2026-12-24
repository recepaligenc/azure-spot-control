import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { randomBytes } from 'node:crypto';
import { BUDGET_BYTES, measureStartup } from './web-bundle-budget.mjs';

function fixture(t, manifest, assets) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'web-budget-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, '.vite'));
  fs.writeFileSync(path.join(dir, '.vite/manifest.json'), JSON.stringify(manifest));
  for (const [file, data] of Object.entries(assets)) fs.writeFileSync(path.join(dir, file), data);
  return dir;
}

test('counts static transitive JS and shared CSS once, excludes lazy chunks and assets', t => {
  const dir = fixture(t, {
    main: { isEntry: true, file: 'main.js', imports: ['dep'], css: ['shared.css'], dynamicImports: ['lazy'], assets: ['font.woff2'] },
    dep: { file: 'dep.js', imports: ['main'], css: ['shared.css'] },
    lazy: { file: 'lazy.js' },
  }, { 'main.js': 'main', 'dep.js': 'dep', 'shared.css': 'css' });
  const result = measureStartup(dir);
  assert.deepEqual(result.files.map(f => f.file), ['dep.js', 'main.js', 'shared.css']);
  assert.equal(result.gzipBytes, ['dep', 'main', 'css'].reduce((n, s) => n + gzipSync(s, { level: 9 }).length, 0));
  assert.equal(result.exceeded, false);
});

test('over-budget output is a warning policy without rejecting the measurement', t => {
  const dir = fixture(t, { main: { isEntry: true, file: 'main.js' } }, { 'main.js': randomBytes(BUDGET_BYTES + 1000) });
  assert.equal(measureStartup(dir).exceeded, true);
  assert.equal(measureStartup(dir).policy, 'warn');
});

test('incomplete build evidence cannot pass as a small bundle', t => {
  const empty = fixture(t, {}, {});
  assert.throws(() => measureStartup(empty), /no entry/);
  const missing = fixture(t, { main: { isEntry: true, file: 'main.js', imports: ['missing'] } }, { 'main.js': '' });
  assert.throws(() => measureStartup(missing), /Missing JS chunk/);
});
