import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

export const BUDGET_BYTES = 400 * 1024;

// Sum separately compressed files in Vite's static startup graph. Dynamic imports,
// fonts, images and API traffic are outside this owner-approved metric.
export function measureStartup(dist) {
  const manifest = JSON.parse(fs.readFileSync(path.join(dist, '.vite/manifest.json'), 'utf8'));
  const entries = Object.keys(manifest).filter(key => manifest[key].isEntry);
  if (!entries.length) throw new Error('Vite manifest has no entry');
  const seen = new Set();
  const files = new Set();
  function visit(key) {
    if (seen.has(key)) return;
    seen.add(key);
    const chunk = manifest[key];
    if (!chunk || !/\.js$/.test(chunk.file)) throw new Error(`Missing JS chunk: ${key}`);
    files.add(chunk.file);
    for (const css of chunk.css || []) files.add(css);
    for (const imported of chunk.imports || []) visit(imported);
  }
  entries.forEach(visit);
  const root = path.resolve(dist);
  const measured = [...files].sort().map(file => {
    const absolute = path.resolve(root, file);
    if (!absolute.startsWith(root + path.sep)) throw new Error('Asset outside build directory');
    const bytes = fs.readFileSync(absolute);
    return { file, rawBytes: bytes.length, gzipBytes: gzipSync(bytes, { level: 9 }).length };
  });
  const gzipBytes = measured.reduce((sum, item) => sum + item.gzipBytes, 0);
  return { metric: 'static-startup-js-css-gzip9', policy: 'warn', budgetBytes: BUDGET_BYTES,
    gzipBytes, exceeded: gzipBytes > BUDGET_BYTES, files: measured };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dist = fileURLToPath(new URL('../packages/web/dist/', import.meta.url));
  const result = measureStartup(dist);
  fs.writeFileSync(path.join(dist, 'bundle-budget.json'), JSON.stringify(result, null, 2) + '\n');
  const message = `Startup JS+CSS gzip: ${result.gzipBytes} / ${result.budgetBytes} bytes (warning only)`;
  if (result.exceeded) console.warn(`WARNING: bundle budget exceeded. ${message}`);
  else console.log(message);
}
