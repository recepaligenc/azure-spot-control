#!/usr/bin/env node
// =============================================================================
// L5 · Postgres → Mongo data migration (the cut-over data step)
// =============================================================================
//
// WHAT THIS IS
//   The one-shot data migration that moves the legacy SINGLE-TENANT Postgres
//   rows (Account · VmCache · AuditEvent · CostSnapshot · Budget) into the
//   MULTI-TENANT Mongo store, under ONE bootstrap org's per-org collections
//   (o_<orgId>_accounts / _vms / _audit / _cost / _budget) — the exact physical
//   layout OrgStore/TenantRepo read (packages/api/src/org/org-store.ts,
//   packages/api/src/org/repos/*.repo.ts).
//
//   The legacy `User` table is NOT migrated here: platform users already live in
//   Mongo (`registryCollection('users')` — packages/api/src/users/user-store.service.ts),
//   so users crossed over in the earlier auth cut-over, not in L5.
//
// ⛔  GATE-D (owner-run, §1.7 / global §8 Phase 5)
//   Running this WITH `--commit` against REAL production data writes to the live
//   Mongo store and is an IRREVERSIBLE-in-effect data action → it is the OWNER's
//   step, never autonomous. SAFE without sign-off: the default `--dry-run`
//   (reads + counts + prints the plan, writes NOTHING) and a `--commit` against
//   THROWAWAY EPHEMERAL TEST DBs (see the CLAUDE.md test-DB section). Never point
//   `--commit` at a prod URI without the owner explicitly running it.
//
// SINGLE-TENANT → WHICH ORG?  (disclosed decision — see also design/L4-DELETION-INVENTORY.md)
//   The legacy stack is single-tenant: its rows have NO org. They are ALL mapped
//   to ONE bootstrap org, chosen by (in order):
//     1) --org=<orgId>            explicit target (recommended for prod)
//     2) MIGRATE_TARGET_ORG_ID    env fallback
//     3) the SOLE org in Mongo    if exactly one org exists, use it (single-tenant
//                                 installs usually have exactly one after onboarding)
//   If none resolves (0 orgs, or >1 org with no explicit --org), the script ABORTS
//   and asks the owner to pass --org — it will NOT guess which tenant owns the
//   legacy data. Every migrated doc is stamped `orgId` (defense-in-depth, matching
//   TenantRepo.stamp) and written into `o_<orgId>_<coll>`.
//
// COUNT-VALIDATED
//   After each table, asserts  source_pg_rows === dest_mongo_docs_for_this_migration.
//   A mismatch ABORTS the run (in --commit, after reporting; the partial writes are
//   reversible — see REVERSIBILITY). The dry-run reports the projected counts.
//
// IDEMPOTENCY / RE-RUNNABLE
//   Writes use deterministic _ids derived from the Postgres primary key
//   (`pg:<table>:<pgId>`), via upsert. Re-running is SAFE: the same source row maps
//   to the same Mongo _id and upserts in place (no duplicates). So the count check
//   compares SOURCE rows to DEST docs that carry this migration's `_migratedFrom`
//   marker — re-runs converge, they don't inflate.
//
// REVERSIBILITY  (this migration is reversible by deletion of the marked docs)
//   Every written doc carries `_migratedFrom: 'pg'` and `_pgId: <original>`. To
//   reverse a run:  for each collection, `deleteMany({ _migratedFrom: 'pg' })`.
//   Run this script with `--rollback` (+ the same --org) to do exactly that. The
//   source Postgres is never mutated (read-only), so re-import is always possible.
//
// USAGE
//   node scripts/migrate-postgres-to-mongo.mjs --dry-run            # default, safe
//   node scripts/migrate-postgres-to-mongo.mjs --commit --org=<id>  # ⛔ GATE-D
//   node scripts/migrate-postgres-to-mongo.mjs --rollback --org=<id># undo a commit
//   env: DATABASE_URL (Postgres, source) · MONGO_URI (+ MONGO_DB, dest)
//
// DEPS (both in the monorepo):
//   `mongodb`@7.3.0 is a DIRECT dep of @idlezero/api (packages/api/node_modules/mongodb).
//   `pg`@8.21.0 is an explicit DEVDEPENDENCY of @idlezero/api — kept solely for THIS one-shot L5 migration (the app
//   itself has NO Postgres dependency after the cut-over). It reads the source Postgres via raw SQL (no Prisma
//   client generation), so this script runs standalone. Once L5 (the owner's GATE-D data migration) is complete,
//   `pg` (and this script) can be removed.
// =============================================================================

