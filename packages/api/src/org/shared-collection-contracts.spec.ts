/**
 * G1 GATE — every SHARED collection referenced in source must declare an access contract.
 *
 * What this can and cannot do (stated honestly, because the audit's own failure was overclaiming):
 *  - CAN: turn a newly-introduced shared collection into a build failure WHEN it is introduced through one of the
 *    call shapes this codebase actually uses (the four accessor forms + the constant indirection, all quote-agnostic).
 *  - CANNOT: prove any individual query obeys its declared contract — a false declaration still compiles — and cannot
 *    catch an exotic form (a computed name, a brand-new wrapper method). So it removes the ORDINARY path to silence,
 *    not every path (calibrated after codex G1-R2-4, which caught the header still claiming the stronger thing).
 *
 * This is deliberately narrower than "every query carries an org predicate", which is unimplementable here —
 * several shared collections are intentionally not org-filtered (see the contract enum).
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { SHARED_COLLECTION_CONTRACTS, contractFor } from './shared-collection-contracts';
import { TENANT_COLLECTIONS } from './org-store';
import { WAKE_COLLECTIONS } from '../mt-activator/wake-store';

/**
 * PER-ORG collections namespaced OUTSIDE `OrgStore` (the audit's finding that "everything goes through OrgStore" is
 * false). They are physically isolated by `o_<orgId>_<name>` exactly like the whitelist, just through a different
 * choke point — so they are NOT shared and must not be declared here. Note the trap: `host_registry` is PER-ORG
 * while `host_registry_global` is shared.
 */
const PARALLEL_TENANT_COLLECTIONS = [...WAKE_COLLECTIONS, 'event_records'] as const;

const API_SRC = join(__dirname, '..');
const GATEWAY_SRC = join(__dirname, '..', '..', '..', 'gateway', 'src');

const walk = (dir: string): string[] => {
  let out: string[] = [];
  try {
    for (const e of readdirSync(dir)) {
      const p = join(dir, e);
      if (statSync(p).isDirectory()) out = out.concat(walk(p));
      else if (p.endsWith('.ts') && !p.endsWith('.spec.ts')) out.push(p);
    }
  } catch {
    /* a genuinely unreadable subdirectory is skipped; the ROOTS themselves are asserted below, so an absent package
       can no longer pass unnoticed (the earlier comment cited a coverage test that did not exist — codex G1-R2-2). */
  }
  return out;
};

