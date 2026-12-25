// Mock parity for MS-CONNECT-REMEDIATION (2026-10-04): "Finish setup" (resume-setup), the lost-link re-issue
// (reauthorize) and the second administrator's page (handoff/session, handoff/authorize and its follow-up steps).
//
// KEPT OUT OF handlers.ts ON PURPOSE: these routes live in their own module and answer ONLY for their own demo
// attempts; every other request falls through to `handle`. A demo GRANT completes through handlers.ts's one completion
// (`completeMockExpressGrant`), so it saves an account in the shared store like any other grant (GRANT-1 round 5).
// Like the rest of the mock, nothing here invents a real Microsoft address: a step that would send the browser to
// Microsoft is simulated as already completed.
import type { ExpressConnectAttemptV1, DiscoveryResultV1, ExpressGrantPreviewV3 } from '@idlezero/contracts';
import {
  cancelMockExpressSetup, discoverRefusal, discoverSubscriptionRefusal, expressAttemptView, grantConflict, handoffMockExpressSetup, mockGrantClaimable,
  mockOwnerExpressAttempts, reauthorizeMockExpressSetup, resumeMockExpressSetup, runMockExpressGrant, setMockAttemptFacts, type MockResult,
} from './handlers';
import { EXPRESS_DTO, validateDto } from './express-dto';
import { can, getRole } from './roles';
import { getScenario } from './scenarios';
import {
  CHOOSE_FRESH_SCOPE, GRANT_NOT_READY, demoDigest, MOCK_EXPRESS_CLIENT, SCOPE_REFUSED, isResourceGroupScope, mockPreviewV3, mockProviderAdvisory, mockProviderStep, previewRefusal,
} from './express-grant';

const ok = (body: unknown): MockResult => ({ status: 200, body });
/** The administrator page's POST routes have no @HttpCode (express-handoff.controller.ts): Nest answers 201 (R11W-3). */
const created = (body: unknown): MockResult => ({ status: 201, body });
const err = (status: number, error: string): MockResult => ({ status, body: { error, message: error } });

const TENANT = 'aaaaaaaa-1111-2222-3333-444444444444';
const SUBSCRIPTION = '11111111-2222-3333-4444-555555555555';
const SCOPE = `/subscriptions/${SUBSCRIPTION}/resourceGroups/rg-dev`;
/** The target of the 'express-upgrade' fixture "Older permissions (mock)" (handlers.ts), for ea-already-connected-demo. */
const LEGACY_SCOPE = '/subscriptions/dddddddd-1111-2222-3333-444444444444/resourceGroups/rg-legacy';
const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString();

function base(attemptId: string, over: Partial<ExpressConnectAttemptV1>): ExpressConnectAttemptV1 {
  return { v: 2, attemptId, orgId: 'o1', accountId: '', pendingAccount: { name: 'Development (mock)' },
    state: 'granting', pendingExchange: null, failureReason: null, handoffId: null, evidence: null,
    consentedTenantId: TENANT, startedAt: at(180), updatedAt: at(120), ...over };
}

const CLIENT = MOCK_EXPRESS_CLIENT; // the one application identity every mock express route uses
/** A review saved BEFORE GRANT-1 (v2): it still displays, and the grant refuses it (its digest no longer recomputes). */
const legacyPreview = (scope: string) => ({ v: 2 as const, tenantId: TENANT, clientId: CLIENT, scope,
  costScope: `/subscriptions/${SUBSCRIPTION}`, machineActions: ['Microsoft.Compute/virtualMachines/read'],
  costActions: ['Microsoft.CostManagement/query/read'], digest: demoDigest(`pre-GRANT-1 review ${scope}`) });
/** The current (manifest-v2) review, built like the API's — these demo setups are new connections. */
const preview = (scope: string): ExpressGrantPreviewV3 =>
  mockPreviewV3({ tenantId: TENANT, clientId: CLIENT, subscriptionId: SUBSCRIPTION, scope, connectedBefore: false });

