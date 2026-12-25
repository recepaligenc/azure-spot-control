import type { ReadoptRefusalReasonV1 } from '@idlezero/contracts';
import { READOPT_REFUSAL_REASONS, refusalScenarioOf } from './ownership';

// Mock scenarios (PROTOTYPE-PLAN §1): a switcher that forces each demoable state so
// every screen's empty/error/edge/domain-failure path can be seen on demand.
export type Scenario =
  | 'healthy' | 'empty' | 'error' | 'capacity' | 'quota' | 'over-budget' | 'near-budget' | 'create-in-flight' | 'yearly-plan'
  | 'delete-partial' | 'delete-unknown' | 'delete-failed' | 'delete-busy' | 'kept-disks-edge' | 'box-ops-many' | 'box-ops-finished'
  | 'delete-running' | 'kept-disk-stuck' | 'spend-off' | 'kept-disk-not-deleted'
  | 'express-upgrade' | 'provider-refused' | 'provider-unknown' | 'admin-required' | 'start-accepted'
  | 'idle-desired-stopped' | 'idle-boot-grace' | 'idle-lease' | 'idle-stale' | 'idle-grace'
  | 'templates-empty' | 'templates-two' | 'template-reference-consumed' | 'template-disk-replaced'
  | 'create-journal-lost-answer' | 'create-failed-safely' | 'template-disk-held' | 'disk-identity-missing' | 'create-attempt-reaped-unresolved'
  | 'kept-disk-hold-release-offered' | 'kept-disk-hold-confirm-gone' | 'kept-disk-hold-refused'
  | 'ownership-running' | 'ownership-unconfirmed' | 'ownership-unfinished'
  | 'drift-a' | 'drift-b' | 'drift-ambiguous' | 'drift-unknown-write' | `drift-refused-${ReadoptRefusalReasonV1}`
  | 'aws-accounts' | 'aws-machines'
  | 'assistant-off' | 'assistant-limit';

