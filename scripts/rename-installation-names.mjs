#!/usr/bin/env node
// Renames the names INSIDE one installation from the old product name to `idlezero` in every tracked text file
// (OSS-P2-005, wave 3; the table is section 3 of design/IDLEZERO-RENAME-WAVE3-PLAN.md).
//
//   node scripts/rename-installation-names.mjs            apply
//   node scripts/rename-installation-names.mjs --dry-run  report per rule: places, files, the distinct forms hit
//   node scripts/rename-installation-names.mjs --check    exit 1 when a rule still finds a place
//
// A line that carries the marker `rename-keep` is left alone: the few places that must still NAME an old form
// (removing an old header at the gateway, clearing an old cookie, carrying an old browser key over, refusing
// an old setting) say so on the line itself.
// Safe to run again: every rule matches only the old form. Each rule is an exact form with guards, never a
// general "replace spot": names on OUTSIDE systems keep the old word until wave 4 and must not be touched here
// (the cloud marks `spot-gatekeeper` and `spotOrg`, network rule names `spotctl-<purpose>-…`, Stripe labels
// `spotctl…`, the event-sender headers `x-spot-secret|signature|timestamp`, `spot` as the cloud word).
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';

// Historical records keep the old names (rule R5), and so do the two rename tools themselves.
const KEEP = ['process/', 'design/', '.agents/', 'docs/reviews/', 'PLAN.md', 'STATUS.md', 'yarn.lock',
  'scripts/rename-installation-names.mjs', 'scripts/rename-package-scope.mjs', 'scripts/idlezero-move/',
  // the one table of old browser keys that are carried over at app start, and its test
  'packages/web/src/lib/legacyStorage.ts', 'packages/web/src/lib/legacyStorage.test.ts',
  // the one list of settings that were renamed and now stop a start, and its test
  'packages/vault-boot/src/retired-settings.ts', 'packages/vault-boot/src/retired-settings.spec.ts',
  // the one list of cookies from before the rename that are removed at sign-in and sign-out, and its test
  'packages/vault-boot/src/retired-cookies.ts', 'packages/vault-boot/src/retired-cookies.spec.ts'];

const W = 'A-Za-z0-9_'; // a name character
/** [id, pattern, replacement]. Order matters only where one form contains another (longer first). */
const RULES = [
  // 4 — Docker project, the names derived from it, the broker's host name and label
  ['docker-project', new RegExp(`(?:(?<=:-)|(?<![${W}/.-]))azure-spot-control(?!-public|-release-work|[A-Za-z0-9.])`, 'g'), 'idlezero'],
  ['broker-host', /spot-event-broker/g, 'idlezero-event-broker'],
  ['broker-label', /io\.spot\.purpose/g, 'io.idlezero.purpose'],
  // 5 — database: users, role, test databases, the default name
  ['db-users', new RegExp(`(?<![${W}.-])spot_(root|api|gateway)(?![${W}])`, 'g'), 'idlezero_$1'],
  ['db-role', /spotGatewayRole/g, 'idlezeroGatewayRole'],
  ['db-test-names', new RegExp(`(?:(?<=:-)|(?<![${W}.-]))spotctl_(test|e2e_|mt_test)`, 'g'), 'idlezero_$1'],
  ['db-default-in-compose', /(?<=:-)spotctl(?![A-Za-z0-9_.-])/g, 'idlezero'],
  ['db-default', new RegExp(`(?<![${W}.-])spotctl(?![${W}.$<-])`, 'g'), 'idlezero'],
  // 6 — secret store paths, policies, roles, credential files; the image names of the pipeline, the sign-in
  // client `spot-gateway` and the issuer and audience of the internal context token share these forms.
  ['vault-names', new RegExp(`(?<![${W}@-])spot-(gateway-context|context-public|keycloak|aws-adapter|assistant-bridge|mongo|vault-keys|keys-init)(?![${W}])`, 'g'), 'idlezero-$1'],
  // not the identity-federation names in customers' clouds (`…/providers/spot-oidc`, audience `spot-oidc:<id>`): wave 4
  ['vault-oidc', new RegExp(`(?<![${W}@-]|providers/)spot-oidc(?![${W}:])`, 'g'), 'idlezero-oidc'],
  ['vault-token-files', /spot-(api|gateway)-token\.txt/g, 'idlezero-$1-token.txt'],
  ['vault-names-put-together', /spot-(\$\{mode\})/g, 'idlezero-$1'],
  ['context-token-type', /spot-internal-context\+jwt/g, 'idlezero-internal-context+jwt'],
  // not the aliases on the shared proxy network (`spot-web:6200`, `http://spot-gateway:6210`, `aliases: […]`), which
  // the proxy in front of an installation is configured with, and not saved image tags (`spot-api:pre-…`)
  ['vault-client-and-image-names', new RegExp(`(?<![${W}@-]|://)spot-(api|gateway|web)(?![${W}]|:[0-9]|:pre-)`, 'g'), 'idlezero-$1',
    ['docker-compose.dev.yml', 'docker-compose.override.yml', 'packages/web/nginx.conf']],
  // 7 — browser: cookies and storage keys
  ['cookies-and-keys', new RegExp(`(?:(?<=__Host-)|(?<![${W}.-]))spot\\.(gw\\.sid|gw\\.csrf|sid|csrf|navRail|debug)(?![${W}])`, 'g'), 'idlezero.$1'],
  ['cookie-in-a-pattern', /spot\\\.(gw\\\.sid|gw\\\.csrf|sid|csrf)/g, 'idlezero\\.$1'],
  ['storage-keys', /spotctl\.(create|templates)\./g, 'idlezero.$1.'],
  // 8 — headers between the product's own parts (the three event-sender headers are wave 4)
  ['internal-headers', /x-spot-(internal|org)(?![A-Za-z0-9_])/gi, (m, p1) => (m.startsWith('X') ? 'X-Idlezero-' : 'x-idlezero-') + p1],
  // 9 — the three live gates (the cloud-word settings SPOT_FALLBACK_…, SPOT_PLACEMENT_…, SPOT_DISCOVERY_… stay)
  ['live-gates', /(?<![A-Za-z0-9_])SPOT_ALLOW_LIVE_/g, 'IDLEZERO_ALLOW_LIVE_'],
  // 10 — messages
  ['topic', /spot\.domain-events\.v1/g, 'idlezero.domain-events.v1'],
  ['reader-group', /spot\.m6\./g, 'idlezero.m6.'],
  ['kafka-clients', /spot-(domain-outbox|m6-domain-projection)/g, 'idlezero-$1'],
  // 11 — sign-in server
  ['realm-path', /realms\/spot(?![A-Za-z0-9_-])/g, 'realms/idlezero'],
  ['realm-files', /realm-spot(?![A-Za-z0-9_])/g, 'realm-idlezero'],
  ['theme-css', /(?<![A-Za-z0-9_.-])spot\.css/g, 'idlezero.css'],
  ['theme-folder', /theme(s?)\/spot(?![A-Za-z0-9_-])/g, 'theme$1/idlezero'],
  ['realm-and-theme-in-json', /("(?:realm|loginTheme)":\s*")spot(")/g, '$1idlezero$2'],
  ['realm-default', /(KC_REALM \?\? ')spot(')/g, '$1idlezero$2'],
  ['realm-in-words', /realm `spot`/g, 'realm `idlezero`'],
  // 15 — short-lived signed strings
  ['possession-prefix', /spotctl-possession-v1/g, 'idlezero-possession-v1'],
  ['possession-file', /spotctl-challenge/g, 'idlezero-challenge'],
  ['possession-namespace', /azure-spot-vm\/key-possession\/v1/g, 'idlezero/key-possession/v1'],
  ['possession-namespace-in-a-pattern', /azure-spot-vm\\\/key-possession\\\/v1/g, 'idlezero\\/key-possession\\/v1'],
];

