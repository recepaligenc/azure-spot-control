/**
 * GATE — the product must never obtain an Azure credential from the ambient environment (owner rule, 2026-07-27).
 *
 * THE RISK IT ENFORCES, stated once so a future reader does not have to take the rule on faith: an ambient CLI or
 * machine identity is STANDING and TENANT-AGNOSTIC. This platform is multi-tenant, so ONE such credential turns
 * "the platform was compromised" into "every customer's Azure subscription was reached" — through a single
 * identity, bypassing the per-tenant isolation the whole design rests on. The product's model is the opposite and
 * already in place: a per-account credential built from the account record, which can only reach that account.
 *
 * WHY A GATE AND NOT A PARAGRAPH. `DefaultAzureCredential` is a one-word convenience whose chain silently falls
 * back to the developer's `az login` session. Someone reaching for it is not being reckless — it is the obvious
 * thing to type, it works immediately on their laptop, and nothing would have told them. This session found three
 * separate rules that existed in prose while nothing enforced them; this one is too expensive to leave in that
 * state.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const API_SRC = join(__dirname, '..');
const REPO = join(__dirname, '..', '..', '..', '..');

/**
 * Credential types that read the AMBIENT environment rather than an account record.
 *
 * `DefaultAzureCredential` is the dangerous one precisely because it looks harmless: its chain includes the CLI
 * session, so it is the ambient path wearing a neutral name.
 */
const FORBIDDEN_CREDENTIALS = [
  'DefaultAzureCredential',
  'AzureCliCredential',
  'AzurePowerShellCredential',
  'AzureDeveloperCliCredential',
  'EnvironmentCredential',
  'ChainedTokenCredential',
];

/**
 * `ManagedIdentityCredential` is NOT on that list, and the distinction is the point rather than a carve-out.
 *
 * It resolves through IMDS to the identity of the HOST — which is the forbidden ambient class in a VENDOR-hosted
 * SaaS, and a legitimate, secretless per-customer identity in a deployment that runs ON the customer's own Azure.
 * The same API is both things depending on where the process runs, so a flat ban would forbid a correct topology
 * while a flat allow would permit the dangerous one.
 *
 * The enforceable rule is therefore about the GUARD, not the symbol: any file constructing it must also carry the
 * explicit, default-OFF opt-in. (The first version of this gate banned it outright and failed against code whose
 * own comment already made this argument — the code was right and the gate was blunt.)
 */
const OPT_IN_GUARDED = { symbol: 'ManagedIdentityCredential', guard: 'AZURE_ALLOW_UAMI' };

const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((e) => {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) return walk(p);
    return p.endsWith('.ts') ? [p] : [];
  });

/** Strip comments so the gate reacts to CODE, not to a doc block that names the forbidden thing to explain it. */
const codeOnly = (src: string): string =>
  src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

describe('no ambient Azure credential may enter the product', () => {
  const files = walk(API_SRC).filter((f) => !f.endsWith('no-ambient-credential.gate.spec.ts'));

  it.each(FORBIDDEN_CREDENTIALS)('%s appears nowhere in the api source', (forbidden) => {
    const offenders = files.filter((f) => new RegExp(`\\b${forbidden}\\b`).test(codeOnly(readFileSync(f, 'utf8'))));
    expect(offenders.map((f) => f.slice(API_SRC.length + 1))).toEqual([]);
  });

  it(`${OPT_IN_GUARDED.symbol} is only ever constructed behind its default-OFF opt-in`, () => {
    const users = files.filter((f) => new RegExp(`new ${OPT_IN_GUARDED.symbol}\\b`).test(codeOnly(readFileSync(f, 'utf8'))));
    for (const f of users) {
      // The guard must live in the SAME file as the construction — a check one module away is a check a refactor
      // can drop without anything noticing.
      expect(readFileSync(f, 'utf8')).toMatch(new RegExp(OPT_IN_GUARDED.guard));
    }
  });

  it('no container mounts ~/.azure — a mounted CLI profile is the same standing identity by another route', () => {
    const composes = readdirSync(REPO).filter((f) => /^docker-compose.*\.ya?ml$/.test(f));
    expect(composes.length).toBeGreaterThan(0); // a gate that found no files to check is not a gate
    const offenders = composes.filter((f) => /[~$][^\n]*\.azure|\/root\/\.azure/.test(readFileSync(join(REPO, f), 'utf8')));
    expect(offenders).toEqual([]);
  });

  it('the approved per-account credential types ARE used — the rule forbids ambient, it does not forbid Azure', () => {
    // Guard the guard: if the api stopped building credentials from account records entirely, every assertion above
    // would pass vacuously while the product had lost the very mechanism that makes the rule satisfiable.
    const src = readFileSync(join(API_SRC, 'azure', 'azure-credential.ts'), 'utf8');
    expect(src).toMatch(/ClientSecretCredential/);
    expect(src).toMatch(/ClientCertificateCredential/);
  });

  it('the scan actually reads the api source', () => {
    expect(files.length).toBeGreaterThan(100);
  });
});