import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { readdirSync } from 'node:fs';
import { randomBytes } from 'node:crypto';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..');
// Resolve from the api package first (mongodb is a direct dep there).
const apiRequire = createRequire(resolve(repoRoot, 'packages/api/package.json'));

/** Resolve a module by name, falling back to the pnpm virtual store for transitive-only deps (pg). */
function loadDep(name) {
  try {
    return apiRequire(name);
  } catch {
    // pnpm store: node_modules/.pnpm/<name>@<ver>/node_modules/<name>
    const pnpmDir = resolve(repoRoot, 'node_modules/.pnpm');
    const match = readdirSync(pnpmDir).find((d) => d.startsWith(`${name}@`));
    if (!match) throw new Error(`cannot resolve '${name}' (not in api deps nor the pnpm store) — run pnpm install`);
    const p = resolve(pnpmDir, match, 'node_modules', name);
    return createRequire(resolve(p, 'package.json'))(name);
  }
}

const { Client: PgClient } = loadDep('pg');
const { MongoClient } = loadDep('mongodb');

// ---- CLI + env ----------------------------------------------------------------
const argv = new Set(process.argv.slice(2));
const argOf = (name) => {
  const hit = process.argv.slice(2).find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : undefined;
};
const MODE = argv.has('--rollback') ? 'rollback' : argv.has('--commit') ? 'commit' : 'dry-run';
const TARGET_ORG_ARG = argOf('org') ?? process.env.MIGRATE_TARGET_ORG_ID;

const DATABASE_URL = process.env.DATABASE_URL;
const MONGO_URI = process.env.MONGO_URI;
const MONGO_DB = process.env.MONGO_DB ?? 'idlezero';

// ---- collection-name builder (mirrors packages/api/src/org/org-store.ts) -------
const SAFE_ORG_ID = /^[a-z0-9]+$/i;
function tenantCollectionName(orgId, coll) {
  if (!orgId || !SAFE_ORG_ID.test(orgId)) throw new Error(`unsafe org id: ${JSON.stringify(orgId)}`);
  const name = `o_${orgId}_${coll}`;
  if (name.length > 200) throw new Error('tenant collection name too long');
  return name;
}

// A deterministic Mongo _id from a Postgres primary key → idempotent upserts + reversibility.
const detId = (table, pgId) => `pg:${table}:${pgId}`;

const log = (...a) => console.log(...a);
const section = (t) => log(`\n=== ${t} ===`);

