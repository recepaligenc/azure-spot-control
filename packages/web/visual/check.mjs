// Visual-regression harness (§4.1/§4.3) — the GEOMETRIC + render layer.
//
// Pixel-diff baselines are browser/OS-specific and flake across dev↔CI, so the
// automated, robust gate here is deterministic geometry: every key screen, at
// every viewport, must (a) actually render its content (no white-screen / error
// boundary) and (b) have NO horizontal overflow. Screenshots are also captured to
// visual/__screens__/ as artifacts for the manual vision audit (§4.4).
//
// Self-contained: starts its own VITE_MOCK dev server, drives system Chrome via
// playwright-core, tears down. Run: `yarn workspace @idlezero/web test:visual`.
//
// Captures run with BOUNDED CONCURRENCY (VISUAL_JOBS, default = min(6, cores)) — each
// (screen × viewport) is an independent browser context, so they parallelise cleanly. The cap
// is deliberate: unbounded Chrome contexts oversubscribe CPU and the per-step waits (loader 8s,
// nav 10s, settle 5s) then time out and false-FAIL, the same lesson learned in scripts/verify.sh.
import { chromium } from 'playwright-core';
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { availableParallelism } from 'node:os';
import { createRequire } from 'node:module';
import { screenLoaders } from './loader-guard.mjs';

const require = createRequire(import.meta.url);
const AXE_PATH = require.resolve('axe-core/axe.min.js'); // standalone engine — injected per page (works with playwright-core)
const CHROME = process.env.CHROME_BIN || '/usr/bin/google-chrome';
const PORT = Number(process.env.VISUAL_PORT || 5180);
const BASE = `http://localhost:${PORT}/`;
const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, '__screens__');
mkdirSync(OUT, { recursive: true });
// Concurrency cap: bounded so parallel Chrome contexts don't starve each other into wait-timeouts
// (see the header note). Default min(6, cores); VISUAL_JOBS overrides. A value of 1 restores the
// original fully-serial behaviour (CI-safe on a tiny runner). VALIDATED as a positive integer BEFORE
// anything runs: a bad value (e.g. NaN from a typo) would otherwise make Array.from({length:NaN})
// spawn ZERO workers → Promise.all([]) resolves → the run reports green having executed nothing
// (codex review 2026-07-24 — the same false-green class caught in scripts/verify.sh).
const JOBS_RAW = process.env.VISUAL_JOBS ?? String(Math.min(6, availableParallelism()));
const JOBS = Number(JOBS_RAW);
if (!Number.isInteger(JOBS) || JOBS < 1) {
  console.error(`✗ VISUAL_JOBS must be a positive integer (got '${JOBS_RAW}')`);
  process.exit(2);
}

// The multi-tenant SaaS shell IS the app now (cut-over L1, 2026-06-28 — SaaS-default, no `?saas=1`). The legacy
// single-tenant screens are no longer the default / not routable, so they are NOT audited here (retired in L4).
// In mock mode visibleNav shows EVERY admin screen — incl. the 3 COMING-SOON ones (connector/domains/platform-as-
// mock) — so the audit covers the full design surface. nav label === the per-screen <h1> (TITLES) === the content
// anchor in <main> (so the anchor reflects the CURRENT view: a failed nav stays on Boxes and the wait fails — the h1
// is not persistent chrome). The 'platform' console is platform-ROLE only (admin can't see it) → out of scope.
// Every screen has a POSITIVE content anchor (`ready`) so a crashed render can't pass.
// Since UI redesign wave 2 the home URL opens the Overview; screens of the boxes list (and a box clicked in it) open
// `/boxes` directly instead of relying on the home page.
/**
 * The sidebar lists SECTIONS since the UI redesign (wave 1, 2026-12): one list for Azure and AWS, no cloud switch. Each
 * screen is a TAB of its section (an AWS screen has its own tab beside the Azure one), a single-screen section has no
 * tab strip, and Notifications is the header bell. `nav` below names the screen by its TAB label (=== its <h1>), or by
 * the section label for a single-screen section; `openScreen` opens the section, then picks the tab. Mirror of
 * `SECTIONS` in src/components/SaasSidebar.tsx (labels, not ids — this harness drives the UI by what the user reads).
 */
const SECTION_OF_SCREEN = {
  'Overview': 'Overview',
  'All machines': 'Machines', 'Templates': 'Machines', 'Eviction & spot': 'Machines', 'Domains': 'Machines',
  'Existing machines': 'Existing machines',
  'New machine': 'New machine',
  'AWS tagged cost': 'Cost', 'Budgets': 'Cost', 'By account': 'Cost',
  'Accounts': 'Cloud accounts', 'Connector health': 'Cloud accounts', 'Permissions': 'Cloud accounts', 'Event sources': 'Cloud accounts',
  'Assistant': 'Assistant',
  'Settings & policies': 'Settings', 'Members & invites': 'Settings', 'Roles & RBAC': 'Settings', 'Subscription & seats': 'Settings',
  'Activity log': 'Settings', 'Platform console': 'Settings',
};
async function openScreen(page, label) {
  if (label === 'Notifications') {
    await page.getByRole('banner').getByRole('button', { name: 'Notifications', exact: true }).click();
    return;
  }
  // 'Section/Tab' names a tab whose label another section also uses (Cost's "Overview" vs the home Overview).
  const [explicitSection, explicitTab] = label.includes('/') ? label.split('/') : [null, null];
  if (explicitTab) label = explicitTab;
  const section = explicitSection ?? SECTION_OF_SCREEN[label];
  if (!section) throw new Error(`visual harness: no section known for screen '${label}' — add it to SECTION_OF_SCREEN`);
  await page.getByRole('navigation', { name: 'Primary' }).getByText(section, { exact: true }).first().click();
  // A section with one screen has no tab strip; otherwise pick the screen's tab (the first tab is already open).
  const tab = page.getByRole('tablist', { name: 'Section pages' }).getByRole('tab', { name: label, exact: true });
  if (await tab.count()) await tab.first().click();
}