/** Collection names reached through the shared-DB accessors (NOT the per-org `OrgStore` choke point). */
const discoverShared = (): Set<string> => {
  const found = new Set<string>();
  const tenant = new Set<string>([...(TENANT_COLLECTIONS as readonly string[]), ...PARALLEL_TENANT_COLLECTIONS]);
  // `registryCollection<T>('x')` / `registryCollection('x')` / `db.collection<T>('x')` / `collectionName: 'x'`,
  // plus the `const X = 'name'` indirection that hid vm_sku_catalog/vm_region_catalog from the first audit sweep.
  // Quote-agnostic (codex G1-R1-1: single-quote-only missed `registryCollection("new_shared")`).
  const Q = '[\'"`]'; // single, double or back quote
  /**
   * Resolve `const X = 'name'` so a call written as `registryCollection(X)` is DISCOVERED.
   *
   * Finding `shared-collection-gate-blind-to-constants` (2026-09-08). The blind spot is narrower and worse than
   * "constants are missed": the constant-DECLARATION pattern below carries a PREFIX WHITELIST
   * (gw_|platform_|stripe_|...), and neither `azure_` nor `express_` was ever on it. So the sweep could report a
   * LIVE collection as a dead declaration — and, in the direction that matters, a shared collection reached
   * through a constant was never discovered and therefore never had to be declared, which is exactly the silence
   * this gate exists to remove.
   *
   * Resolving the identifier at the CALL SITE drops the prefix list entirely: the name no longer has to look like
   * anything, it only has to be a module-level string constant in the same file.
   */
  const constMap = (src: string): Map<string, string> => {
    const m = new Map<string, string>();
    for (const c of src.matchAll(/^\s*(?:export\s+)?const\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?::\s*string)?\s*=\s*['"`]([a-z_][a-z_0-9]*)['"`]/gm)) {
      m.set(c[1], c[2]);
    }
    return m;
  };
  /** The same call shapes, taking an IDENTIFIER instead of a literal; resolved through `constMap`. */
  const identPatterns = [
    /registryCollection(?:<[^>]*>)?\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)/g,
    /\.(?:collection|col)(?:<[^>]*>)?\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)/g,
    /collectionName:\s*([A-Za-z_][A-Za-z0-9_]*)\s*[,}]/g,
    /assertGlobalCollectionName\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)/g,
  ];
  const patterns = [
    new RegExp(`registryCollection(?:<[^>]*>)?\\(\\s*${Q}([a-z_]+)${Q}`, 'g'),
    // ANY receiver, not just `db` — `this.col<T>('idp_identities')` (gateway) and the raw tenant-capable handle in
    // `mt-domains/domains-mongo.ts` both hid declarations from an earlier, narrower sweep.
    new RegExp(`\\.(?:collection|col)(?:<[^>]*>)?\\(\\s*${Q}([a-z_]+)${Q}`, 'g'),
    new RegExp(`collectionName:\\s*${Q}([a-z_]+)${Q}`, 'g'),
    // the global-registry guard helper in mt-domains — another indirection a literal sweep misses
    new RegExp(`assertGlobalCollectionName\\(\\s*${Q}([a-z_]+)${Q}`, 'g'),
    new RegExp(`^\\s*(?:export\\s+)?const\\s+[A-Z_]+(?:\\s*:\\s*string)?\\s*=\\s*${Q}((?:gw_|platform_|stripe_|vm_|user_|ssh_|idp_|org_|event_|agent_|activator_|onboarding_|checkout_|domain_|host_|iac_)[a-z_]+)${Q}`, 'gm'),
  ];
  // The files that construct `o_<orgId>_*` names themselves.
  const PER_ORG_STORE_FILES = ['org/org-store.ts', 'mt-activator/wake-store.ts', 'mt-events/event-store.ts'];

  for (const f of [...walk(API_SRC), ...walk(GATEWAY_SRC)]) {
    const rel = f.slice(API_SRC.length + 1).replace(/\\/g, '/');
    const isPerOrgStore = PER_ORG_STORE_FILES.includes(rel);
    const src = readFileSync(f, 'utf8');
    const consts = constMap(src);
    // Identifier call sites first, then the SAME tenant-name reasoning the literal path uses — a constant naming a
    // tenant collection must not be treated differently from a literal one.
    for (const re of identPatterns) {
      for (const m of src.matchAll(re)) {
        const name = consts.get(m[1]);
        if (!name) continue; // not a module-level string constant here — nothing to resolve, and a guess is worse
        if (tenant.has(name)) {
          const fileUsesOrgBoundRepos = /=\s*(?:await\s+)?[\w.]*\.for\(/.test(src) || /\.for\(\s*[^)]*\)\s*\.collection/.test(src);
          if (fileUsesOrgBoundRepos || isPerOrgStore) continue;
        }
        found.add(name);
      }
    }
    for (const re of patterns) {
      for (const m of src.matchAll(re)) {
        const name = m[1];
        if (tenant.has(name)) {
          // A tenant NAME is per-org only when reached through an ORG-BOUND receiver. Excluding by name alone would
          // hide a genuinely shared `registryCollection('vms')` (codex G1-R1-1); excluding by file alone wrongly
          // flagged every legitimate caller. So: an inline `.for(<org>).collection(...)` chain counts, and so does a
          // file that binds a repo from `.for(` and then calls `repo.collection(...)` on a later line.
          //
          // HONEST LIMIT: this last part is a FILE-level heuristic — a file that both uses org-bound repos AND
          // separately reached a tenant-named collection through a shared accessor would be missed. The gate's real
          // job is the UNKNOWN-NAME case; a tenant-name collision is a much narrower and louder mistake.
          const inlineChain = /\.for\(\s*[^)]*\)\s*\.\s*$/.test(src.slice(Math.max(0, (m.index ?? 0) - 60), m.index ?? 0).replace(/collection(?:<[^>]*>)?\($/, ''));
          const fileUsesOrgBoundRepos = /=\s*(?:await\s+)?[\w.]*\.for\(/.test(src) || /\.for\(\s*[^)]*\)\s*\.collection/.test(src);
          if (inlineChain || fileUsesOrgBoundRepos || isPerOrgStore) continue; // physically isolated
        }
        found.add(name);
      }
    }
  }
  return found;
};