// =============================================================================
// TABLE MAP — one entry per legacy Postgres table worth migrating.
//   sql:      the read query (source rows)
//   coll:     the destination per-org TenantCollection
//   toDoc:    map a pg row → the Mongo doc shape the mt-* repo reads
// Field-shape notes are inline; the semantic decisions are disclosed in
// design/L4-DELETION-INVENTORY.md §"Migration field mapping".
// =============================================================================
function buildTableMap(orgId) {
  const stamp = (doc, table, pgId) => ({
    ...doc,
    orgId, // defense-in-depth stamp (TenantRepo.stamp parity)
    _migratedFrom: 'pg', // reversibility marker
    _pgId: pgId,
  });

  return [
    // ---- Account → o_<org>_accounts (MongoAccountsRepo / AccountDoc) -----------
    {
      table: 'Account',
      coll: 'accounts',
      // Prisma model "Account" (schema.prisma). Quoted identifiers: Postgres folds
      // unquoted names to lowercase, but Prisma creates PascalCase tables/columns.
      sql: `SELECT "id","name","subscriptionId","tenantId","subscriptionName","source",
                   "spClientId","spSecretEnc","spCertEnc","secretExpiresAt","isDefault","createdAt"
            FROM "Account"`,
      toDoc: (r) =>
        stamp(
          {
            _id: detId('Account', r.id),
            name: r.name,
            subscriptionId: r.subscriptionId,
            // FIELD RENAME: Prisma Account.tenantId → Mongo AccountDoc.azureTenantId
            // (org-store repo renamed it to disambiguate the AZURE tenant from the
            // multi-tenant ORG). Documented in the inventory.
            azureTenantId: r.tenantId,
            // ENUM REMAP (disclosed): legacy CredentialSource {cli, sp} → mt
            // {wif, sp-cert, sp-secret}. `cli` has NO multi-tenant meaning (host
            // identity is meaningless per-org — mt-accounts.service.ts:33) → we map
            // it to 'sp-secret' as the neutral secret-bearing shape ONLY IF a
            // secret/cert exists; a `cli` row with NO secret is FLAGGED (see below)
            // because it cannot authenticate multi-tenant and needs an owner re-key.
            source: r.source === 'sp' ? (r.spCertEnc ? 'sp-cert' : 'sp-secret') : r.spCertEnc ? 'sp-cert' : r.spSecretEnc ? 'sp-secret' : 'wif',
            spClientId: r.spClientId ?? undefined,
            spSecretEnc: r.spSecretEnc ?? undefined,
            spCertEnc: r.spCertEnc ?? undefined,
            // mt AccountDoc requires spOrgNonce (stamped into the Azure spotOrg tag,
            // design §5). Legacy rows have none → mint one now so the migrated
            // account is usable by the mt reconcile gate.
            spOrgNonce: 'n' + cryptoRandomHex(12),
            secretExpiresAt: r.secretExpiresAt ?? null,
            isDefault: !!r.isDefault,
            createdAt: r.createdAt,
          },
          'Account',
          r.id,
        ),
      // A `cli`-source account with no stored secret/cert can't auth multi-tenant.
      // Not a row-count blocker (it still migrates), but a DISCLOSED data-quality
      // warning the owner must resolve (re-key as sp/wif) before that account works.
      warnRow: (r) => (r.source === 'cli' && !r.spSecretEnc && !r.spCertEnc ? `Account ${r.id} (${r.name}) was 'cli' source with no secret → migrated as 'wif' placeholder; owner must attach a credential` : null),
    },

    // ---- VmCache → o_<org>_vms (MongoVmsRepo / VmDoc) -------------------------
    {
      table: 'VmCache',
      coll: 'vms',
      sql: `SELECT "id","accountId","azureId","name","resourceGroup","region","size","priority",
                   "maxPrice","evictionPolicy","powerState","desiredState","project","tagsJson",
                   "manualOverride","manualOverrideUntil","spotStartFailures","lastStartError",
                   "evictedAt","lastAction","lastActionAt","quarantinedAt","lastSeenAt",
                   "osDiskSku","osDiskGiB","dataDiskGiB","hasStaticIp"
            FROM "VmCache"`,
      toDoc: (r) =>
        stamp(
          {
            _id: detId('VmCache', r.id),
            // accountId points at the SAME legacy pg Account id; remap it to the
            // migrated account _id so the FK stays intact in Mongo.
            accountId: detId('Account', r.accountId),
            azureId: r.azureId,
            name: r.name,
            resourceGroup: r.resourceGroup,
            region: r.region,
            size: r.size,
            priority: r.priority,
            maxPrice: r.maxPrice ?? null,
            evictionPolicy: r.evictionPolicy ?? null,
            powerState: r.powerState,
            desiredState: r.desiredState ?? null,
            project: r.project ?? null,
            tagsJson: r.tagsJson ?? null,
            // NOTE: mt VmDoc keeps override intent in AZURE TAGS, not the mirror
            // (design decision: the worker reads override tags, never writes intent).
            // Legacy manualOverride/Until are preserved into tagsJson-adjacent fields
            // is NOT done — instead they ride along verbatim so nothing is lost; the
            // mt worker ignores them (they are re-derived from tags). Kept for audit.
            manualOverride: r.manualOverride ?? undefined,
            manualOverrideUntil: r.manualOverrideUntil ?? undefined,
            spotStartFailures: r.spotStartFailures ?? 0,
            lastStartError: r.lastStartError ?? null,
            evictedAt: r.evictedAt ?? null,
            lastAction: r.lastAction ?? null,
            lastActionAt: r.lastActionAt ?? null,
            quarantinedAt: r.quarantinedAt ?? null,
            lastSeenAt: r.lastSeenAt,
            // storage/network cost metadata: legacy has osDiskSku/GiB/dataDiskGiB/hasStaticIp.
            // mt VmDoc adds storageSyncedAt as the authoritative "synced" flag — set it
            // iff the legacy row had any storage metadata, else leave null (not synced).
            osDiskSku: r.osDiskSku ?? null,
            osDiskGiB: r.osDiskGiB ?? null,
            dataDiskGiB: r.dataDiskGiB ?? null,
            hasStaticIp: r.hasStaticIp ?? null,
            storageSyncedAt: r.osDiskSku || r.osDiskGiB || r.dataDiskGiB || r.hasStaticIp != null ? r.lastSeenAt : null,
          },
          'VmCache',
          r.id,
        ),
    },

    // ---- AuditEvent → o_<org>_audit (MongoAuditRepo / AuditDoc) ---------------
    {
      table: 'AuditEvent',
      coll: 'audit',
      sql: `SELECT "id","vmId","azureId","actor","action","detail","createdAt" FROM "AuditEvent"`,
      toDoc: (r) =>
        stamp(
          {
            _id: detId('AuditEvent', r.id),
            // FIELD RENAME + SEMANTIC SHIFT (disclosed): legacy `actor` is a display
            // string ("user:ali" | "system:backstop"); mt AuditDoc uses `actorUserId`
            // (a user id). We carry the legacy actor string verbatim into actorUserId
            // (best-effort — the id form is unknown for old rows); the raw value is
            // preserved so the history is never lost. Owner may re-key later.
            actorUserId: r.actor,
            action: r.action,
            detail: r.detail ?? undefined,
            // legacy AuditEvent.azureId → mt AuditDoc.vmAzureId (the VM the event is about)
            vmAzureId: r.azureId ?? undefined,
            createdAt: r.createdAt,
          },
          'AuditEvent',
          r.id,
        ),
    },

    // ---- CostSnapshot → o_<org>_cost (MongoCostRepo / CostDoc) -----------------
    {
      table: 'CostSnapshot',
      coll: 'cost',
      sql: `SELECT "id","azureId","scope","monthKey","liveEstimate","billedActual","currency","asOf"
            FROM "CostSnapshot"`,
      toDoc: (r) =>
        stamp(
          {
            _id: detId('CostSnapshot', r.id),
            azureId: r.azureId ?? null, // null => account/org rollup (same semantics)
            scope: r.scope,
            monthKey: r.monthKey,
            // Prisma Decimal → JS number (mt CostDoc uses number). pg returns Decimal
            // as a string; coerce. A NaN would be a data error → guarded below.
            liveEstimate: numOrThrow(r.liveEstimate, `CostSnapshot ${r.id} liveEstimate`),
            billedActual: r.billedActual == null ? null : numOrThrow(r.billedActual, `CostSnapshot ${r.id} billedActual`),
            currency: r.currency,
            asOf: r.asOf,
          },
          'CostSnapshot',
          r.id,
        ),
    },

    // ---- Budget → o_<org>_budget (MongoBudgetRepo / BudgetDoc) -----------------
    {
      table: 'Budget',
      coll: 'budget',
      sql: `SELECT "id","scope","target","currency","thresholdPct" FROM "Budget"`,
      toDoc: (r) =>
        stamp(
          {
            // mt BudgetDoc uses _id == scope (one doc per scope). We honor that so
            // the mt repo's getByScope(_id) works. Reversibility marker still rides.
            _id: r.scope,
            scope: r.scope,
            target: numOrThrow(r.target, `Budget ${r.id} target`),
            thresholdPct: r.thresholdPct,
            currency: r.currency,
          },
          'Budget',
          r.id,
        ),
    },
  ];
}