// 'start-accepted' = Azure ACCEPTED a start for `spot-recovering` (vm2) a minute ago and the box is still down, with a
//                     capacity failure on record from before: the box reads "Start accepted — waiting", the old failure is a
//                     PREVIOUS failure (no capacity block, no backoff countdown) — the real toSafe pending rule.
//
// 'idle-*'         = the idle outcomes of a RUNNING box (`ondemand-build-agent`, vm5) that only the agent ingest produces in the
//                     real system — each mirrors one branch of decideVmIdle (api/src/org/mt-idle/idle-decision.ts):
//                     idle-desired-stopped → "not-running" (a stop is wanted) · idle-boot-grace → "boot-grace" (just woke) ·
//                     idle-lease → "active-workload" (a protected job holds it) · idle-stale → "signal-stale" (no fresh report,
//                     so no stop is justified) · idle-grace → the stop countdown. The sticky manual RUN override is the seeded
//                     vm1 card; the spot classes are vm2/vm3 and the capacity/quota scenarios.
//
// 'near-budget' = a COMPARABLE budget over the warning threshold but not yet breached → the budget:warn alert
// (the real evaluateAlerts emits budget:warn for a near-limit comparable row; without this scenario that severity
// was unreachable in the mock, §4.0 full-surface).
//
// 'create-in-flight' = a new box's create has not finished: POST /mt/vms lands the row as the real server's pending
// reservation does (`powerState: 'creating'`, `azureId: pending:<id>`) and leaves it there. That is a state in
// which the real API refuses to remove the box's account (409), so without this scenario that refusal was demoable
// only through the retired legacy clone route (finding legacy-vm-mock-handlers-still-served).
//
// 'yearly-plan' = the org is billed YEARLY. Since the owner's one-way period rule (D16, 2026-09-24) a yearly plan
// may not become monthly, so the billing screen disables Monthly and says why — a state previously reachable only by
// actually performing a yearly upgrade, which left the switcher unable to show it (§4.0 every state demoable).
//
// LIFE-1 W6 box lifecycle (box-lifecycle.ts; design/BOX-LIFECYCLE-UI.md §7). Under 'healthy' a real box's Delete
// completes; these force the other outcomes a real Delete can reach, and the list states:
// 'delete-partial'  = a new Delete ends partial-failed: the VM is gone, its network card refused (403 AuthorizationFailed),
//                     what hangs off the card "not tried", automatic retry stopped because it needs you.
// 'delete-unknown'  = a new Delete ends unknown: Azure could not be read, nothing was sent, Cancel allowed, next automatic
//                     try in 12 min (try 2 of 6); the box stays fenced (`deleting`).
// 'delete-failed'   = a new Delete ends failed: Azure auto-delete settings found, nothing deleted, the box released.
// 'delete-busy'     = a new Delete of a real box answers 409 "already being deleted" (another tab started one).
// 'kept-disks-edge' = the kept list also shows an unreadable account and a disk without an instance id; a kept-disk
//                     delete answers `accepted`, then its status reads `deleting` twice, then `gone`.
// 'box-ops-many'    = 55 unseen finished deletes (the card shows the 50 newest) + one open delete older than 7 days for a
//                     box that still exists (vm2) — only the "every open operation" rule lets the box page find it.
// 'box-ops-finished' = FINISHED results only, one of every outcome the card's filter separates (Deleted, Deleted · check
//                     parts, Delete failed, Not confirmed) and no delete in progress: the default view is the one-line
//                     "No deletion in progress" and the boxes table sits near the top (REQ-BOXOPS-VIEW, design §9).
// 'delete-running'  = a delete of vm1 is running RIGHT NOW (an attempt alive on the server): no action is allowed, the
//                     card and the box page show progress and keep polling — the state a refresh mid-delete lands in.
// 'kept-disk-stuck' = a kept-disk delete is `accepted` and Azure never settles it (`deleting` forever) — the card stops
//                     after 20 reads with "Still not confirmed" and Refresh restarts it.
// 'spend-off'       = the server's money switch is off: the box actions that create or enlarge a billed resource are
//                     disabled with the reason (LIFE-1 Part G); attaching a KEPT disk is not one of them. The existing
//                     'error' scenario makes the switch UNREADABLE (provision-config 500): the actions stay offered.
// 'kept-disk-not-deleted' = a kept-disk delete is `accepted`, but Azure keeps the disk: its status reads `present`
//                     ("the delete may have failed"); a zone-redundant one is meanwhile attached to a box (`present` +
//                     attachedTo — it leaves the card, never called deleted).
//
// GRANT-1 (design/OAUTH-EXPRESS-CONNECT-DESIGN.md, 2026-10-08) — express-connection permission states (express-grant.ts):
// 'express-upgrade'  = three Microsoft-connected (express) accounts are listed FIRST: one on the older permission set
//                      ("Permissions need updating" + re-authorize), one connected to a whole subscription (update needs a
//                      new, resource-group connection) and one whose provider registration was refused ("Azure setup
//                      incomplete"). The first one is the Create box default, so its "update the permissions" reason shows.
// 'provider-refused' = discovery says the signer may NOT register Microsoft.Network (advisory only — the grant still runs)
//                      and the grant's register request is refused (403).
// 'provider-unknown' = discovery could not read the signer's permissions (every answer `unknown`) and the grant's
//                      register request gets no answer: "a register request may have been sent; the outcome is unknown".
// 'admin-required'   = discovery says the signer cannot create and assign roles (`grantPermissionStatus:
//                      'admin-required'`), on the owner's flow and the administrator's page alike: Confirm is disabled
//                      with the reason. A grant sent anyway is answered as the API answers it — Azure refuses the first
//                      write (the role definition, 403): the setup stops `partial` / `role-definition-rejected`.
//
// REQ-BOX-TEMPLATE (design/BOX-TEMPLATES-DESIGN.md §3.3, §5; web-mock box-templates.ts). Every other scenario shows the
// three seeded templates (old-ci-box with a kept data disk that is no longer listed — the "gone" branch; build-box, a
// mock source; legacy-dev, a real on-demand source with unknown settings and a key the reader cannot see):
// 'templates-empty'  = no template at all: the Templates screen's empty state ("save one from a box's delete dialog").
// 'templates-two'    = exactly the two of the sketch (old-ci-box, build-box) with old-ci-box's kept disk listed (so Start again asks
//                      "Re-attach your old data disk?"), the server's live switches simulated ON, and two UNRESOLVED create attempts
//                      listed on the Templates screen (a create that left parts, a box that landed without a requested disk).
// 'template-reference-consumed' = as 'templates-two', but another start already used old-ci-box's disk (single-use reference).
// 'template-disk-replaced'      = as 'templates-two', but Azure lists ANOTHER disk at the old address (a different instance id).
// 'create-journal-lost-answer'  = a journaled create (`requestId`) is accepted and the box exists, but the answer is lost
//                      (504, no marker): the browser keeps its journal; the status read answers pending once, then succeeded.
// 'create-failed-safely'        = a journaled create is rejected after its slot was reserved and before anything reached Azure:
//                      500 without a marker; the status read says failed-safely, which ends the journal.
// 'template-disk-held'          = as 'templates-two', but another operation HOLDS old-ci-box's kept disk (an attach started a minute ago): the kept
//                      list carries `heldBy` (the Kept disks card says "held by …", Start again offers no re-attach), and a create that still
//                      asks to re-attach it is refused 409 DISK_HELD {purpose} before any spend — switch to it AFTER the form opened to see the late 409.
// 'kept-disk-hold-release-offered' = as 'templates-two', but an ATTACH hold on old-ci-box's kept disk has stayed unconfirmed for ten minutes (the request
//                      was sent, no answer was ever recorded) and Azure reads the disk unattached: the list carries `heldBy.operatorAction: 'release'`,
//                      the Kept disks card offers "Release this hold", and the release is accepted (the audited residual sentence comes back).
// 'kept-disk-hold-confirm-gone' = as 'templates-two', but a DELETE hold whose acceptance was never recorded has sat on old-ci-box's kept disk for ten
//                      minutes (`operatorAction: 'confirm-gone'`) and Azure now reads the disk gone: "I deleted it in Azure" is accepted and the disk leaves the list.
// 'kept-disk-hold-refused'      = as 'templates-two' with TWO held disks whose way-out is offered from the list but REFUSED by the fresh read made at the press:
//                      old-ci-data-0 (release offered; Azure now reads it attached → 409 "the disk is attached") and old-ci-scratch-0 (confirm-gone offered;
//                      Azure still shows it → 409 "Azure still shows the disk …"). Nothing changes on a refusal.
// 'create-attempt-reaped-unresolved' = a create (`build-lost`) was given up before Azure confirmed it and the app could not prove it away: the Boxes page lists
//                      it with every part it might have created (status "not confirmed") until the owner presses "Mark as checked in Azure…" (api: org-admin,
//                      audited, nothing in Azure changes) — the list then re-reads without it, a second press answers `already`, and the journal for its request id
//                      (bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb) ends with the same sentence.
// 'disk-identity-missing'       = Azure did not return the instance id of the data disks on a box's disk read: the delete dialog cannot name them,
//                      sends them as NOT chosen (they stay) and says why.
//
// UI redesign wave 7 (design/ui-redesign-2026-12, Mock 2) — the merged Cloud accounts list:
// 'aws-accounts' = two saved AWS connections are listed beside the Azure accounts (GET /mt/cloud-connections): one with
//                  every setup check verified ("connected") and one whose billing access was never prepared ("cost access
//                  missing" — machines work, cost won't show). Every other scenario lists no AWS connection.
// UI redesign wave 3 — the merged Machines list:
// 'aws-machines' = the same two AWS connections, now with the reads the Machines list and an AWS VM detail make: aws-prod's
//                  inventory holds a running on-demand instance and a stopped persistent-Spot instance (its detail, power
//                  status and active hours are served); staging's inventory read fails, so the list shows a per-account note.
//
// UI-P1-003 wave 8 — the read-only Assistant (assistant.ts). Every other scenario has it ON with the default settings and
// three seeded chats, so its screens demo working state:
// 'assistant-off'   = the organisation has not turned it on: status says off, so no entry point is shown anywhere (top
//                     bar, floating button, machine "why" box, sidebar) and a question is refused 403. An admin can still
//                     turn it on in Settings → Assistant inside this scenario.
// 'assistant-limit' = this month's question limit is used up: the usage line reads "200 of 200" and a question is refused
//                     429 with the limit sentence.
//
// OWNERSHIP PROTOCOL (design/MULTI-TENANT-DESIGN.md §13, §14; web-mock ownership.ts). The operation view on a box's detail
// (`ownershipOperation`) and the 409 answers of re-adopt and release:
// 'ownership-running'     = `spot-devbox-orion` (vm1) holds a RUNNING release (phase tag-issued): the box page says so and pauses power and
//                           manage; a second release answers 409 `ownership-op-in-progress` with the operation id.
// 'ownership-unconfirmed' = vm1 holds a release whose tag write has no answer yet (`change-unconfirmed`, resolvable in ten minutes):
//                           a second release answers 409 `ownership-write-unconfirmed` with `resolvableAt`.
// 'ownership-unfinished'  = the quarantined `spot-idle-web` (vm4) holds an UNFINISHED re-adopt (no attempt running, phase children):
//                           Re-adopt resumes it; a release meets 409 `ownership-op-other-kind`.
// 'drift-a'               = re-adopt of vm4 succeeds as a recovery of case A: managedBy kept, the missing spotOrg tag written back.
// 'drift-b'               = re-adopt of vm4 (an on-demand box with no ownership tags) succeeds as case B: managedBy and spotOrg written back.
// 'drift-ambiguous'       = re-adopt answers 409 `ownership-ambiguous` (+ a `re-adopt-refused` row): the app cannot decide who owns the machine.
// 'drift-refused-<reason>' = re-adopt answers 409 `readopt-refused` with that reason's §14.5 words, one scenario per reason.
// 'drift-unknown-write'   = re-adopt's tag write has no answer: 409 `ownership-write-unconfirmed`; the box STAYS quarantined and its detail
//                           carries an `ownershipOperation` in state `change-unconfirmed`.

