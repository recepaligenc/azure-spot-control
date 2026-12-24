import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

/** Inspect all configured API/worker containers on each check; never stop/start a deployment. */
export function stoppedComposeWriters(project, expectedIds, services = ['api']) {
  if (!/^[A-Za-z0-9_-]+$/.test(project ?? '') || !expectedIds.length || expectedIds.some(id => !/^[a-f0-9]{64}$/.test(id))
    || !services.includes('api') || services.some(s => !/^[A-Za-z0-9_-]+$/.test(s))) throw new Error('explicit writer deployment inventory required');
  const docker = args => execFileSync('docker', args, { encoding: 'utf8', timeout: 15_000 }).trim();
  return { async assertStopped() {
    const actual = services.flatMap(service => docker(['ps', '-a', '--no-trunc', '-q', '--filter', `label=com.docker.compose.project=${project}`,
      '--filter', `label=com.docker.compose.service=${service}`]).split('\n').filter(Boolean));
    if (JSON.stringify([...actual].sort()) !== JSON.stringify([...expectedIds].sort())) throw new Error('writer deployment inventory changed');
    for (const id of actual) {
      const state = JSON.parse(docker(['inspect', '--format', '{{json .State}}', id]));
      if (state.Status !== 'exited' || state.Running || state.Restarting || state.Paused) throw new Error('all new writers must be stopped');
    }
  } };
}

async function main() {
  const args = new Set(process.argv.slice(2));
  if (args.has('--help')) {
    console.log('Usage: node scripts/ownership-rollback.mjs [--apply] [--force]\nDefault: claim dry-run; Mongo boot reconciles indexes. Requires OWNERSHIP_ROLLBACK_URI, OWNERSHIP_ROLLBACK_DB, OWNERSHIP_ROLLBACK_PROJECT, OWNERSHIP_ROLLBACK_WRITER_IDS (comma-separated full container IDs), OWNERSHIP_ROLLBACK_ACTOR and built API. OWNERSHIP_ROLLBACK_SERVICES defaults to api. Configure existing per-account Vault/crypto credentials through the normal secret environment. All new writers must already be stopped; this command never stops/starts containers or writes to Azure. --force permits current identity-bound read conversion of unfinished operations; unreadable/mismatched scope refuses. --apply writes private unresolved archive, audit and legacy claim conversion transactionally. A verified result permits the operator to start the pinned old image while retaining exclusive writer control.');
    return;
  }
  if ([...args].some(a => !['--apply', '--force'].includes(a))) throw new Error('unsupported option');
  const env = process.env;
  if (!env.OWNERSHIP_ROLLBACK_URI || !env.OWNERSHIP_ROLLBACK_DB || !env.OWNERSHIP_ROLLBACK_ACTOR) throw new Error('explicit rollback database and actor required');
  const writers = stoppedComposeWriters(env.OWNERSHIP_ROLLBACK_PROJECT, (env.OWNERSHIP_ROLLBACK_WRITER_IDS ?? '').split(',').filter(Boolean),
    (env.OWNERSHIP_ROLLBACK_SERVICES ?? 'api').split(','));
  await writers.assertStopped();
  const require = createRequire(import.meta.url);
  const load = file => require(`../packages/api/dist/api/src/${file}.js`);
  const { MongoService } = load('mongo/mongo.service');
  const { OrgStore } = load('org/org-store');
  const { MongoAuditRepo } = load('org/repos/audit.repo');
  const { MongoAccountsRepo } = load('org/repos/accounts.repo');
  const { CryptoService } = load('crypto/crypto.service');
  const { VaultClient } = load('secrets/vault-client.service');
  const { MtAzureCredentialFactory } = load('org/mt-reconcile/mt-azure-credential.factory');
  const { AzureComputeService } = load('azure/azure-compute.service');
  const { OwnershipRollback } = load('org/ownership/ownership-rollback');
  const { OwnershipRollbackObserver } = load('org/ownership/ownership-rollback-observer');
  // A standalone connection/repository composition, never AppModule, HTTP, or the reconcile scheduler.
  env.MONGO_URI = env.OWNERSHIP_ROLLBACK_URI; env.MONGO_DB = env.OWNERSHIP_ROLLBACK_DB;
  const mongo = new MongoService(); const vault = new VaultClient();
  try {
    await mongo.onModuleInit();
    const store = new OrgStore(mongo);
    const credentials = new MtAzureCredentialFactory(new CryptoService(), undefined, vault);
    const observer = new OwnershipRollbackObserver(mongo, new MongoAccountsRepo(store), credentials, new AzureComputeService());
    const command = new OwnershipRollback(mongo, new MongoAuditRepo(store), writers, claim => observer.read(claim));
    console.log(JSON.stringify(await command.run({ apply: args.has('--apply'), force: args.has('--force'), actor: env.OWNERSHIP_ROLLBACK_ACTOR })));
  } finally { vault.onModuleDestroy(); await mongo.onApplicationShutdown(); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch(() => {
  // Provider failures and private archives can contain credential-bearing material. Never print raw errors.
  console.error('Rollback refused or incomplete. Keep the old writer stopped; inspect private audit/archive with the operator.'); process.exitCode = 1;
});