const discovery = (): DiscoveryResultV1 => ({ v: 1, subscriptionId: SUBSCRIPTION, visibleResourceGroups: ['rg-dev', 'rg-test'],
  ...mockProviderAdvisory(getScenario()), observedAt: new Date().toISOString(),
  subscriptions: [{ subscriptionId: SUBSCRIPTION, displayName: 'Pay-as-you-go (mock)' }] });
const visibleScope = (scope: string) => /^\/subscriptions\/([^/]+)(?:\/resourceGroups\/([^/]+))?$/.exec(scope);
/** The API's scope rules: a scope from discovery, and a resource group only (SCOPE=RG). Returns the refusal or null. */
function scopeRefusal(scope: string | undefined): string | null {
  const parsed = scope ? visibleScope(scope) : null;
  if (!parsed || parsed[1] !== SUBSCRIPTION || (parsed[2] && !['rg-dev', 'rg-test'].includes(parsed[2]))) return CHOOSE_FRESH_SCOPE;
  return isResourceGroupScope(scope!) ? null : SCOPE_REFUSED;
}
/**
 * A grant the API would complete — through the SAME completion as the main handlers (5W2-B2), so the demo saves an
 * account with its express summary and the wizard can go on to check it. The new-connection preflight comes first.
 */
function granted(attempt: ExpressConnectAttemptV1): { attempt: ExpressConnectAttemptV1 } | { refused: MockResult } {
  const refused = grantConflict(attempt);
  return refused ? { refused } : { attempt: runMockExpressGrant({ ...attempt }) };
}

/**
 * The demo setups. `retryable` / `resumable` are never stored: the shared view derives them from each record and its
 * facts (handlers.ts `expressAttemptView`), so a demo can never show a flag its state contradicts (R9W-B2).
 */