const SAAS_SCREENS = [
  { name: 'saas-overview', url: BASE, nav: 'Overview', ready: 'Overview' },
  { name: 'saas-boxes', url: `${BASE}boxes`, nav: null, ready: 'All machines' },
  { name: 'saas-create', url: BASE, nav: 'New machine', ready: 'Your choices' },
  // UI redesign wave 6: the guided wizard opens first; the full form stays one click away.
  { name: 'saas-create-full-form', url: BASE, nav: 'New machine', navReady: 'Your choices', clickText: 'Choose a size directly', ready: 'Create box' },
  // UI-F-008: step 5 of the wizard — the wake address the create will map (the mock's default account has one verified domain).
  { name: 'saas-create-wake-address', url: BASE, nav: 'New machine', navReady: 'Your choices', clickText: 'Time and summary', ready: 'When its address is opened' },
  { name: 'saas-domains', url: BASE, nav: 'Domains', ready: 'Domains' },
  // UI-F-015: the add form open, and a verifying row with its DNS record shown (acme-eu.com is the seeded verifying domain)
  { name: 'saas-domains-add', url: BASE, nav: 'Domains', navReady: 'Domains', clickText: '＋ Add domain', ready: 'Cloud account' },
  { name: 'saas-domains-record', url: BASE, nav: 'Domains', navReady: 'Domains', clickText: 'Show DNS record', ready: '_idlezero-verify.acme-eu.com' },
  { name: 'saas-eviction', url: BASE, nav: 'Eviction & spot', ready: 'Eviction & spot' },
  { name: 'saas-governance', url: BASE, nav: 'Existing machines', ready: 'Refresh AWS data' },
  { name: 'saas-accounts', url: BASE, nav: 'Accounts', ready: 'Automation accounts' },
  { name: 'saas-events', url: BASE, nav: 'Event sources', ready: 'Event sources' },
  /**
   * The OAuth RETURN, which no nav click can reach — the customer arrives by a full page navigation from
   * Microsoft, so this screen is addressed by URL and its anchor is the card rather than an <h1>. `ready` is a
   * text lookup inside <main>, so a non-heading anchor is mechanically fine; it is called out because every other
   * row here anchors on the view's heading and a reader would otherwise assume that is a requirement.
   *
   * WHY IT IS AUDITED AT ALL (finding `express-return-banner-has-no-mock-representation`): until the mock gained
   * the single-attempt read, this shipped surface rendered its ERROR state in mock mode, so neither the switcher
   * nor this harness could see it — including the F06 handoff card, whose appearance, contrast and a11y were
   * therefore unaudited while its behaviour had six tests. The fragment carries the one-time token exactly as the
   * server sends it; the app strips it from the address bar on load, and the card renders from state.
   */
  { name: 'saas-express-return', url: `${BASE}accounts?attempt=ea-handoff-demo#handoff=demo-token-not-a-real-secret`, nav: null, keepUrl: true, ready: 'Give this link to an Azure administrator' },
  /**
   * The 2026-10-04 connect-remediation states, reachable only from a returning URL, so addressed the same way:
   * a half-done setup whose only way forward is "Finish setup", a setup whose Microsoft page was lost, and the
   * second administrator's page after Microsoft refused the sign-in (`?result=refused`). Seeded by
   * web-mock/src/express-remediation.ts.
   */
  { name: 'saas-express-finish-setup', url: `${BASE}accounts?attempt=ea-partial-demo`, nav: null, keepUrl: true, ready: 'Finish setup' },
  { name: 'saas-express-lost-link', url: `${BASE}accounts?attempt=ea-lost-link-demo`, nav: null, keepUrl: true, ready: 'was closed or lost' },
  { name: 'express-handoff-refused', url: `${BASE}express-handoff?result=refused`, nav: null, keepUrl: true, ready: 'Microsoft authorization was not accepted' },
  /**
   * GRANT-1 W5 (2026-10-08): the manifest-v2 review — grouped permission lines, providers, both warnings — with the
   * discovery advisory of a signer who may not register a provider (`provider-refused`), a setup another one
   * superseded, and the accounts-screen marks + the Create box reason under `express-upgrade` (web-mock scenarios.ts).
   */
  { name: 'saas-express-review', url: `${BASE}accounts?attempt=ea-review-demo`, nav: null, keepUrl: true, scenario: 'provider-refused', ready: 'Review the Azure permissions this connection grants' },
  { name: 'saas-express-superseded', url: `${BASE}accounts?attempt=ea-superseded-demo`, nav: null, keepUrl: true, ready: 'Already connected' },
  // 5W2-B2 (round 5): the same demo CONFIRMED — the grant saves an account, so the wizard reaches its access check and
  // shows the recorded provider results (`provider-refused`: Microsoft.Network's registration was refused).
  // R7W-B3 (round 7W): a signer who cannot create and assign roles — on the owner's review, and on the administrator's page
  // after its sign-in and discovery. Confirm is disabled with the reason written for whoever reads it.
  { name: 'saas-express-admin-required', url: `${BASE}accounts?attempt=ea-review-demo`, nav: null, keepUrl: true, scenario: 'admin-required', ready: 'cannot create and assign the required roles' },
  { name: 'express-handoff-admin-required', url: `${BASE}express-handoff`, nav: null, keepUrl: true, scenario: 'admin-required', clickText: 'Continue to Microsoft sign-in', thenButton: 'Read subscriptions', ready: 'cannot create and assign the required roles' },
  { name: 'saas-express-granted', url: `${BASE}accounts?attempt=ea-review-demo`, nav: null, keepUrl: true, scenario: 'provider-refused', clickText: 'Confirm and grant Azure access', ready: 'Azure resource providers' },
  { name: 'saas-express-taken-over', url: `${BASE}accounts?attempt=ea-taken-over-demo`, nav: null, keepUrl: true, ready: 'Another setup took over' },
  // UI redesign wave 7: the merged list with AWS connections (scenario-gated fixture) and the AWS-filtered address.
  { name: 'saas-accounts-aws', url: BASE, nav: 'Accounts', scenario: 'aws-accounts', ready: 'AWS accounts' },
  { name: 'saas-accounts-aws-filter', url: `${BASE}accounts?cloud=aws`, nav: null, ready: 'AWS accounts' },
  { name: 'saas-accounts-express-marks', url: BASE, nav: 'Accounts', scenario: 'express-upgrade', ready: 'Permissions need updating' },
  { name: 'saas-create-express-reason', url: BASE, nav: 'New machine', navReady: 'Your choices', clickText: 'Choose a size directly', scenario: 'express-upgrade', ready: 'Live create on this account' },
  { name: 'saas-connector', url: BASE, nav: 'Connector health', ready: 'Connector health' },
  { name: 'saas-permissions', url: BASE, nav: 'Permissions', ready: 'Permissions' },
  { name: 'saas-cost', url: BASE, nav: 'Cost/Overview', ready: 'Billed this month' },
  { name: 'saas-budgets', url: BASE, nav: 'Budgets', ready: 'Budgets' },
  { name: 'saas-aws-cost', url: BASE, nav: 'AWS tagged cost', scenario: 'aws-accounts', ready: 'AWS tagged cost' },
  { name: 'saas-financials', url: BASE, nav: 'By account', ready: 'Org total (this month, billed)' },
  { name: 'saas-members', url: BASE, nav: 'Members & invites', ready: 'Members & invites' },
  { name: 'saas-roles', url: BASE, nav: 'Roles & RBAC', ready: 'Roles & RBAC' },
  { name: 'saas-billing', url: BASE, nav: 'Subscription & seats', ready: 'Subscription & seats' },
  { name: 'saas-activity', url: BASE, nav: 'Activity log', ready: 'Activity log' },
  { name: 'saas-notifications', url: BASE, nav: 'Notifications', ready: 'Notifications' },
  { name: 'saas-settings', url: BASE, nav: 'Settings & policies', ready: 'Settings & policies' },
  // W1 2026-07-19: the SSH Keys tab via its ?tab=ssh deep link — the management surface is part of the gate.
  // The anchor is content of the SSH PANEL itself, not the screen title the policies tab also shows: with the shared
  // title, a broken SSH tab still passed (independent pass T-F6, 2026-09-24) — the "positive content anchor" rule above
  // means the anchor must be unique to the view being checked.
  { name: 'saas-settings-ssh', url: `${BASE}settings/ssh`, nav: null, ready: 'My keys' },
  // UI-P1-003 wave 8 — the read-only Assistant (approved Mock 2 `aiM2()`, `drawer()`, `set()` Asistan tab): the page with a
  // seeded chat open (its "Records read" list and an action button), its Events tab, the admin's Settings → Assistant tab,
  // and the drawer opened from a machine's "why" box (a non-modal side panel wide, a full-screen dialog at 390 px).
  { name: 'saas-assistant', url: BASE, nav: 'Assistant', navReady: 'New chat. What would you like to ask?', clickText: 'Why did spot-blocked not start?', ready: 'Records read (3)' },
  { name: 'saas-assistant-events', url: BASE, nav: 'Assistant', navReady: 'New chat. What would you like to ask?', clickText: 'Events', ready: 'Back after an eviction' },
  { name: 'saas-settings-assistant', url: `${BASE}settings/assistant`, nav: null, ready: 'What it may read' },
  { name: 'saas-assistant-drawer', url: `${BASE}boxes`, nav: null, clickText: 'spot-recovering', thenButton: 'Ask the assistant', portal: true, ready: 'Type your question or pick one' },
  /**
   * The PLATFORM console, as the host operator — a GLOBAL role with its own mock switch (web-mock roles.ts). It was
   * excluded as "platform-role-only" while the mock could not represent that role, and so nothing ever measured it:
   * the first axe run found five contrast failures in its refund panels and a sixth in its error alert (finding
   * `platform-console-outside-visual-gate`, 2026-09-22). Addressed by URL, with the switch set before any script runs.
   */
  { name: 'saas-platform', url: `${BASE}platform`, nav: null, keepUrl: true, platformAdmin: true, ready: 'Platform console' },
  // D18 — the abuse/fraud termination panel: the consequence line, the re-typed org name and the mandatory reason.
  // A destructive confirmation is exactly the surface worth photographing, and it is not on any first paint.
  // The interactive connection's readiness card — the surface built for `interactive-connection-has-no-permission-readiness`.
  // It only exists once a subscription is chosen, so the screen clicks into it; `capacity` shows the partial-discovery copy.
  { name: 'saas-accounts-interactive', url: BASE, nav: 'Accounts', navReady: 'Automation accounts', openMicrosoftSession: true, saveInteractiveSession: true, ready: 'What this connection has proven' },
  { name: 'saas-accounts-discovery-failed', url: BASE, nav: 'Accounts', navReady: 'Automation accounts', openMicrosoftSession: true, scenario: 'capacity', ready: 'failed request, not an empty account' },
  { name: 'saas-platform-terminate', url: `${BASE}platform`, nav: null, keepUrl: true, platformAdmin: true, portal: true, navReady: 'Platform console', clickText: 'Abuse', ready: 'Reason (audited — the only record of why)' },
  /**
   * THE UNHAPPY STATES, because the happy one is not where the colour lives (independent pass T-F1, 2026-09-24).
   * Every screen above ran under `mock.scenario = 'healthy'`, so the yellow / orange / green alerts this product uses
   * to say "capacity blocked", "over budget", "event source unhealthy" were NEVER rendered under axe — and the
   * contrast table excused those hues on the grounds that "the harness finds no failing pair". It could not have.
   */
  // UI redesign wave 3: the merged list opened by an old AWS machine-list link lands filtered to AWS.
  { name: 'saas-boxes-aws-filter', url: `${BASE}boxes?cloud=aws`, nav: null, ready: 'All machines' },
  { name: 'saas-boxes-capacity', url: `${BASE}boxes`, nav: null, scenario: 'capacity', ready: 'All machines' },
  { name: 'saas-cost-over-budget', url: BASE, nav: 'Cost/Overview', scenario: 'over-budget', ready: 'Billed this month' },
  { name: 'saas-events-error', url: BASE, nav: 'Event sources', scenario: 'error', ready: 'Event sources' },
  /**
   * THE BOX DETAIL SCREEN, which nothing here had ever opened (T-F1, 2026-09-24): the whole per-box surface — power,
   * schedule, idle, access, spot health, storage, keys, the dry-run, the Timeline — plus the light ORANGE "not free"
   * alert, one of the hues the contrast table had left out. Reached the way a person reaches it: from the Boxes list.
   * `spot-recovering` is the seeded box that is DOWN, so the alert renders.
   */
  { name: 'saas-box-detail', url: `${BASE}boxes`, nav: null, clickText: 'spot-recovering', ready: 'Why is it in this state?' },
  /**
   * THE OWNERSHIP OPERATION VIEW AND THE RE-ADOPT REFUSAL on the box page (design §13.13 AC12, §14.5; web-mock ownership.ts).
   * Each needs its scenario AND the click — the state is not on any first paint. The warm panels carry an Alert TITLE, so
   * they exercise the gating contrast check the way the other warm alerts do; the running panel is the blue tone.
   *  · running      — `spot-devbox-orion` holds a running release: the panel, with Stop untouched (the api does not gate power). The paused "Stop managing…" entry is also audited in the open-menu scenarios below, including keyboard navigation and unfiltered axe checks.
   *  · unconfirmed  — a release whose tag write has no answer: the panel says when the app re-checks (UTC).
   *  · unfinished   — the quarantined `spot-idle-web` holds an unfinished re-adopt: retry Re-adopt resumes it.
   *  · readopt-refused — Re-adopt on `spot-idle-web` under `drift-refused-other-owner`: the proof's words IN PLACE, still quarantined.
   *  · readopt-unconfirmed — Re-adopt under `drift-unknown-write`: the box stays quarantined, the panel AND the refusal appear.
   */
  // UI redesign wave 4: the box page's tabs and its folded Advanced operations, and a price-blocked box (its "why"
  // sentence + the header's fixing action).
  { name: 'saas-box-tab-data', url: `${BASE}boxes`, nav: null, clickText: 'spot-recovering', thenTab: 'Data and delete', ready: 'Disks and snapshots' },
  { name: 'saas-box-tab-clone', url: `${BASE}boxes`, nav: null, clickText: 'spot-recovering', thenTab: 'Clone', ready: 'Check before you clone' },
  { name: 'saas-box-tab-history', url: `${BASE}boxes`, nav: null, clickText: 'spot-recovering', thenTab: 'History', ready: 'Timeline' },
  { name: 'saas-box-advanced-ops', url: `${BASE}boxes`, nav: null, clickText: 'spot-devbox-orion', thenButton: 'Advanced operations', ready: 'Reimage' },
  { name: 'saas-box-price-blocked', url: `${BASE}boxes`, nav: null, clickText: 'spot-blocked', ready: 'Why is it in this state?' },
  { name: 'saas-box-tab-schedule', url: `${BASE}boxes`, nav: null, clickText: 'spot-recovering', thenTab: 'Schedule and sleep', ready: 'Idle auto-sleep' },
  // `ready` is the mode switch's own label: the card's old "auto-wakes" sentence left with the Mock 2 redesign and
  // this screen then timed out at every width (TEST-F-003, 2026-12-24).
  { name: 'saas-box-tab-access', url: `${BASE}boxes`, nav: null, clickText: 'spot-recovering', thenTab: 'Access', ready: 'Private (Bastion)' },
  { name: 'saas-box-tab-spot', url: `${BASE}boxes`, nav: null, clickText: 'spot-recovering', thenTab: 'Spot', ready: 'Stop causes' },
  // UI redesign wave 3: Azure + AWS machines in one list (scenario-gated AWS fixture: one connection read, one busy)
  { name: 'saas-boxes-aws-mixed', url: `${BASE}boxes`, nav: null, scenario: 'aws-machines', ready: 'build-01' },
  // UI redesign wave 4: the AWS machine detail in the Mock 2 layout (Overview + Schedule only; no Spot/Data/Clone for AWS)
  { name: 'saas-aws-detail', url: `${BASE}boxes`, nav: null, scenario: 'aws-machines', clickText: 'build-01', ready: 'Machine type: m6i.xlarge' },
  { name: 'saas-aws-detail-schedule', url: `${BASE}boxes`, nav: null, scenario: 'aws-machines', clickText: 'build-01', thenTab: 'Schedule', ready: 'AWS active hours' },
  { name: 'saas-box-ownership-running', url: `${BASE}boxes`, nav: null, scenario: 'ownership-running', clickText: 'spot-devbox-orion', ready: 'Ownership change in progress' },
  /**
   * THE BOX PAGE'S MANAGE MENU, OPEN (finding manage-menu-a11y, 2026-10-28). No screen opened it, so axe never saw the
   * dropdown's `role="menu"` children or the paused entry's reason text. `openMenu` clicks the trigger AFTER the viewport
   * is set (the dropdown is laid out at the width it is judged at) and `menuReady` is a menu entry that proves it opened.
   *  · saas-box-manage-menu         — the plain menu on a running box (all four groups, admin)
   *  · saas-box-manage-menu-paused  — `ownership-running`: "Stop managing…" is paused and carries the server's reason
   */
  { name: 'saas-box-manage-menu', url: `${BASE}boxes`, nav: null, clickText: 'spot-devbox-orion', ready: 'Why is it in this state?', openMenu: 'Manage ▾', menuReady: 'Change size…' },
  { name: 'saas-box-manage-menu-paused', url: `${BASE}boxes`, nav: null, scenario: 'ownership-running', clickText: 'spot-devbox-orion', ready: 'Ownership change in progress', openMenu: 'Manage ▾', menuReady: 'Stop managing…', reasonText: 'Paused —' },
  { name: 'saas-box-ownership-unconfirmed', url: `${BASE}boxes`, nav: null, scenario: 'ownership-unconfirmed', clickText: 'spot-devbox-orion', ready: 'Ownership change not confirmed' },
  { name: 'saas-box-ownership-unfinished', url: `${BASE}boxes`, nav: null, scenario: 'ownership-unfinished', clickText: 'spot-idle-web', ready: 'Ownership change unfinished' },
  { name: 'saas-box-readopt-refused', url: `${BASE}boxes`, nav: null, scenario: 'drift-refused-other-owner', clickText: 'spot-idle-web', thenButton: 'Re-adopt', ready: 'Re-adopt not done' },
  { name: 'saas-box-readopt-unconfirmed', url: `${BASE}boxes`, nav: null, scenario: 'drift-unknown-write', clickText: 'spot-idle-web', thenButton: 'Re-adopt', ready: 'Ownership change not confirmed' },
  // The one-way billing period (owner D16, 2026-09-24): a yearly customer's plan picker, where Monthly is DISABLED
  // with its reason. Needs the scenario AND the click — the state is not on any screen's first paint, and a rule
  // whose only visible form is a disabled control is exactly the kind the harness cannot see by accident.
  { name: 'saas-billing-yearly', url: BASE, nav: 'Subscription & seats', navReady: 'Subscription & seats', scenario: 'yearly-plan', clickText: 'Change plan', ready: 'Change your plan' },
  /**
   * LIFE-1 W6 (design/BOX-LIFECYCLE-UI.md §8): the box lifecycle surfaces, each in a state that renders its colours.
   * The default Boxes screen above already shows the "Box operations" card (a finished delete of a gone box) and the
   * "Kept disks" card; these add a delete RUNNING right now (blue progress, every action withheld), 50+ results with
   * an old unfinished delete, the kept-disk edge cases (an unreadable account, a disk without identity), and the
   * Delete dialog open on a real box with data disks — the no-preselection choice and the "these stay" group.
   */
  { name: 'saas-boxes-delete-running', url: `${BASE}boxes`, nav: null, scenario: 'delete-running', ready: 'Operations in progress and finished' },
  // The card opens on its In-progress view (REQ-BOXOPS-VIEW phase 1), where the one open delete shows the locked line;
  // "Showing the 50 newest results." belongs to the finished views and is no longer on screen at load.
  { name: 'saas-boxes-ops-many', url: `${BASE}boxes`, nav: null, scenario: 'box-ops-many', ready: 'The box stays locked until this finishes' },
  // REQ-BOXOPS-VIEW AC4 (design §9.4): with finished results only, the card's default view is the one-line
  // "No deletion in progress" and the boxes table's first data row must sit above the 900 px fold at the wide size.
  { name: 'saas-boxes-ops-finished', url: `${BASE}boxes`, nav: null, scenario: 'box-ops-finished', ready: 'No deletion in progress', firstRowAboveFold: true },
  { name: 'saas-boxes-kept-edge', url: `${BASE}boxes`, nav: null, scenario: 'kept-disks-edge', ready: 'Could not read the disks of' },
  { name: 'saas-box-delete-dialog', url: `${BASE}boxes`, nav: null, clickText: 'spot-devbox-orion', thenTab: 'Data and delete', thenButton: 'Delete box…', ready: 'Data disks the app created' },
  /**
   * REQ-BOX-TEMPLATE (design/BOX-TEMPLATES-DESIGN.md §3.3, GATE B1 pick A — frame A of design/gate-b1/box-templates/sketches.html):
   * the Templates screen and every surface a template reaches. `templates-two` is the sketch's pair plus the two unresolved
   * create attempts; the default scenario shows three cards (an unknown setting, a real on-demand source, a key the reader
   * cannot see); `templates-empty` the empty state. At 390 px Rename and Delete template fold into the ⋯ overflow button.
   */
  { name: 'saas-templates', url: BASE, nav: 'Templates', scenario: 'templates-two', ready: 'Saved settings you can start again as a fresh machine.' },
  { name: 'saas-templates-all', url: BASE, nav: 'Templates', ready: 'Saved settings you can start again as a fresh machine.' },
  { name: 'saas-templates-empty', url: BASE, nav: 'Templates', scenario: 'templates-empty', ready: 'No templates yet — save one from a box’s delete dialog.' },
  // the Details drawer (portal), the inline Rename field and the Delete-template confirm (portal): each is a state the cards hide
  { name: 'saas-templates-details', url: BASE, nav: 'Templates', navReady: 'Saved settings you can start again as a fresh machine.', scenario: 'templates-two', clickText: 'Details', portal: true, ready: 'Settings it would create' },
  { name: 'saas-templates-rename', url: BASE, nav: 'Templates', navReady: 'Saved settings you can start again as a fresh machine.', scenario: 'templates-two', clickText: 'Rename', ready: 'Allowed: lowercase letters, digits and hyphen' },
  { name: 'saas-templates-delete', url: BASE, nav: 'Templates', navReady: 'Saved settings you can start again as a fresh machine.', scenario: 'templates-two', clickText: 'Delete template', portal: true, ready: 'Deletes only the template. Nothing in Azure changes.' },
  // Start again → Create box prefilled: the one-time "Re-attach your old data disk?" question (disk listed), and the same
  // template when its disk is gone (the reason, a new priced disk, and the real-source/live-off explanation)
  { name: 'saas-create-from-template', url: BASE, nav: 'Templates', navReady: 'Saved settings you can start again as a fresh machine.', scenario: 'templates-two', clickText: 'Start again', ready: 'Re-attach your old data disk?' },
  { name: 'saas-create-from-template-gone', url: BASE, nav: 'Templates', navReady: 'Saved settings you can start again as a fresh machine.', clickText: 'Start again', ready: 'Started from template' },
  // a create journal left open by a lost answer: the form is replaced by "being confirmed" (the fixture journal names the seeded
  // timed-out attempt of web-mock box-templates.ts, so the screen stays on it)
  { name: 'saas-create-journal', url: BASE, nav: 'New machine', scenario: 'create-journal-lost-answer', storage: { 'idlezero.create.journal.v1': JSON.stringify({
    v: 1, requestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', scope: { orgId: 'o-mock', userId: 'admin' }, name: 'harness-lost', templateId: null,
    payload: { name: 'harness-lost', accountId: 'ac1', region: 'eastus', size: 'Standard_D2as_v5', requestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }, startedAt: '2026-10-27T10:00:00.000Z',
  }) }, ready: 'Your earlier create of harness-lost is being confirmed' },
  // the delete dialog with "Save this box's settings as a template" ticked (name, allowed set, what is saved, the key reference)
  { name: 'saas-box-delete-template', url: `${BASE}boxes`, nav: null, clickText: 'spot-devbox-orion', thenTab: 'Data and delete', thenButton: 'Delete box…', thenClickText: 'Save this box’s settings as a template', ready: 'Allowed: lowercase letters, digits and hyphen' },
  // T5 follow-ups: (1) the Boxes page lists the unresolved create attempts with their exact parts; (2) the Kept disks card says who
  // holds a disk; (3) the create form ASKS "Set active hours?" when the template could not read them (legacy-dev = the third card);
  // (4) the delete dialog's "paste the box's key again" path (vm5 was created with a key nobody saved); (5) the delete dialog when
  // Azure did not return the data disks' instance ids (they are sent as not chosen and the dialog says so)
  { name: 'saas-boxes-attempt-attest', url: `${BASE}boxes`, nav: null, scenario: 'templates-two', clickText: 'Accept completion yourself…', portal: true, ready: 'You accept these unconfirmed parts and close this attempt with an operator attestation.' },
  { name: 'saas-boxes-attempts', url: `${BASE}boxes`, nav: null, scenario: 'templates-two', ready: 'Create of build-retry left parts in Azure' },
  // T8: a create that was given up before Azure confirmed it is listed on the Boxes page; "Mark as checked in Azure…" opens the LIGHT confirm
  // (the consequence in plain words, no typed name — nothing in Azure changes)
  { name: 'saas-boxes-attempt-checked', url: `${BASE}boxes`, nav: null, scenario: 'create-attempt-reaped-unresolved', clickText: 'Mark as checked in Azure…', portal: true, ready: 'Use this after you looked in Azure yourself.' },
  { name: 'saas-kept-disk-held', url: `${BASE}boxes`, nav: null, scenario: 'template-disk-held', ready: 'kept — held by an attach to a box since' },
  // T7: the way out of a stuck hold on the Kept disks card — the release dialog (residual in plain words + the typed disk name), the lighter
  // "I deleted it in Azure" confirm, and the list with two held disks the server will still refuse
  { name: 'saas-boxes-kept-hold-release', url: `${BASE}boxes`, nav: null, scenario: 'kept-disk-hold-release-offered', clickText: 'Release this hold…', portal: true, ready: 'A late attach could still land' },
  { name: 'saas-boxes-kept-hold-confirm', url: `${BASE}boxes`, nav: null, scenario: 'kept-disk-hold-confirm-gone', clickText: 'I deleted it in Azure…', portal: true, ready: 'Azure must already show the disk gone; the app checks before clearing.' },
  { name: 'saas-boxes-kept-hold-refused', url: `${BASE}boxes`, nav: null, scenario: 'kept-disk-hold-refused', ready: 'kept — held by a delete of the disk since' },
  { name: 'saas-create-hours-question', url: BASE, nav: 'Templates', navReady: 'Saved settings you can start again as a fresh machine.', clickText: 'Start again', clickNth: 2, ready: 'Set active hours?' },
  { name: 'saas-box-delete-paste-key', url: `${BASE}boxes`, nav: null, clickText: 'ondemand-build-agent', thenTab: 'Data and delete', thenButton: 'Delete box…', thenClickText: 'Save this box’s settings as a template', ready: 'Paste the box’s public key again to save it with the template, or leave it out.' },
  { name: 'saas-box-delete-identity-missing', url: `${BASE}boxes`, nav: null, scenario: 'disk-identity-missing', clickText: 'spot-devbox-orion', thenTab: 'Data and delete', thenButton: 'Delete box…', ready: 'will stay, whatever you choose' },
];
const ALL_SCREENS = [...SAAS_SCREENS];
const ERROR_BOUNDARY_TEXT = 'Something went wrong'; // ErrorBoundary.tsx fallback — must be ABSENT
const VIEWPORTS = [
  { w: 1440, h: 900, label: 'wide' },
  { w: 1024, h: 800, label: 'mid' },
  { w: 390, h: 844, label: 'narrow' },
];

