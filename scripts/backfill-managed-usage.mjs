#!/usr/bin/env node
/** Preserve positive historical evidence only. Default: dry-run. Absence of evidence NEVER clears a hold. */
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import process from 'node:process';

export function parseOptions(args, env) {
  const allowed = new Set(['--apply', '--confirm-db']);
  let apply = false; let confirm;
  for (let i = 0; i < args.length; i++) {
    if (!allowed.has(args[i])) throw new Error(`Unknown option: ${args[i]}`);
    if (args[i] === '--apply') apply = true;
    else { confirm = args[++i]; if (!confirm) throw new Error('--confirm-db needs an exact database name'); }
  }
  if (!env.MONGO_URI || !env.MONGO_DB) throw new Error('Explicit MONGO_URI and MONGO_DB are required');
  if (apply && confirm !== env.MONGO_DB) throw new Error('--apply requires --confirm-db matching MONGO_DB exactly');
  return { apply, uri: env.MONGO_URI, db: env.MONGO_DB };
}

export function classifyEvidence({ everManaged = false, managed = 0, pending = 0, unknown = 0, history = 'unknown' }) {
  if (everManaged || managed > 0) return 'used';
  if (pending > 0) return 'pending';
  if (unknown > 0 || history !== 'verified-unused') return 'unknown';
  return 'unused';
}

/** Parent links include suspended children. Reject malformed trees rather than silently omitting history. */
export function subtreeIds(allOrgs, rootId) {
  const byId = new Map(allOrgs.map((o) => [o._id, o]));
  const members = [];
  for (const org of allOrgs) {
    let node = org; const seen = new Set();
    while (node) {
      if (seen.has(node._id)) throw new Error('Organization tree contains a cycle');
      seen.add(node._id);
      if (node._id === rootId) { members.push(org._id); break; }
      if (node.parentId == null) break;
      node = byId.get(node.parentId);
      if (!node) throw new Error('Organization tree references a missing parent');
    }
  }
  return members;
}

export async function main(args = process.argv.slice(2), env = process.env) {
  const opts = parseOptions(args, env);
  const require = createRequire(import.meta.url);
  // Use the exact deployed action vocabulary and tenant naming contract; build the API before invoking.
  const { MANAGED_USAGE_ACTIONS, OBSERVE_ACTIONS } = require('../packages/api/dist/api/src/billing/billing-admission.service.js');
  const { tenantCollectionName } = require('../packages/api/dist/api/src/org/org-store.js');
  if (!MANAGED_USAGE_ACTIONS?.length || !OBSERVE_ACTIONS?.length) throw new Error('API build is stale; rebuild before backfill');
  const { MongoClient } = require('mongodb');
  const client = new MongoClient(opts.uri);
  await client.connect();
  try {
    const db = client.db(opts.db);
    const allOrgs = await db.collection('orgs').find({}).toArray();
    const roots = allOrgs.filter((o) => o.parentId === null);
    const admissions = db.collection('billing_admission_roots');
    const inspect = async (rootId, session) => {
      const options = session ? { session } : {};
      const root = await admissions.findOne({ _id: rootId }, options);
      if (root && root.v !== 1) throw new Error('Unsupported billing admission version');
      let managed = 0; let pending = root?.pending?.length ?? 0; let unknown = 0;
      for (const orgId of subtreeIds(allOrgs, rootId)) {
        const vms = db.collection(tenantCollectionName(orgId, 'vms'));
        managed += await vms.countDocuments({ azureId: { $not: /^pending:/ } }, { ...options, limit: 1 });
        pending += await vms.countDocuments({ azureId: /^pending:/ }, { ...options, limit: 1 });
        const audit = db.collection(tenantCollectionName(orgId, 'audit'));
        const box = { vmAzureId: { $exists: true, $ne: null } };
        managed += await audit.countDocuments({ ...box, action: { $in: MANAGED_USAGE_ACTIONS } }, { ...options, limit: 1 });
        unknown += await audit.countDocuments({ ...box, action: { $nin: [...MANAGED_USAGE_ACTIONS, ...OBSERVE_ACTIONS] } }, { ...options, limit: 1 });
      }
      return { root, usage: classifyEvidence({ everManaged: root?.everManaged, managed, pending, unknown, history: root?.history }) };
    };
    const report = [];
    for (const org of roots) {
      if (!opts.apply) {
        const result = await inspect(org._id);
        report.push({ rootOrgId: org._id, usage: result.usage, changed: false });
        continue;
      }
      const session = client.startSession();
      try {
        await session.withTransaction(async () => {
          // The same root write as live admissions/cancel. No reset of pending/cancel/history on existing rows.
          await admissions.updateOne({ _id: org._id }, { $setOnInsert: {
            v: 1, version: 0, everManaged: false, history: 'unknown', pending: [], cancel: null, updatedAt: new Date(),
          } }, { upsert: true, session });
          await admissions.updateOne({ _id: org._id, v: 1 }, { $inc: { version: 1 } }, { session });
          const result = await inspect(org._id, session);
          if (result.usage === 'used') await admissions.updateOne({ _id: org._id, v: 1 }, { $set: {
            everManaged: true, updatedAt: new Date(), backfillEvidence: { source: 'managed-vm-or-audit', at: new Date() },
          } }, { session });
          // Assigned, not appended, inside retried transaction callbacks.
          const row = { rootOrgId: org._id, usage: result.usage, changed: result.usage === 'used' && !result.root?.everManaged };
          const at = report.findIndex((r) => r.rootOrgId === org._id);
          if (at < 0) report.push(row); else report[at] = row;
        });
      } finally { await session.endSession(); }
    }
    process.stdout.write(`${JSON.stringify({ mode: opts.apply ? 'apply' : 'dry-run', database: opts.db, roots: report }, null, 2)}\n`);
  } finally { await client.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; });
}