function seed(): Record<string, ExpressConnectAttemptV1> {
  // Facts the API keeps off the view: which demos still hold their Microsoft authorization, and resume reservations.
  setMockAttemptFacts('ea-review-demo', { azureToken: true });
  setMockAttemptFacts('ea-resume-pending-demo', { pendingResumeUntil: Date.now() + 60 * 60_000 });
  setMockAttemptFacts('ea-resume-lapsed-demo', { pendingResumeUntil: Date.now() - 60_000 });
  // R11W-4: two grants still recorded as RUNNING, both holding their Microsoft authorization — one whose owner went away
  // (its lease ran out a minute ago: the claim takes it over) and one whose lease is live (the claim refuses it). The
  // live lease is long rather than the API's 120 s so the demo cannot lapse while it is being looked at.
  setMockAttemptFacts('ea-running-lapsed-demo', { azureToken: true, operationLeaseUntil: Date.now() - 60_000 });
  setMockAttemptFacts('ea-running-live-demo', { azureToken: true, operationLeaseUntil: Date.now() + 60 * 60_000 });
  const stopped = (minutesAgo: number) => ({ state: 'partial' as const, failureReason: 'expired' as const, scope: SCOPE, preview: legacyPreview(SCOPE),
    operation: { status: 'partial', journal: [{ key: 'machine', scope: SCOPE, roleDefinitionId: 'mock-role', assignmentId: 'mock-assignment',
      principalId: 'mock-principal', stage: 'verified' as const, ownership: 'created' as const, at: at(minutesAgo) }] } });
  const running = (name: string) => ({ pendingAccount: { name }, scope: SCOPE, preview: preview(SCOPE), startedAt: at(6), updatedAt: at(4),
    operation: { status: 'running', journal: [{ key: 'machine', scope: SCOPE, roleDefinitionId: 'mock-role', assignmentId: 'mock-assignment',
      principalId: 'mock-principal', stage: 'planned' as const, ownership: 'unknown' as const, at: at(4) }] } });
  return {
    'ea-running-lapsed-demo': base('ea-running-lapsed-demo', running('Interrupted grant (mock)')),
    'ea-running-live-demo': base('ea-running-live-demo', running('Grant in progress (mock)')),
    // R9W-B3: "Finish setup" is being completed in another tab right now — a LIVE reservation hides it (the API's
    // isResumable) — and one whose reservation lease lapsed (that tab went away), which shows it again.
    'ea-resume-pending-demo': base('ea-resume-pending-demo', stopped(70)),
    'ea-resume-lapsed-demo': base('ea-resume-lapsed-demo', stopped(80)),
    // A grant that stopped halfway hours ago: its window and token are gone, so only "Finish setup" remains.
    'ea-partial-demo': base('ea-partial-demo', { state: 'partial', failureReason: 'expired', scope: SCOPE, preview: legacyPreview(SCOPE),
      operation: { status: 'partial', journal: [{ key: 'machine', scope: SCOPE,
        roleDefinitionId: 'mock-role', assignmentId: 'mock-assignment', principalId: 'mock-principal', stage: 'verified',
        ownership: 'created', at: at(150) }] } }),
    // A setup whose Microsoft page was lost (reload, closed tab): the same setup continues.
    'ea-lost-link-demo': base('ea-lost-link-demo', { state: 'awaiting-admin-consent', pendingExchange: 'authorization-code',
      consentedTenantId: null, startedAt: at(5), updatedAt: at(5) }),
    // GRANT-1: a setup back from Microsoft with its resource group already chosen — the page re-reads it and shows the
    // current (manifest-v2) review: grouped permissions, providers, warnings, and the discovery advisory.
    'ea-review-demo': base('ea-review-demo', { suggestedScope: SCOPE, startedAt: at(2), updatedAt: at(2) }),
    // GRANT-1 W2: the setup's target lease ran out before its next Azure change; nothing further was started.
    'ea-timed-out-demo': base('ea-timed-out-demo', { state: 'recovery-required', failureReason: 'timed-out', scope: SCOPE, preview: preview(SCOPE),
      operation: { status: 'recovery-required', journal: [{ key: 'machine', scope: SCOPE,
        roleDefinitionId: 'mock-role', assignmentId: 'mock-assignment', principalId: 'mock-principal', stage: 'verified',
        ownership: 'created', at: at(15) }] } }),
    // GRANT-1 W2: another setup took over the target lease and has saved nothing yet — this one stays finishable.
    'ea-taken-over-demo': base('ea-taken-over-demo', { state: 'recovery-required', failureReason: 'taken-over', scope: SCOPE, preview: preview(SCOPE),
      operation: { status: 'recovery-required', journal: [{ key: 'machine', scope: SCOPE,
        roleDefinitionId: 'mock-role', assignmentId: 'mock-assignment', principalId: 'mock-principal', stage: 'verified',
        ownership: 'created', at: at(18) }] } }),
    // GRANT-1 round 5: a stopped NEW setup for a target that is already connected — under 'express-upgrade' its target
    // (rg-legacy) holds the "Older permissions (mock)" account, so "Finish setup" marks it superseded instead.
    'ea-already-connected-demo': base('ea-already-connected-demo', { state: 'partial', failureReason: 'expired', scope: LEGACY_SCOPE,
      preview: legacyPreview(LEGACY_SCOPE), operation: { status: 'partial', journal: [{ key: 'machine',
        scope: LEGACY_SCOPE, roleDefinitionId: 'mock-role', assignmentId: 'mock-assignment', principalId: 'mock-principal', stage: 'verified',
        ownership: 'created', at: at(90) }] } }),
    // GRANT-1 W2: completion found a connection for the same target already saved; nothing is left to finish.
    'ea-superseded-demo': base('ea-superseded-demo', { state: 'recovery-required', failureReason: 'superseded', scope: SCOPE,
      preview: preview(SCOPE), operation: { status: 'recovery-required', journal: [{ key: 'machine',
        scope: SCOPE, roleDefinitionId: 'mock-role', assignmentId: 'mock-assignment', principalId: 'mock-principal', stage: 'verified',
        ownership: 'preexisting', at: at(20) }], providerJournal: mockProviderStep(SUBSCRIPTION, 'healthy', new Date(Date.now() - 20 * 60_000)).journal } }),
  };
}