describe('G1 — shared-collection access contracts', () => {
  it('both scan roots exist — a mistyped or moved package must FAIL, not silently scan nothing', () => {
    // Without this, `GATEWAY_SRC` could resolve anywhere and the sweep would quietly cover only the api. (codex
    // suspected exactly that; the path is in fact correct — this test is what makes that verifiable rather than
    // asserted.)
    expect(existsSync(API_SRC)).toBe(true);
    expect(existsSync(GATEWAY_SRC)).toBe(true);
    // and the sweep must actually reach the gateway: this collection exists ONLY there
    expect(discoverShared().has('gw_kc_sessions')).toBe(true);
  });

  it('every shared collection found in source has a DECLARED contract', () => {
    const undeclared = [...discoverShared()].filter((c) => !contractFor(c)).sort();
    // A failure here is not "a leak" — it is "nobody has said which rule governs this collection". Declare it in
    // shared-collection-contracts.ts (and, if it carries company data, record it in ORG-DATA-SINK-INVENTORY §3).
    expect(undeclared).toEqual([]);
  });

  it('no declared contract is dead — every declaration names a collection the code actually uses', () => {
    const live = discoverShared();
    // The exemption list is now EMPTY: the widened sweep discovers all three previously-exempt collections
    // (`vm_claims`, `sessions`, `gw_sessions`), so keeping them exempt would have made the test weaker than the
    // implementation (codex G1-R3-3). If a future declaration genuinely cannot be discovered, add it here WITH the
    // reason — never silently.
    const dead = SHARED_COLLECTION_CONTRACTS.map((c) => c.collection).filter((c) => !live.has(c)).sort();
    expect(dead).toEqual([]);
  });

  it('every declaration carries at least one contract and a non-empty note', () => {
    for (const c of SHARED_COLLECTION_CONTRACTS) {
      expect(c.contracts.length).toBeGreaterThan(0);
      expect(c.note.trim().length).toBeGreaterThan(0);
    }
  });

  it('no collection is declared twice', () => {
    const names = SHARED_COLLECTION_CONTRACTS.map((c) => c.collection);
    expect(names.length).toBe(new Set(names).size);
  });

  it('G2 — the RAW tenant-capable Db handle is used ONLY by the per-org namespacing stores', () => {
    // `tenantDbForOrgStore()` returns an UNRESTRICTED `Db` — it does not itself build tenant names (codex G1-R1-7
    // corrected an earlier comment that said it did). Its legitimate consumers are the stores that DO build
    // `o_<orgId>_*` names: OrgStore plus the two parallel ones the audit found (wake-store, event-store). Before G2 the two GLOBAL
    // uniqueness registries were also consumers — reach their job never needed; they now go through
    // `registryCollection()`, which refuses an `o_*` namespace. This gate keeps the claim true rather than
    // aspirational: any OTHER new caller fails the build. HONEST LIMITS (codex G1-R1-7): this exempts whole FILES, so
    // an unrelated raw access added inside an allowed file passes; an alias or computed call also evades the pattern;
    // and spec files are out of scope (they do use the raw handle).
    const ALLOWED = [
      'mongo/mongo.service.ts',      // defines it
      'org/org-store.ts',            // the primary per-org choke point
      'mt-activator/wake-store.ts',  // parallel per-org store (wake_intents, host_registry)
      'mt-events/event-store.ts',    // parallel per-org store (event_records)
    ];
    const offenders = [...walk(API_SRC), ...walk(GATEWAY_SRC)]
      .filter((f) => {
        const rel = f.slice(API_SRC.length + 1).replace(/\\/g, '/');
        if (ALLOWED.includes(rel)) return false;
        const src = readFileSync(f, 'utf8')
          .replace(/\/\*[\s\S]*?\*\//g, '')
          .replace(/(^|[^:])\/\/.*$/gm, '$1');
        return /\btenantDbForOrgStore\s*\(/.test(src);
      })
      .map((f) => f.slice(API_SRC.length + 1).replace(/\\/g, '/'))
      .sort();
    expect(offenders).toEqual([]);
  });

  it('no per-org tenant collection is declared here — including the PARALLEL stores (physically isolated, a different mechanism)', () => {
    // Was checking only the OrgStore whitelist, which let a parallel-store collection be declared as shared
    // (codex G1-R3-3).
    const tenant = new Set<string>([...(TENANT_COLLECTIONS as readonly string[]), ...PARALLEL_TENANT_COLLECTIONS]);
    const misfiled = SHARED_COLLECTION_CONTRACTS.map((c) => c.collection).filter((c) => tenant.has(c));
    expect(misfiled).toEqual([]);
  });
});