function numOrThrow(v, what) {
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isFinite(n)) throw new Error(`non-numeric value for ${what}: ${JSON.stringify(v)}`);
  return n;
}
function cryptoRandomHex(bytes) {
  return randomBytes(bytes).toString('hex');
}

// =============================================================================
// ORG RESOLUTION — single-tenant data → the bootstrap org (disclosed decision)
// =============================================================================
async function resolveTargetOrg(mongoDb) {
  if (TARGET_ORG_ARG) {
    if (!SAFE_ORG_ID.test(TARGET_ORG_ARG)) throw new Error(`--org=${TARGET_ORG_ARG} is not a valid org id`);
    const exists = await mongoDb.collection('orgs').findOne({ _id: TARGET_ORG_ARG });
    if (!exists) throw new Error(`--org=${TARGET_ORG_ARG} not found in Mongo 'orgs' registry — create it first (onboard) or pass a real org id`);
    return { orgId: TARGET_ORG_ARG, how: 'explicit --org' };
  }
  const orgs = await mongoDb.collection('orgs').find({}).limit(2).toArray();
  if (orgs.length === 1) return { orgId: orgs[0]._id, how: `sole org in Mongo (${orgs[0].name ?? orgs[0]._id})` };
  if (orgs.length === 0) throw new Error(`no org exists in Mongo yet — onboard the bootstrap org first, then pass --org=<id>`);
  throw new Error(`>1 org exists (${orgs.length}+); refusing to GUESS which owns the single-tenant legacy data — pass --org=<id> explicitly`);
}