let attempts = seed();
let guest: ExpressConnectAttemptV1 = base('ea-guest-demo', { state: 'awaiting-subscription-admin', pendingExchange: 'authorization-code',
  handoffId: 'mock-handoff', startedAt: at(30), updatedAt: at(30) });
let sequence = 0;
/**
 * R7W-B2: which setups hold a FRESH discovery snapshot (the API stores one on the attempt). Discovery clears the scope
 * and review; choosing a scope needs a snapshot — so a review from before a re-discovery can never be granted.
 */
const GUEST = 'guest';
let discovered = new Set<string>();

/** Restore the demo attempts (the mock bar's reset and tests). */
export function resetExpressRemediationMock(): void {
  attempts = seed(); sequence = 0; discovered = new Set();
  guest = base('ea-guest-demo', { state: 'awaiting-subscription-admin', pendingExchange: 'authorization-code',
    handoffId: 'mock-handoff', startedAt: at(30), updatedAt: at(30) });
}

/** The second administrator's routes (public: their own cookie, origin and header in the real API). */
function handleGuest(method: string, path: string, body: unknown): MockResult | null {
  const route = /^\/mt\/express\/handoff\/(session|authorize|discover|scope|grant)$/.exec(path)?.[1];
  if (!route) return null;
  if (route === 'session' && method === 'GET') return ok(expressAttemptView(guest));
  if (method !== 'POST') return err(405, 'method not supported');
  // The administrator page's own DTOs (express-handoff.controller.ts), checked before the handler (R10W-B2).
  { const dto = route === 'discover' ? EXPRESS_DTO.discover : route === 'scope' ? EXPRESS_DTO.guestScope : route === 'grant' ? EXPRESS_DTO.grant : null;
    const invalid = dto ? validateDto(body, dto) : null; if (invalid) return invalid; }
  if (route === 'authorize') {
    if (guest.state !== 'awaiting-subscription-admin') return err(400, 'no live administrator handoff');
    guest = { ...guest, state: 'granting', pendingExchange: null, updatedAt: new Date().toISOString() }; // simulated sign-in
    setMockAttemptFacts(guest.attemptId, { azureToken: true });
    return created(expressAttemptView(guest));
  }
  if (route === 'discover') {
    const requested = (body as { subscriptionId?: string } | undefined)?.subscriptionId;
    { const refused = discoverRefusal(guest, requested) ?? discoverSubscriptionRefusal(requested, [SUBSCRIPTION]); if (refused) return refused; }
    guest = { ...guest, scope: null, preview: null, updatedAt: new Date().toISOString() }; // a new snapshot voids the old review
    discovered.add(GUEST);
    return created(discovery());
  }
  if (route === 'scope') {
    const scope = (body as { scope?: string } | undefined)?.scope;
    if (guest.state !== 'granting' || guest.operation || !discovered.has(GUEST)) return err(400, CHOOSE_FRESH_SCOPE);
    const refusal = scopeRefusal(scope);
    if (refusal) return err(400, refusal);
    guest = { ...guest, scope, preview: preview(scope!), updatedAt: new Date().toISOString() };
    return created(expressAttemptView(guest));
  }
  if (guest.state === 'granted') return created(expressAttemptView(guest));
  const refusal = previewRefusal(guest.preview, (body as { previewDigest?: unknown } | undefined)?.previewDigest, guest.scope, preview);
  if (refusal) return err(400, refusal);
  if (!mockGrantClaimable(guest)) return err(400, GRANT_NOT_READY); // the claim's conditions (R10W-B1)
  const done = granted(guest);
  if ('refused' in done) return done.refused;
  guest = done.attempt;
  return created(expressAttemptView(guest));
}