export const SCENARIOS: Scenario[] = [
  'healthy', 'empty', 'error', 'capacity', 'quota', 'over-budget', 'near-budget', 'create-in-flight', 'yearly-plan',
  'delete-partial', 'delete-unknown', 'delete-failed', 'delete-busy', 'kept-disks-edge', 'box-ops-many', 'box-ops-finished',
  'delete-running', 'kept-disk-stuck', 'spend-off', 'kept-disk-not-deleted',
  'express-upgrade', 'provider-refused', 'provider-unknown', 'admin-required', 'start-accepted',
  'idle-desired-stopped', 'idle-boot-grace', 'idle-lease', 'idle-stale', 'idle-grace',
  'templates-empty', 'templates-two', 'template-reference-consumed', 'template-disk-replaced',
  'create-journal-lost-answer', 'create-failed-safely', 'template-disk-held', 'disk-identity-missing', 'create-attempt-reaped-unresolved',
  'kept-disk-hold-release-offered', 'kept-disk-hold-confirm-gone', 'kept-disk-hold-refused',
  'ownership-running', 'ownership-unconfirmed', 'ownership-unfinished',
  'drift-a', 'drift-b', 'drift-ambiguous', 'drift-unknown-write',
  'aws-accounts', 'aws-machines',
  'assistant-off', 'assistant-limit',
  ...READOPT_REFUSAL_REASONS.map(refusalScenarioOf),
];

let current: Scenario = (localStorage.getItem('mock.scenario') as Scenario) || 'healthy';

export function getScenario(): Scenario {
  return current;
}
export function setScenario(s: Scenario): void {
  current = s;
  localStorage.setItem('mock.scenario', s);
}