const mode = process.argv.includes('--check') ? 'check' : process.argv.includes('--dry-run') ? 'dry' : 'apply';
const files = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8', maxBuffer: 1 << 28 }).split('\0')
  .filter((f) => f && !KEEP.some((k) => (k.endsWith('/') ? f.startsWith(k) : f === k)));

const stats = new Map(RULES.map(([id]) => [id, { places: 0, files: new Set(), forms: new Map() }]));
let changedFiles = 0;
for (const file of files) {
  let text;
  try { text = readFileSync(file, 'utf8'); } catch { continue; }
  if (text.includes('\u0000')) continue; // binary
  const lines = text.split('\n');
  for (const [id, pattern, replacement, skipFiles] of RULES) {
    if (skipFiles?.includes(file)) continue;
    const st = stats.get(id);
    for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].includes('rename-keep')) continue;
    lines[i] = lines[i].replace(pattern, (...args) => {
      const m = args[0];
      const offset = args[args.length - 2];
      const whole = args[args.length - 1];
      st.places += 1;
      st.files.add(file);
      if (mode === 'dry') {
        // the surrounding "word", so a wrong hit is visible in the report
        let a = offset; let b = offset + m.length;
        while (a > 0 && /[A-Za-z0-9_.:@/$-]/.test(whole[a - 1])) a -= 1;
        while (b < whole.length && /[A-Za-z0-9_.:@/-]/.test(whole[b])) b += 1;
        const form = whole.slice(a, b).replace(/[0-9a-f]{8,}/g, '<hex>');
        st.forms.set(form, (st.forms.get(form) ?? 0) + 1);
      }
      if (typeof replacement === 'function') return replacement(...args);
      // $1…$9 are the rule's own groups (the match is not run a second time: guards look outside it)
      return replacement.replace(/\$([1-9])/g, (_, n) => args[Number(n)] ?? '');
    });
    }
  }
  const next = lines.join('\n');
  if (next !== text) {
    changedFiles += 1;
    if (mode === 'apply') writeFileSync(file, next);
  }
}

let total = 0;
for (const [id, st] of stats) {
  total += st.places;
  if (mode === 'dry') {
    console.log(`${id}: ${st.places} place(s) in ${st.files.size} file(s)`);
    for (const [form, n] of [...st.forms].sort((x, y) => y[1] - x[1])) console.log(`    ${String(n).padStart(4)}  ${form}`);
  } else if (st.places) {
    console.log(`${id}: ${st.places} place(s) in ${st.files.size} file(s)${mode === 'check' ? `, for example ${[...st.files][0]}` : ''}`);
  }
}
const verb = mode === 'apply' ? 'changed' : mode === 'check' ? 'still carry an old installation name' : 'would change';
console.log(`rename-installation-names: ${total} place(s) in ${changedFiles} file(s) ${verb}`);
if (mode === 'check' && total > 0) process.exit(1);