// =============================================================================
// MAIN
// =============================================================================
async function main() {
  section(`L5 Postgres → Mongo migration  [MODE=${MODE}]`);
  if (MODE === 'dry-run') log('DRY-RUN: reads + counts only, writes NOTHING. Pass --commit to write (⛔ GATE-D).');
  if (MODE === 'commit') log('⛔ COMMIT MODE: this WRITES to Mongo. This is GATE-D (owner-run). Point it only at a DB you intend to migrate.');
  if (MODE === 'rollback') log('ROLLBACK MODE: deletes docs marked { _migratedFrom: "pg" } for the target org. Source Postgres untouched.');

  if (!DATABASE_URL) throw new Error('DATABASE_URL (source Postgres) is required');
  if (!MONGO_URI) throw new Error('MONGO_URI (destination Mongo) is required');

  const pg = new PgClient({ connectionString: DATABASE_URL });
  const mongo = new MongoClient(MONGO_URI);
  await pg.connect();
  await mongo.connect();
  const mongoDb = mongo.db(MONGO_DB);

  let hadMismatch = false;
  try {
    const { orgId, how } = await resolveTargetOrg(mongoDb);
    log(`Target bootstrap org: ${orgId}  (${how})`);
    const tables = buildTableMap(orgId);

    // ---- ROLLBACK -----------------------------------------------------------
    if (MODE === 'rollback') {
      for (const t of tables) {
        const coll = mongoDb.collection(tenantCollectionName(orgId, t.coll));
        const { deletedCount } = await coll.deleteMany({ _migratedFrom: 'pg' });
        log(`  rollback ${t.table.padEnd(12)} → ${t.coll.padEnd(9)} deleted ${deletedCount} migrated doc(s)`);
      }
      log('\nRollback complete. Re-run without --rollback to re-import.');
      return;
    }

    // ---- DRY-RUN / COMMIT ---------------------------------------------------
    section('Per-table plan');
    log('| table        | src rows | dest docs (after) | action  |');
    log('|--------------|----------|-------------------|---------|');
    const warnings = [];
    for (const t of tables) {
      const { rows } = await pg.query(t.sql);
      const srcCount = rows.length;
      const docs = rows.map((r) => {
        const doc = t.toDoc(r);
        if (t.warnRow) {
          const w = t.warnRow(r);
          if (w) warnings.push(w);
        }
        return doc;
      });
      const collName = tenantCollectionName(orgId, t.coll);
      const coll = mongoDb.collection(collName);

      if (MODE === 'commit') {
        // Idempotent upsert by deterministic _id. bulkWrite for throughput; ordered:false
        // so one bad row doesn't abort the batch (it surfaces in the count check instead).
        if (docs.length > 0) {
          const ops = docs.map((d) => ({ replaceOne: { filter: { _id: d._id }, replacement: d, upsert: true } }));
          await coll.bulkWrite(ops, { ordered: false });
        }
        // COUNT-VALIDATE: docs written by THIS migration (marked _migratedFrom:'pg').
        const destCount = await coll.countDocuments({ _migratedFrom: 'pg' });
        const ok = destCount === srcCount;
        hadMismatch = hadMismatch || !ok;
        log(`| ${t.table.padEnd(12)} | ${String(srcCount).padStart(8)} | ${String(destCount).padStart(17)} | ${ok ? 'OK' : 'MISMATCH!'} |`);
      } else {
        // DRY-RUN: report projected counts; write nothing.
        log(`| ${t.table.padEnd(12)} | ${String(srcCount).padStart(8)} | ${String(docs.length).padStart(17)} | dry-run |`);
      }
    }

    if (warnings.length) {
      section('Data-quality warnings (disclosed — not row-count blockers)');
      for (const w of warnings) log(`  ⚠ ${w}`);
    }

    if (MODE === 'commit') {
      section('Count validation');
      if (hadMismatch) {
        log('✗ COUNT MISMATCH on one or more tables — the migration is INCOMPLETE.');
        log('  The written docs are marked { _migratedFrom: "pg" }; reverse with --rollback and investigate.');
        process.exitCode = 2;
      } else {
        log('✓ every table: source pg rows === destination mongo docs. Migration validated.');
      }
    } else {
      log('\nDry-run complete. Nothing written. Re-run with --commit (⛔ GATE-D, owner) to migrate.');
    }
  } finally {
    await pg.end();
    await mongo.close();
  }
}

main().catch((err) => {
  console.error(`\n✗ migration aborted: ${err.message}`);
  process.exitCode = 1;
});
