import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

/**
 * A GATE, not a test of behaviour: it fails when someone ADDS a second writer to the delivery log.
 *
 * The delivery log pages with a keyset cursor whose second half is the row's `_id`. That works only while every
 * stored `_id` is a string of the minted correlation-id shape — Mongo brackets comparisons by BSON type, so a row
 * written with an ObjectId `_id` is not skipped loudly, it is skipped SILENTLY at a tie (review, 2026-08-31).
 *
 * The cursor's own shape is checked at both layers, and `record()` reports a non-conforming id. Neither of those
 * helps if a NEW piece of code starts writing to the collection directly, so what protects the invariant is that
 * the collection has exactly ONE writer. That is a property of the source tree, and this is what checks it.
 *
 * HONEST LIMIT (§1.3). This proves nothing about writes from OUTSIDE the codebase — a migration script, an
 * administrative `mongosh` session, a restore from a foreign dump. Only a database-side collection validator
 * closes that, and it is recorded as a follow-up rather than implied here. What this gate covers is the source
 * tree, which is where the next writer would realistically appear.
 */
const SRC = join(__dirname, '..');
const COLLECTION = 'ingest_deliveries';
const WRITE_OPS = /\.(insertOne|insertMany|updateOne|updateMany|replaceOne|bulkWrite|findOneAndUpdate|findOneAndReplace)\s*\(/;

function sources(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) sources(p, out);
    else if (e.endsWith('.ts') && !e.endsWith('.spec.ts')) out.push(p);
  }
  return out;
}

describe('the delivery log has exactly ONE writer, so its `_id` shape is an invariant', () => {
  const files = sources(SRC);

  it('names the collection in only the repository and the tenant-collection registry', () => {
    const namers = files
      .filter((f) => new RegExp(`['\`"]${COLLECTION}['\`"]`).test(readFileSync(f, 'utf8')))
      .map((f) => f.slice(SRC.length + 1).replace(/\\/g, '/'))
      .sort();
    expect(namers).toEqual(['mt-events/ingest-delivery.repo.ts', 'org/org-store.ts']);
  });

  it('and the repository writes it from `record()` alone', () => {
    const src = readFileSync(join(SRC, 'mt-events/ingest-delivery.repo.ts'), 'utf8');
    const writers = src.split('\n')
      .map((line, i) => ({ line: line.trim(), n: i + 1 }))
      .filter(({ line }) => WRITE_OPS.test(line));
    // Both are the upsert inside `record()`; a third would mean a second write path to audit.
    expect(writers).toHaveLength(2);
    const recordBody = src.slice(src.indexOf('async record('), src.indexOf('async listForOrg('));
    for (const w of writers) expect(recordBody).toContain(w.line);
  });
});
