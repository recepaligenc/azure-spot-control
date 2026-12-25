/**
 * GATE — outside names live in one place, and "managed by the app" alone permits nothing (OSS-P2-005 wave 4a, W4a-10).
 *
 * 1. A name of either generation that is typed directly into other code would be right for one kind of connection and
 *    silently wrong for the other. Every file that may still hold a generation-1 name is listed with its reason.
 * 2. `managedByApp`, `markedGeneration` and `generationOfManagedValue` answer "does the app manage this?", not "whose is
 *    it?". The callers were reviewed one by one; a new caller has to be reviewed and added here.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

const REPO = join(__dirname, '..', '..', '..', '..');
const SKIP = new Set(['node_modules', 'dist', 'bin', 'obj', '__screens__', 'test', 'tests']);
const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
  const p = join(dir, e.name);
  if (e.isDirectory()) return SKIP.has(e.name) ? [] : walk(p);
  return /\.(ts|tsx|mjs|cs|sh)$/.test(e.name) && !/\.(spec|test)\.(ts|tsx|mjs)$/.test(e.name) ? [p] : [];
});
const codeOnly = (src: string): string => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '$1').replace(/^\s*#.*$/gm, '')
  .split('\n').filter((line) => !/^\s*(\*|\/\*|\/\/)/.test(line)).join('\n');
const files = ['packages', 'services/aws-adapter/src', 'provision'].flatMap((d) => walk(join(REPO, d)))
  .map((p) => ({ path: relative(REPO, p).split('\\').join('/'), code: codeOnly(readFileSync(p, 'utf8')) }));

const OLD_NAME = new RegExp([
  'spot-gatekeeper', 'Spot Gatekeeper', 'spotOrg(?!Nonce|Matches|-removed)\\b', 'spotCreateId', 'spotCreatedBy', 'spot_org', 'spotctl(?:Subscription|RefundType|Tier)', // rename-keep: old names this gate looks for
  '_spot-(?:re)?verify', 'spot-verify=', 'spot-(?:inventory|control|schedule|billing)-', 'spot-inv-', 'spotInventory', 'spot-vnet', 'x-spot-secret',
  '[\'"]spot-(?:vm|disk)[\'"]', 'spotctl-(?!dev)',
].join('|'));

/** Every file that may still hold a generation-1 name in code, and why. */
const ALLOWED: Record<string, string> = {
  'packages/api/src/azure/ownership-names.ts': 'the names module',
  'services/aws-adapter/src/AwsAdapter/Aws/OwnershipNames.cs': "the adapter's copy, compared by ownership-names.spec.ts",
  'packages/api/src/azure/vm-tags.ts': 'property names of the generation-1 constants, read from the module',
  'packages/api/src/azure/spot-org-gate.ts': "'spotOrg' is an internal answer meaning \"the owner tag\"",
  'packages/api/src/azure/azure-compute.service.ts': 'the same internal answer, and two refusal texts',
  'packages/api/src/billing/stripe-mapping.ts': 'the one reader of both Stripe label sets',
  'packages/api/src/mt-events/ingest-auth.ts': 'both header names stay accepted',
  'packages/api/src/mt-events/ingest-delivery-log.ts': 'both header names are recorded as present or absent',
  'packages/api/src/org/mt-domains/challenge.ts': 'the one table of DNS names',
  'packages/api/src/org/mt-onboarding/express-role-definition.ts': 'frozen texts of earlier role versions',
  'packages/api/src/org/mt-observability/classify-drift.ts': 'words shown to a person',
  'packages/api/src/org/mt-finance/mt-finance.module.ts': 'words shown to a person',
  'packages/api/src/providers/gcp/__fixtures__/gcp-events.ts': 'a recorded provider event',
  'packages/contracts/src/cloud-connections.ts': 'the type names the owner key of both generations',
  'packages/contracts/src/connection-names.ts': 'how the screens spell both name sets, compared by ownership-names.spec.ts',
  'packages/web/src/components/SaasEventSources.tsx': 'the delivery header a customer types; both names stay accepted',
  'packages/web/src/components/SaasPlatform.tsx': 'says that the old Stripe label is still understood',
  'packages/web-mock/src/event-sources.ts': 'demo data of generation-1 connections',
  'packages/web-mock/src/express-grant.ts': 'demo data of generation-1 connections',
  'packages/web-mock/src/handlers.ts': 'demo data of generation-1 connections',
  'provision/create-vm.sh': 'a machine made by hand gets the generation-1 mark, which stays valid',
};

it('the search really reads the code', () => {
  expect(files.length).toBeGreaterThan(500);
  expect(OLD_NAME.test(files.find((f) => f.path.endsWith('azure/ownership-names.ts'))!.code)).toBe(true);
});

it('no other file holds a generation-1 name, and no allowance is left over', () => {
  expect(files.filter((f) => OLD_NAME.test(f.code)).map((f) => f.path).sort()).toEqual(Object.keys(ALLOWED).sort());
});

it('the callers that ask only "is it managed?" are exactly the reviewed ones', () => {
  const REVIEWED: Record<string, number> = {
    'azure/azure-compute.service.ts managedByApp': 3,
    'azure/azure-compute.service.ts generationOfManagedValue': 1,
    'azure/azure-disk.service.ts markedGeneration': 1,
    'azure/azure-network.service.ts managedByApp': 3,
    'azure/creation-provenance.ts managedByApp': 1,
    'azure/creation-provenance.ts markedGeneration': 1,
    'mt-events/mt-events.service.ts generationOfManagedValue': 1,
    'providers/aws/aws-inventory.ts generationOfManagedValue': 1,
    'providers/aws/aws-power-control.ts generationOfManagedValue': 1,
    'providers/gcp/gcp-inventory.ts managedByApp': 1,
  };
  const DEFINED = ['packages/api/src/azure/spot-org-gate.ts', 'packages/api/src/azure/ownership-names.ts'];
  const found: Record<string, number> = {};
  for (const f of files.filter((x) => !DEFINED.includes(x.path))) {
    for (const m of f.code.matchAll(/\b(managedByApp|markedGeneration|generationOfManagedValue)\(/g)) {
      const key = `${f.path.replace('packages/api/src/', '')} ${m[1]}`;
      found[key] = (found[key] ?? 0) + 1;
    }
  }
  expect(found).toEqual(REVIEWED);
});