// VISUAL_ONLY="name1,name2" runs just those screens (a quick targeted look while iterating). It is a PARTIAL run: an unknown
// name is a hard error (a typo must not select nothing and pass), and the closing line says it is partial, so a filtered run can
// never be read as the full gate.
const ONLY = process.env.VISUAL_ONLY ? process.env.VISUAL_ONLY.split(',').map((x) => x.trim()).filter(Boolean) : null;
const RUN_SCREENS = ONLY ? ALL_SCREENS.filter((s) => ONLY.includes(s.name)) : ALL_SCREENS;
if (ONLY) {
  const unknown = ONLY.filter((n) => !ALL_SCREENS.some((s) => s.name === n));
  if (unknown.length || RUN_SCREENS.length === 0) { console.error(`✗ VISUAL_ONLY names no known screen: ${unknown.join(', ') || '(empty)'}`); process.exit(2); }
}

const failures = [];
const fail = (m) => { failures.push(m); console.log('  ✗', m); };

async function waitForServer(timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(BASE);
      if (r.ok) return;
    } catch { /* not up yet */ }
    await new Promise((res) => setTimeout(res, 500));
  }
  throw new Error('dev server did not start');
}

// One (screen × viewport) capture in its OWN browser context — self-contained so it can run
// concurrently with others. Records failures into the shared `failures` array (fail() is
// append-only, safe under interleaving). NEVER throws (so one bad capture can't reject a whole
// worker and silently drop the rest) and ALWAYS bumps `completed` — even context/page creation is
// inside the try, so its failure is a GATING fail(), not a lost task (codex review 2026-07-24).
let completed = 0;
async function checkOne(browser, screen, vp) {
  let ctx;
  try {
    ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    /**
     * `keepUrl` — for a screen whose URL carries something the app CONSUMES ON LOAD.
     *
     * The default flow below navigates, sets the mock role, then RELOADS. That is fine for every nav-driven
     * screen and wrong for the express return: its one-time handoff token rides the URL fragment, and the app
     * deliberately strips the fragment the moment it has read it (F06) — so the reload arrives without it and the
     * card never renders. The reload is the harness's mechanism, not a user behaviour, and it must not be allowed
     * to decide that a correctly one-shot value looks broken. Setting the role in an INIT script instead means it
     * is in place before any page script runs, so no reload is needed at all.
     *
     * Worth stating the other way round too: that the reload does not re-reveal the token is exactly the property
     * F06 wanted, and this is where it showed up.
     */
    if (screen.keepUrl) {
      await ctx.addInitScript(({ platform, scenario, storage }) => {
        localStorage.setItem('mock.role', 'admin'); localStorage.setItem('mock.scenario', scenario);
        localStorage.setItem('mock.platformAdmin', platform ? '1' : '0');
        for (const [k, v] of Object.entries(storage)) localStorage.setItem(k, v);
      }, { platform: screen.platformAdmin === true, scenario: screen.scenario ?? 'healthy', storage: screen.storage ?? {} });
    }
    const page = await ctx.newPage();
    await page.goto(screen.url ?? BASE, { waitUntil: 'load' });
    await page.waitForTimeout(600);
    if (!screen.keepUrl) {
      await page.evaluate(({ platform, scenario, storage }) => {
        localStorage.setItem('mock.role', 'admin'); localStorage.setItem('mock.scenario', scenario);
        localStorage.setItem('mock.platformAdmin', platform ? '1' : '0');
        for (const [k, v] of Object.entries(storage)) localStorage.setItem(k, v); // an extra fixture the screen needs (a create journal)
      }, { platform: screen.platformAdmin === true, scenario: screen.scenario ?? 'healthy', storage: screen.storage ?? {} });
      await page.reload({ waitUntil: 'load' });
    }
    await page.waitForTimeout(1000);
    // Navigate at a wide viewport (nav always visible), then resize — avoids the burger.
    // Scope to the Primary nav region so the click can't hit a same-named element
    // elsewhere (command palette, breadcrumb, a card label).
    const main = page.getByRole('main');
    if (screen.nav) {
      // The anchor proving the NAV landed is not always the final one: a screen reached by nav AND THEN a click
      // only shows `ready` after that click, so waiting for it here would time out before the click ever ran.
      // `navReady` names the post-nav anchor when the two differ; it defaults to `ready` for every other screen.
      await openScreen(page, screen.nav);
      await main.getByText(screen.navReady ?? screen.ready).first().waitFor({ timeout: 10000 });
    }
    // A screen reached by clicking something IN the page (a box row → its detail), not by a nav item.
    if (screen.clickText) {
      // `portal: true` — what the click opens renders OUTSIDE <main> (a Mantine Modal attaches to document.body).
      // Waiting for it inside <main> times out, which is how a perfectly good destructive-confirmation screen
      // looked like a broken one (2026-09-24).
      const where = screen.portal === true ? page : main;
      await main.getByText(screen.clickText, { exact: true }).nth(screen.clickNth ?? 0).click(); // `clickNth`: which of several same-named buttons (a card list)
      // `thenTab`: a tab on the page the click opened (the box page's "Data and delete" / "Clone" / "History" —
      // UI redesign wave 4 put those cards on tabs, so a step on them first opens its tab)
      if (screen.thenTab) {
        const tab = main.getByRole('tab', { name: screen.thenTab, exact: true });
        await tab.waitFor({ timeout: 10000 });
        await tab.click();
      }
      // `thenButton`: a second step on the page the click opened (the box page → its Delete dialog)
      if (screen.thenButton) {
        const btn = main.getByRole('button', { name: screen.thenButton, exact: true });
        await btn.waitFor({ timeout: 10000 });
        await page.waitForFunction((el) => !el.disabled, await btn.elementHandle(), { timeout: 10000 }); // enabled once the lookup finished
        await btn.click();
      }
      // `thenClickText`: a further click on text inside what the step opened (a checkbox label in the Delete dialog)
      if (screen.thenClickText) await main.getByText(screen.thenClickText, { exact: true }).first().click();
      await where.getByText(screen.ready).first().waitFor({ timeout: 10000 });
    }
    if (screen.openMicrosoftSession) {
      // The wizard starts explicitly. Reuse the mock's existing Microsoft session before choosing resources.
      await main.getByRole('button', { name: 'Connect Microsoft account', exact: true }).click();
      await main.getByRole('button', { name: 'Continue with this connection', exact: true }).click();
      await main.getByRole('heading', { name: 'Choose your Azure resources', exact: true }).waitFor({ timeout: 10000 });
    }
    if (screen.saveInteractiveSession) {
      // Readiness still belongs to a saved resource scope; choose the explicit session-only action in the wizard.
      await main.getByRole('textbox', { name: 'Resource group', exact: true }).click();
      await page.getByRole('option', { name: 'All visible resource groups', exact: true }).click();
      await main.getByRole('button', { name: 'Save session access only', exact: true }).click();
      await main.getByText(screen.ready, { exact: true }).waitFor({ timeout: 10000 });
    }
    // EVERY screen waits for its own positive anchor before anything is measured (2026-10-21). Nav and click
    // screens already waited above; a screen addressed by URL alone (the landing `saas-boxes`, the express links)
    // was judged after two fixed sleeps. On a cold dev server under load the app had not mounted by then: the first
    // capture of a run photographed a blank page and failed "anchor not rendered" while the same screen passed one
    // viewport later. A bounded wait on the readiness signal replaces the sleep. An anchor that never renders still
    // fails the explicit check below once the wait ends, so a crashed render cannot pass.
    await (screen.portal === true ? page : main).getByText(screen.ready).first().waitFor({ timeout: 10000 }).catch(() => {});
    await page.setViewportSize({ width: vp.w, height: vp.h });
    // WAIT OUT THE SHELL'S OWN RESIZE ANIMATION before anything is measured (2026-10-27). The AppShell's <main> has a
    // `padding 0.2s` transition, so after a resize from the wide navigation viewport its padding-left eases (264px -> 16px
    // at 390 wide) and the content column is only ~110-165px wide for about 200 ms. Unwrappable controls (a nowrap
    // button) then stick out and `scrollWidth` reads 458 / 440 / 403 px for a few frames, which the two-reads settle
    // below can accept under load (two polls landing on one frame) and report as a page overflow that is not real.
    // Poll <main>'s padding until two reads 100 ms apart are equal and no animation/transition is running on it.
    // Bounded: a padding that never settles is a FAILURE here, never a silent pass.
    const shellSettled = await page.evaluate(() => new Promise((resolve) => {
      const main = document.querySelector('main');
      if (!main) { resolve({ ok: false, why: '<main> not found' }); return; }
      const read = () => { const cs = getComputedStyle(main); return `${cs.paddingLeft}|${cs.paddingTop}`; };
      const running = () => (typeof main.getAnimations === 'function' ? main.getAnimations().length > 0 : false);
      const deadline = performance.now() + 2000;
      let prev = read();
      const poll = () => {
        setTimeout(() => {
          const cur = read();
          if (cur === prev && !running()) { resolve({ ok: true }); return; }
          if (performance.now() >= deadline) { resolve({ ok: false, why: `padding ${prev} -> ${cur}, animations running: ${running()}` }); return; }
          prev = cur;
          poll();
        }, 100);
      };
      poll();
    })).catch((e) => ({ ok: false, why: String(e).split('\n')[0] }));
    if (!shellSettled.ok) fail(`${screen.name}@${vp.label}: AppShell <main> padding never settled within 2s after the resize — ${shellSettled.why}`);

    // `openMenu`: open a Mantine menu AFTER the resize, so the dropdown is judged at the width it is laid out at. The
    // dropdown renders in a portal (outside <main>); `menuReady` names an entry that proves it is open. A menu that
    // never opens is a FAILURE here, never a silent pass of an axe run over the closed page.
    if (screen.openMenu) {
      try {
        await main.getByRole('button', { name: screen.openMenu, exact: true }).first().click();
        await page.getByRole('menu').getByText(screen.menuReady, { exact: false }).first().waitFor({ timeout: 10000 });
        const enabled = page.getByRole('menu').locator('[role="menuitem"]:not(:disabled)');
        const first = enabled.nth(0);
        await page.waitForFunction((el) => document.activeElement === el, await first.elementHandle(), { timeout: 3000 });
        await page.keyboard.press('ArrowDown');
        await enabled.nth(1).evaluate((el) => { if (document.activeElement !== el) throw new Error('ArrowDown did not reach next enabled menu item'); });
        await page.keyboard.press('ArrowUp');
        await first.evaluate((el) => { if (document.activeElement !== el) throw new Error('ArrowUp did not return to first enabled menu item'); });

      } catch (e) {
        fail(`${screen.name}@${vp.label}: the "${screen.openMenu}" menu did not open (${String(e).split('\n')[0]})`);
      }
    }

    // FIRST wait for any in-flight screen LOADER to clear, so layout is measured on the LOADED body — the shell
    // <h1> alone doesn't prove the async body finished (codex). A 0-match locator counts as hidden, so a screen
    // with no loader (or the legacy app) is unaffected. A loader STILL visible after the wait is a real failure
    // (a hung/mid-load body) — NOT swallowed: the explicit isVisible check below fails it (codex r2). Loader-wait
    // comes BEFORE the settle so the table/cards that appear post-load are included in the overflow measurement
    // (codex r3 ordering: a settle taken while still loading misses the real loaded-layout overflow).
    const loader = screenLoaders(main).first();
    await loader.waitFor({ state: 'hidden', timeout: 8000 }).catch(() => {});
    const stillLoading = await loader.isVisible().catch(() => false);
    if (stillLoading) fail(`${screen.name}@${vp.label}: still loading after 8s — body never settled (mid-load capture prevented)`);

    // THEN wait for layout to settle (scrollWidth stable across reads) on the loaded body — a real reflow signal,
    // not a bare sleep (§4.6 selector/state waits beat time waits).
    //
    // RESET THE PRIOR READING FIRST (2026-09-24). `window.__sw` survives from the previous wait in the same page,
    // so when the width had not changed the very first poll returned "stable" and the settle ended at t=0 —
    // no wait at all. Nav-driven screens hid it, because their ready-anchor wait absorbed the load; a screen
    // reached by a CLICK was captured mid-load, and the first such screen photographed a plan picker whose
    // prices had not arrived ("—" everywhere). Deleting it forces two consecutive readings, which is what
    // "stable across reads" was supposed to mean.
    await page.evaluate(() => { delete window.__sw; }).catch(() => {});
    await page
      .waitForFunction(
        () => {
          const w = document.documentElement.scrollWidth;
          const stable = window.__sw === w;
          window.__sw = w;
          return stable;
        },
        { timeout: 5000, polling: 150 },
      )
      .catch(() => {});

    // (a) the screen's OWN content anchor is rendered inside <main> (positive proof;
    //     persistent chrome can't satisfy this).
    const anchorRoot = screen.portal === true ? page : main;
    const rendered = await anchorRoot.getByText(screen.ready).first().isVisible().catch(() => false);
    if (!rendered) fail(`${screen.name}@${vp.label}: content anchor "${screen.ready}" not rendered${screen.portal === true ? '' : ' in <main>'}`);
    // (b) the ErrorBoundary fallback is ABSENT (a crash must never pass green).
    const crashed = await page.getByText(ERROR_BOUNDARY_TEXT).first().isVisible().catch(() => false);
    if (crashed) fail(`${screen.name}@${vp.label}: ErrorBoundary fallback shown — the screen crashed`);
    // (b2) a load-ERROR state ("Couldn't load …" / "failed to load") must be ABSENT — in mock mode the screen
    //      data always resolves, so an error alert here is a real defect (not a persistent-chrome false pass).
    const errored = await main.getByText(/couldn.?t load|failed to load/i).first().isVisible().catch(() => false);
    if (errored) fail(`${screen.name}@${vp.label}: a load-error state is shown — mock mode must not error`);

    // (c) no horizontal overflow at THIS viewport.
    const ov = await page.evaluate(() => {
      const cw = document.documentElement.clientWidth;
      const culprits = [...document.querySelectorAll('*')]
        .map((el) => ({ el, r: el.getBoundingClientRect().right }))
        .filter((x) => x.r > cw + 2)
        .sort((a, b) => b.r - a.r) // widest first
        .slice(0, 4)
        .map((x) => `${x.el.tagName}.${(x.el.className && String(x.el.className).slice(0, 50)) || ''}@${Math.round(x.r)}`);
      return { scrollW: document.documentElement.scrollWidth, clientW: cw, culprits };
    });
    if (ov.scrollW > ov.clientW + 2) fail(`${screen.name}@${vp.label}: horizontal overflow (scrollW ${ov.scrollW} > clientW ${ov.clientW}) — ${ov.culprits.join(' | ')}`);

    // (c2) no text CLIPPED inside a container that hides overflow (GRANT-1 vision audit, 2026-10-08): (c) only sees the
    //      page, so a list item running ~17 px past a card that hides overflow was cut off with the page still "green".
    //      Every list item's box must end inside its list's content box.
    const clipped = await page.evaluate(() => [...document.querySelectorAll('.mantine-List-itemWrapper')]
      .filter((w) => w.offsetParent !== null)
      .map((w) => { const list = w.closest('.mantine-List-root'); const lr = list.getBoundingClientRect();
        const right = lr.right - parseFloat(getComputedStyle(list).paddingRight || '0');
        return { over: w.getBoundingClientRect().right - right, text: (w.textContent || '').trim().slice(0, 40) }; })
      .filter((x) => x.over > 1)
      .slice(0, 4)
      .map((x) => `"${x.text}…" +${Math.round(x.over)}px`));
    if (clipped.length) fail(`${screen.name}@${vp.label}: list item runs past its list (clipped by its container) — ${clipped.join(' | ')}`);

    // (c3) REQ-BOXOPS-VIEW AC4: at the WIDE viewport (1440×900) the machines table's first data row starts above the
    //      fold (y < 900) — the operations card never pushes the list out of the first screen. Since the Mock 2 redesign
    //      (UI-P1-003 W3, owner-approved layout) the card sits BELOW the list, so the row must now be ABOVE the card's
    //      top; before W3 the card sat above the list and the row had to be below its bottom. The table is found by its
    //      "Machine" column header (was "Box"), which no other table on the screen has; the card is the Mantine Card
    //      holding the anchor text. Scenario-specific by flag.
    if (screen.firstRowAboveFold === true && vp.label === 'wide') {
      const m = await page.evaluate((anchor) => {
        const table = [...document.querySelectorAll('main table')].find((t) => [...t.querySelectorAll('th')].some((th) => (th.textContent || '').trim() === 'Machine'));
        const row = table?.querySelector('tbody tr');
        const anchorEl = [...document.querySelectorAll('main *')].filter((e) => e.children.length === 0 && (e.textContent || '').includes(anchor))[0];
        const card = anchorEl?.closest('.mantine-Card-root');
        if (!row || !card) return { missing: !row ? 'boxes-table first row' : 'operations card' };
        return { rowTop: row.getBoundingClientRect().top, cardTop: card.getBoundingClientRect().top, cardBottom: card.getBoundingClientRect().bottom, innerH: window.innerHeight };
      }, screen.ready);
      if (m.missing) fail(`${screen.name}@${vp.label}: AC4 could not find the ${m.missing}`);
      else {
        console.log(`    · ${screen.name}@${vp.label}: first row top y=${Math.round(m.rowTop)} (card top ${Math.round(m.cardTop)}, viewport h ${m.innerH})`);
        if (m.innerH !== 900) fail(`${screen.name}@${vp.label}: AC4 expects the 1440×900 wide viewport, got h=${m.innerH}`);
        if (m.rowTop >= m.cardTop) fail(`${screen.name}@${vp.label}: AC4 first machines row (y=${Math.round(m.rowTop)}) is not above the operations card (top ${Math.round(m.cardTop)}) — Mock 2 puts the card below the list`);
        if (m.rowTop >= 900) fail(`${screen.name}@${vp.label}: AC4 first boxes row top y=${Math.round(m.rowTop)} is not above 900 px`);
      }
    }

    // (d) a11y (§4.5): every VISIBLE button / role=button (incl. Mantine ActionIcon, whose icon is an unlabelled
    //     SVG) must have a non-empty ACCESSIBLE NAME — aria-label · aria-labelledby (resolved) · text · title.
    //     An icon-only control with no name is unusable by a screen reader. Low false-positive: text/labelled
    //     buttons pass; only genuinely nameless controls fail.
    const unnamed = await page.evaluate(() => {
      const name = (el) => {
        const al = el.getAttribute('aria-label'); if (al && al.trim()) return al.trim();
        const lb = el.getAttribute('aria-labelledby');
        if (lb) { const t = lb.split(/\s+/).map((id) => document.getElementById(id)?.textContent || '').join(' ').trim(); if (t) return t; }
        const txt = (el.textContent || '').trim(); if (txt) return txt;
        const ti = el.getAttribute('title'); if (ti && ti.trim()) return ti.trim();
        return '';
      };
      const visible = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
      return [...document.querySelectorAll('button, [role="button"]')]
        .filter(visible).filter((el) => !name(el))
        .slice(0, 6).map((el) => `${el.tagName}.${(String(el.className || '').split(' ')[0]) || '?'}`);
    });
    if (unnamed.length) fail(`${screen.name}@${vp.label}: ${unnamed.length} button(s) with NO accessible name (§4.5 a11y) — ${unnamed.join(' | ')}`);

    await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({ path: join(OUT, `${screen.name}-${vp.label}.png`), fullPage: true });

    // (e) a11y DEEP (§4.5): axe-core WCAG 2 A/AA — roles, focusability, ARIA beyond just the accessible-name in (d),
    //     AND colour-contrast (4.5:1 normal / 3:1 large — the AA floor). The theme now ships an AA-compliant palette
    //     (autoContrast + darker brand-fill shades + an AA dimmed token, hue-preserving — see src/theme.contrast.ts),
    //     so colour-contrast is now GATING, not logged: a serious/critical contrast violation FAILS the run (the
    //     finding `a11y-color-contrast` is resolved; flipped from logged-only per the lifecycle note). Contrast is
    //     checked at EVERY viewport alongside the other structural rules — the mobile DOM differs (collapsed nav,
    //     burger, mobile-only controls), so wide-only would MISS a contrast regression that only appears on mobile.
    await page.addScriptTag({ path: AXE_PATH });
    const axeRes = await page.evaluate(() =>
      window.axe.run(document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa'] } }).then((r) =>
        r.violations.map((v) => ({
          id: v.id, impact: v.impact, n: v.nodes.length, target: v.nodes.slice(0, 6).map((nd) => nd.target?.join(' ') || '?').join(' | ') || '?', help: v.help,

        }))),
    );
    // color-contrast is no longer excluded — a serious/critical contrast violation now gates like any structural rule.
    // No per-screen or library-version allowances: every serious/critical finding fails.
    for (const v of axeRes.filter((v) => v.impact === 'serious' || v.impact === 'critical')) {
      fail(`${screen.name}@${vp.label}: axe [${v.impact}] ${v.id} (${v.n}) @${v.target} — ${v.help}`);
    }
    if (vp.label === 'wide') {
      const tracked = axeRes.filter((v) => v.impact !== 'serious' && v.impact !== 'critical');
      if (tracked.length) console.log(`    · ${screen.name} axe tracked (minor/moderate, non-gating): ${tracked.map((v) => `${v.id}[${v.impact}×${v.n}]`).join(', ')}`);
    }
    // (f) `reasonText`: the reason a menu entry is paused, measured WITH the faded-out ancestors. axe skips everything inside a
    //     disabled control (inactive components are exempt from WCAG contrast), so a reason rendered inside a disabled item
    //     would pass (e) while Mantine's `opacity: .6` on `[data-disabled]` leaves it near 2.5:1 — the sentence is information the
    //     user needs, not a label. Effective colour = the text colour blended onto the first opaque background by the PRODUCT of
    //     every ancestor's opacity, then the WCAG ratio; below 4.5 FAILS.
    if (screen.reasonText) {
      const reasons = await page.evaluate((needle) => {
        const parse = (c) => { const m = c.match(/rgba?\(([^)]+)\)/); if (!m) return null; const [r, g, b, a = 1] = m[1].split(/[ ,/]+/).filter(Boolean).map(Number); return { r, g, b, a }; };
        const lum = ({ r, g, b }) => { const f = (v) => { const x = v / 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
        const out = [];
        for (const el of document.querySelectorAll('[role="menu"] *')) {
          const own = [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join('');
          if (!own.includes(needle)) continue;
          let op = 1; let bg = null;
          for (let n = el; n; n = n.parentElement) {
            const cs = getComputedStyle(n);
            op *= Number(cs.opacity);
            if (!bg) { const b = parse(cs.backgroundColor); if (b && b.a === 1) bg = b; }
          }
          bg = bg ?? { r: 255, g: 255, b: 255, a: 1 };
          const fg = parse(getComputedStyle(el).color);
          const a = op * (fg.a ?? 1);
          const mix = { r: fg.r * a + bg.r * (1 - a), g: fg.g * a + bg.g * (1 - a), b: fg.b * a + bg.b * (1 - a) };
          const [hi, lo] = [lum(mix), lum(bg)].sort((x, y) => y - x);
          out.push({ text: own.trim().slice(0, 60), opacity: Number(op.toFixed(2)), ratio: Number(((hi + 0.05) / (lo + 0.05)).toFixed(2)) });
        }
        return out;
      }, screen.reasonText);
      if (reasons.length === 0) fail(`${screen.name}@${vp.label}: no menu text containing "${screen.reasonText}" found to measure`);
      for (const r of reasons) if (r.ratio < 4.5) fail(`${screen.name}@${vp.label}: paused-reason text "${r.text}" reads ${r.ratio}:1 (effective opacity ${r.opacity}) — below AA 4.5:1`);
    }
    if (!failures.some((f) => f.startsWith(`${screen.name}@${vp.label}`))) console.log(`  ✓ ${screen.name}@${vp.label}`);
  } catch (e) {
    fail(`${screen.name}@${vp.label}: ${String(e).split('\n')[0]}`);
  } finally {
    if (ctx) { try { await ctx.close(); } catch { /* context already gone — don't let teardown reject the worker */ } }
    completed++;
  }
}

// Bounded worker pool: a shared queue of every (screen × viewport) task, drained by JOBS workers.
async function runPool(browser) {
  const tasks = [];
  for (const screen of RUN_SCREENS) for (const vp of VIEWPORTS) tasks.push({ screen, vp });
  let next = 0;
  const worker = async () => {
    while (next < tasks.length) {
      const { screen, vp } = tasks[next++];
      await checkOne(browser, screen, vp);
    }
  };
  await Promise.all(Array.from({ length: Math.min(JOBS, tasks.length) }, worker));
}

const vite = spawn('vite', ['--port', String(PORT), '--strictPort'], {
  env: { ...process.env, VITE_MOCK: '1' },
  detached: true,
  stdio: 'ignore',
});
// A failed spawn (e.g. ENOENT — vite not on PATH) emits 'error' async; without a listener it would
// still crash Node non-zero but with a bare stack. Name it so CI's failure is diagnosable.
vite.on('error', (e) => { console.error(`✗ could not start the vite dev server: ${e.message}`); process.exit(1); });

const wallStart = Date.now();
let browser;
try {
  await waitForServer();
  browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
  await runPool(browser);
} finally {
  if (browser) await browser.close();
  try { process.kill(-vite.pid, 'SIGTERM'); } catch { /* already gone */ }
}
const wallSec = ((Date.now() - wallStart) / 1000).toFixed(1);

// Gate integrity (defence in depth, codex review 2026-07-24): green is only legitimate if EVERY
// planned capture actually executed. This makes the whole "zero captures but exit 0" class
// impossible regardless of how JOBS was derived — an empty/short run fails loudly instead.
const expectedCaptures = RUN_SCREENS.length * VIEWPORTS.length;
if (completed !== expectedCaptures) {
  console.log(`\n✗ visual gate integrity: only ${completed}/${expectedCaptures} captures executed — refusing to report green`);
  process.exit(1);
}

if (failures.length) {
  console.log(`\n✗ visual geometric checks FAILED (${failures.length}) — ${wallSec}s, ${JOBS} concurrent`);
  process.exit(1);
}
if (ONLY) {
  console.log(`\n✓ PARTIAL run (VISUAL_ONLY=${ONLY.join(',')}): ${expectedCaptures} captures passed in ${wallSec}s — this is NOT the full visual gate.`);
  process.exit(0);
}
console.log(
  `\n✓ geometric+render+a11y checks passed: ${SAAS_SCREENS.length} SaaS screens × ${VIEWPORTS.length} viewports (${ALL_SCREENS.length * VIEWPORTS.length} captures) in ${wallSec}s (${JOBS} concurrent). SaaS is the default app (no ?saas=1); legacy screens retired/not audited.` +
    `\n  Scope: render-anchor (per-view <h1>) + ErrorBoundary/load-error-absent + no-horizontal-overflow + a11y accessible-name + axe WCAG2A/AA (STRUCTURAL + colour-contrast) per-viewport (§4.5).` +
    `\n  SaaS audited in MOCK mode — all admin screens incl. the COMING-SOON connector/domains designs, and the platform console as the host operator.` +
    `\n  (NOT covered here: pixel-diff, dark theme — see CLAUDE.md tradeoffs. axe colour-contrast is now GATING.)` +
    `\n  Screenshots → visual/__screens__/ for the vision audit (§4.4).`,
);