/** Answers this module's demo routes; returns null for everything else so `handle` serves it. */
export function handleExpressRemediation(method: string, rawPath: string, body: unknown): MockResult | null {
  const path = rawPath.split('?')[0];
  // The org's attempt list includes EVERY setup the dispatcher answers for — these demos, the administrator page's and
  // the owner-created ones (R8W-B2 sweep); before, the demos and the guest setup were invisible in it.
  if (path === '/mt/express' && method === 'GET') {
    if (!can('accounts.manage', getRole())) return err(403, 'org-admin required');
    return ok([...Object.values(attempts), guest, ...mockOwnerExpressAttempts()].map(expressAttemptView));
  }
  const guestResult = handleGuest(method, path, body);
  if (guestResult) return guestResult;
  const found = /^\/mt\/express\/([^/]+)(?:\/(resume-setup|reauthorize|handoff|discover|scope|grant|abandon))?$/.exec(path);
  if (!found || !attempts[found[1]]) return null;
  if (!can('accounts.manage', getRole())) return err(403, 'org-admin required');
  const [, id, action] = found;
  const attempt = attempts[id];
  const now = new Date().toISOString();
  if (method === 'POST') {
    const dto = action === 'discover' ? EXPRESS_DTO.discover : action === 'scope' ? EXPRESS_DTO.chooseScope : action === 'grant' ? EXPRESS_DTO.grant
      : action === 'abandon' ? EXPRESS_DTO.abandon : null;
    const invalid = dto ? validateDto(body, dto) : null; if (invalid) return invalid;
  }
  if (!action) return method === 'GET' ? ok(expressAttemptView(attempt)) : err(405, 'method not supported');
  if (method !== 'POST') return err(405, 'method not supported');
  // "Finish setup" through the ONE shared resume (handlers.ts), which every mock route uses (R8W-B2).
  if (action === 'resume-setup') return resumeMockExpressSetup(attempts, id, `ea-resumed-${++sequence}`);
  // The re-issued sign-in and the handoff through the SAME rules every mock route uses (handlers.ts, R12W).
  if (action === 'reauthorize') return reauthorizeMockExpressSetup(attempt);
  if (action === 'handoff') return handoffMockExpressSetup(attempt);
  if (action === 'discover') {
    const requested = (body as { subscriptionId?: string } | undefined)?.subscriptionId;
    { const refused = discoverRefusal(attempt, requested) ?? discoverSubscriptionRefusal(requested, [SUBSCRIPTION]); if (refused) return refused; }
    attempts[id] = { ...attempt, scope: null, preview: null, updatedAt: now }; // discovery invalidates an earlier review
    discovered.add(id);
    return ok(discovery());
  }
  if (action === 'scope') {
    const scope = (body as { scope?: string } | undefined)?.scope;
    if (attempt.state !== 'granting' || attempt.operation || !discovered.has(id)) return err(400, CHOOSE_FRESH_SCOPE);
    const refusal = scopeRefusal(scope);
    if (refusal) return err(400, refusal);
    attempts[id] = { ...attempt, scope, preview: preview(scope!), updatedAt: now };
    return ok(expressAttemptView(attempts[id]));
  }
  if (action === 'grant') {
    if (attempt.state === 'granted') return ok(expressAttemptView(attempt));
    const refusal = previewRefusal(attempt.preview, (body as { previewDigest?: unknown } | undefined)?.previewDigest, attempt.scope, preview);
    if (refusal) return err(400, refusal);
    if (!mockGrantClaimable(attempt)) return err(400, GRANT_NOT_READY); // the claim's conditions (R10W-B1)
    const done = granted(attempt);
    if ('refused' in done) return done.refused;
    attempts[id] = done.attempt;
    return ok(expressAttemptView(attempts[id]));
  }
  // abandon — the API's cancellation transitions (handlers.ts `cancelMockExpressSetup`), not a blanket `abandoned`.
  attempts[id] = cancelMockExpressSetup({ ...attempt });
  return ok(expressAttemptView(attempts[id]));
}
