import { stopCauseNotice } from '@idlezero/contracts';
import { CONNECTION_SCREEN_NAMES, DOMAIN_SCREEN_NAMES, NEW_CONNECTION_GENERATION, NEW_DOMAIN_GENERATION } from '@idlezero/contracts';
import { isStartOperatorAction, START_OPERATOR_ACTIONS } from '@idlezero/contracts';
import { stripeCurrencyInfo, type RefundHoldReviewV1, type RefundLocalDecisionV1, type AzureInteractiveConnectionV1, type AzureInteractiveConfigureV1, type ExpressConnectAttemptV1, type MtConnectorHealthV1 } from '@idlezero/contracts';
// Mock request handlers (PROTOTYPE-PLAN §1/§2): map every /api/* call onto the
// shared dataset, applying the active scenario + RBAC. Mutations update `db` and
// append an audit row (the side-effect engine, lite — notify/cascade grow later).
import { MOCK_EVENT_SOURCES, MOCK_DELIVERIES, MOCK_PREREQS, mockCreated } from './event-sources';
import type { CloudConnectionV1, EventSourceView, IngestAuthMode } from '@idlezero/contracts';
import type { DomainBoxHostV1, MtDomainV1 } from '@idlezero/contracts';
import { audit, db, nextId, resetDb } from './data';
// LIFE-1 W6: the per-box disk store and the box-lifecycle routes (journaled delete, Box operations, kept disks)
import { DISK_RATE, diskCost, disksFor, newDataDisk, publicDisks, resetDisks, vmDisks, zonesOf } from './disks';
import {
  attachExistingDisk, boxDeleting, deleteBox, fencedRefusal, handleBoxLifecycle, keepDetachedDisk, NOT_CREATED_BY_APP,
  openOpFor, resetBoxLifecycle, type LifecycleDeps,
} from './box-lifecycle';
// REQ-BOX-TEMPLATE: box templates, the delete receipt and the journaled create (design/BOX-TEMPLATES-DESIGN.md §3.2, §5)
import {
  afterBoxDelete, attemptRows, createMetaFor, createReplay, deleteReceiptGate, failedAfterReservation, handleBoxTemplates,
  recordCreated, resetBoxTemplates, templateKeptDiskGate, templatesLiveGateOn, withNoAttemptMarker, withTemplateKeptDisks,
  type TemplateDeps,
} from './box-templates';
import { getScenario, type Scenario } from './scenarios';
import {
  AMBIGUOUS_BODY, CONDITION_OF, REFUSAL_WORDS, holdOwnershipOp, newMockOperationId, ownershipConflict, ownershipViewFor,
  finishReadopt, finishRelease, ownershipReceiptFor, rememberOwnershipReceipt, refusalBody, refusalReasonOf, resetOwnershipMock, unconfirmedBody, unconfirmedUntil,
} from './ownership';
import { can, getPlatformAdmin, getRole } from './roles';
import { SIZE_CATALOG, vmSizeCategory } from '@idlezero/contracts'; // C3/M16 size mocks derive from the shared catalog + category fn
// billing plan parity: the mock's entitlement table derives from the SAME shared catalog the UI shows (§4.0 — no drift)
import { PLAN_CATALOG_V1, PLAN_TIER_ORDER_V1, smallestTierForServersV1, type PlanTierV1 } from '@idlezero/contracts';
import { resolveBillingInterval, type BillingInterval } from '@idlezero/contracts'; // the SAME period rule the api applies
import { TOGGLEABLE_CAPABILITIES, type CapabilityStatusV1, type CapabilityGrantState, type ToggleableCapabilityKey } from '@idlezero/contracts';
import { EXPRESS_EXCLUDED_BUNDLES, requiredCapability, type ExpressProviderResultV1 } from '@idlezero/contracts';
import { EXPRESS_DTO, validateDto } from './express-dto';
// GRANT-1: the manifest-v2 preview, SCOPE=RG refusal, provider step and account summary — shared with express-remediation.ts.
import {
  BOUND_REFUSAL, MOCK_EXPRESS_CLIENT, NOT_RESUMABLE, REAUTH_KEEPS_SUBSCRIPTION, CHOOSE_FRESH_SCOPE, DISCOVERY_REFUSED, EXPRESS_V1_CANNOT_CREATE, GRANT_NOT_READY, SCOPE_REFUSED, boundScopeOf, expressV1MissingReason,
  mockExpressStatus, mockPreviewV3, mockProviderAdvisory, mockProviderStep, previewRefusal, recordGrant, type MockExpressGrantRecord,
} from './express-grant';

/** Demo state only: never contacts Microsoft or Azure and never contains credentials. */
const mockExpressAttempts: Record<string, ExpressConnectAttemptV1> = {
  'ea-handoff-demo': { v:2, attemptId:'ea-handoff-demo', orgId:'o1', accountId:'', pendingAccount:{name:'Example Azure'},
    state:'awaiting-subscription-admin', pendingExchange:null, failureReason:null, handoffId:'hf-demo', evidence:null,
    consentedTenantId:'aaaaaaaa-1111-2222-3333-444444444444', startedAt:'2026-09-09T08:00:00.000Z', updatedAt:'2026-09-09T08:00:00.000Z' },
};
type MockExpressAccount = { id:string; name:string; subscriptionId:string; azureTenantId:string; source:'express-app';
  cloud:'azure'; identity:string; tier:string; scopeRg:string|null; clientId:string; health:'healthy'|'degraded';
  healthStatus:'unchecked'|'ok'|'cost-blocked'; healthDetail:string; lastTokenOkAt:string|null; lastRoleOkAt:string|null;
  lastCostOkAt:string|null; lastCostError:string|null; lastCostErrorCategory:'forbidden'|'transient'|null; lastCostRetryAt?:string|null }
  & MockExpressGrantRecord & { express?: import('@idlezero/contracts').MtAccountExpressStatusV1 };
// Created in the session by a simulated grant — which installs the current permission set (manifest v2).
const mockExpressAccounts: MockExpressAccount[] = [];
const mockExpressClient = MOCK_EXPRESS_CLIENT;
/**
 * GRANT-1 W4 fixtures, listed only under the 'express-upgrade' scenario (scenarios.ts): one account per accounts-screen
 * mark. Their own subscription, so a session connection on the default one never collides with them.
 */
const EXPRESS_FIXTURE_SUBSCRIPTION = 'dddddddd-1111-2222-3333-444444444444';
function seedExpressFixtures(): MockExpressAccount[] {
  const at = new Date(Date.now() - 3 * 3600_000).toISOString();
  const base = (id: string, name: string, scopeRg: string | null): MockExpressAccount => ({ id, name, subscriptionId: EXPRESS_FIXTURE_SUBSCRIPTION,
    azureTenantId: 'aaaaaaaa-1111-2222-3333-444444444444', source: 'express-app', cloud: 'azure', identity: 'Microsoft application (mock)', tier: '—',
    scopeRg, clientId: mockExpressClient, health: 'healthy', healthStatus: 'ok', healthDetail: 'Simulated current access check',
    lastTokenOkAt: at, lastRoleOkAt: at, lastCostOkAt: at, lastCostError: null, lastCostErrorCategory: null });
  const refused: ExpressProviderResultV1 = { namespace: 'Microsoft.Network', subscriptionId: EXPRESS_FIXTURE_SUBSCRIPTION, observedState: 'NotRegistered',
    outcome: 'refused-forbidden', dispatch: 'sent', observedAt: at, observedBy: 'administrator', unresolvedRefusal: 'refused-forbidden' };
  const registered: ExpressProviderResultV1 = { namespace: 'Microsoft.Compute', subscriptionId: EXPRESS_FIXTURE_SUBSCRIPTION, observedState: 'Registered',
    outcome: 'registered', dispatch: 'none', observedAt: at, observedBy: 'administrator', unresolvedRefusal: null };
  return [
    base('express-v1', 'Older permissions (mock)', 'rg-legacy'), // connected before GRANT-1: manifest v1
    base('express-whole-sub', 'Whole subscription (mock)', null), // v1, and v2 is granted at a resource group only
    { ...base('express-setup', 'Provider setup unfinished (mock)', 'rg-setup'), expressManifestVersion: 2,
      providerReadiness: { 'Microsoft.Compute': registered, 'Microsoft.Network': refused } },
  ];
}
let expressFixtureAccounts = seedExpressFixtures();
/** The express accounts the current scenario can see; every express route resolves through this one list. */
/** The 'aws-accounts' scenario's saved AWS connections (shape: @idlezero/contracts CloudConnectionV1). Simulated records only. */
const mockAwsAccounts = (): CloudConnectionV1[] => {
  const at = '2026-12-01T09:00:00.000Z';
  const tag = { key: 'spotOrg' as const, value: 'org-demo' };
  const base = { provider: 'aws' as const, status: 'connected' as const, generation: 1, createdAt: at, verifiedAt: at, firstInventoryAt: at,
    errorCode: null, capabilities: { inventory: true as const, power: true, cost: false as const, automation: true } };
  return [
    { ...base, id: 'aws-conn-prod', name: 'aws-prod', scopeId: '123456789012', regions: ['eu-central-1'],
      awsControl: { status: 'verified', ownershipTag: tag, verifiedAt: at },
      awsBilling: { status: 'trust-verified', ownershipTag: tag, trustVerifiedAt: at, verification: 'trust-only' },
      awsSchedule: { status: 'verified', ownershipTag: tag, verifiedAt: at } },
    { ...base, id: 'aws-conn-staging', name: 'staging', scopeId: '210987654321', regions: ['us-east-1'],
      awsControl: { status: 'verified', ownershipTag: tag, verifiedAt: at },
      awsSchedule: { status: 'verified', ownershipTag: tag, verifiedAt: at } },
  ];
};
/**
 * The 'aws-machines' scenario's AWS reads (shapes: @idlezero/contracts CloudInventoryV1 / CloudVmDetailsV1 / CloudPowerPendingV1 /
 * CloudScheduleViewV1). aws-prod holds `web-demo` (running, on-demand: read-only) and `build-01` (stopped, persistent Spot
 * with persistent root storage: power and active hours eligible); staging's inventory read fails like a busy connection check.
 */
const MOCK_AWS_AT = '2026-12-05T09:30:00.000Z';
const mockAwsInstances = [
  { id: 'arn:aws:ec2:eu-central-1:123456789012:instance/i-0d3e5a7c9b1f20001', name: 'web-demo', location: 'eu-central-1', state: 'running', spot: false, machineType: 't3.large' },
  { id: 'arn:aws:ec2:eu-central-1:123456789012:instance/i-0b2a4c6e8d0f30002', name: 'build-01', location: 'eu-central-1', state: 'stopped', spot: true, machineType: 'm6i.xlarge' },
];
function mockAwsMachineRead(conn: CloudConnectionV1, read: string, resourceId: string | null): MockResult {
  if (conn.id !== 'aws-conn-prod') return err(409, 'The connection check is busy or the provider did not answer. Try again later.');
  if (read === 'inventory') {
    return ok({ resources: mockAwsInstances.map(({ machineType: _t, ...r }) => r), complete: true, errors: [], asOf: MOCK_AWS_AT });
  }
  const vm = mockAwsInstances.find((r) => r.id === resourceId);
  if (!vm) return err(404, 'VM not found in this connection');
  if (read === 'vm') {
    return ok({
      connectionId: conn.id, generation: conn.generation, provider: 'aws', id: vm.id, name: vm.name, location: vm.location, state: vm.state,
      machineType: vm.machineType, provisioning: vm.spot ? 'spot' : 'regular', rootStorage: 'persistent', localStorage: 'absent', asOf: MOCK_AWS_AT,
      management: { power: vm.spot ? 'enabled' : 'not-enabled', eligibility: 'not-assessed' },
      ...(vm.spot ? { awsPowerFacts: { spotRequestType: 'persistent', spotRequestState: 'disabled', stopProtection: 'disabled' } } : {}),
    });
  }
  if (read === 'power-pending') return ok({ version: 0, pending: null });
  return ok({
    connectionId: conn.id, generation: conn.generation, resourceId: vm.id, commandVersion: 0, available: true, code: null, revision: 'mock-rev-1',
    schedule: { enabled: true, openUk: '08:00', closeUk: '20:00', days: [1, 2, 3, 4, 5], tz: 'Europe/Berlin' },
    manualOverride: 'none', manualOverrideUntil: null, authority: 'approved', pending: null, observedAt: MOCK_AWS_AT,
  });
}
const expressRows = (): MockExpressAccount[] => getScenario() === 'express-upgrade' ? [...expressFixtureAccounts, ...mockExpressAccounts] : mockExpressAccounts;
/**
 * The row the accounts routes answer with, carrying the API's `express` summary recomputed from the stored grant. The
 * STORED object is returned (as for every mock account row), so an in-memory seed made through a read reaches the store;
 * its two grant fields ride along as mock-only extras the screens never read.
 */
function expressView(row: MockExpressAccount): MockExpressAccount {
  row.express = mockExpressStatus(row);
  return row;
}
/** The discovery SNAPSHOT per attempt (the API stores it on the attempt): its subscription and the groups it listed. */
const mockExpressDiscovery: Record<string, { subscriptionId: string; groups: string[] }> = {};

/**
 * R9W-B2/B3 — the API-internal facts of each mock express setup that the view DERIVES `retryable` / `resumable` from,
 * kept OUT of the attempt record so no response can carry a stale flag: whether the setup still holds its Microsoft
 * authorization (the API's `azureToken`; cleared by a handoff and by a cancellation), whether a cancellation was asked
 * for (`operation.cancellationRequested`), a PENDING resume reservation with its lease end (`resumedBy: pending:…`),
 * and the running grant's lease end (`operation.leaseUntil`, R11W-4) — which the API's view never shows either.
 */
interface MockAttemptFacts { azureToken: boolean; cancelled?: boolean; pendingResumeUntil?: number; operationLeaseUntil?: number }
const attemptFacts = new Map<string, MockAttemptFacts>();
/** Pure mock projection, checked against the real API countdown in parity tests. */
export function mockStartBackoff(cls: string | null, failures: number, at: number | null, now: number) {
  const flat = isStartOperatorAction(cls) || ['quota', 'spot_price_too_low', 'sku_region_unavailable'].includes(cls ?? '');
  const interval = flat ? 30 * 60_000 : (cls === 'capacity' || cls === 'transient') && failures > 0 ? Math.min(60_000 * 2 ** (failures - 1), 30 * 60_000) : 0;
  const ends = (at ?? 0) + interval;
  const active = at !== null && Number.isFinite(at) && interval > 0 && now < ends;
  return { retryCount: failures, backoffActive: active, nextRetryAt: active ? new Date(ends).toISOString() : null };
}

export function setMockAttemptFacts(id: string, facts: Partial<MockAttemptFacts>): void {
  attemptFacts.set(id, { azureToken: false, ...attemptFacts.get(id), ...facts });
}
const factsOf = (id: string): MockAttemptFacts => attemptFacts.get(id) ?? { azureToken: false };

/** The API's `isResumable` (express-connect.service.ts), from the record and its facts. */
function mockIsResumable(a: ExpressConnectAttemptV1, now = Date.now()): boolean {
  const pending = factsOf(a.attemptId).pendingResumeUntil;
  const reserved = !!a.resumedBy || (pending != null && pending > now);
  return (a.state === 'partial' || a.state === 'recovery-required') && !reserved && a.failureReason !== 'superseded'
    && a.failureReason !== 'name-taken' && a.operation?.status !== 'running' && !!a.scope && !!a.consentedTenantId;
}
/**
 * The API's grant CLAIM (`express-grant-operation.repo.ts` claim): a claimable state (granting, partial,
 * recovery-required), the setup window still open (a lapsed one reads `expired` in the mock's records), the Microsoft
 * authorization still held, no cancellation asked for, and no grant HOLDING the setup — no operation, one that is not
 * running, or a running one whose lease has run out (its owner went away: R11W-4, the claim's `operation.leaseUntil <=
 * now` branch). A running operation with no recorded lease is treated as held: absence is never taken as lapsed. (The
 * claim's digest condition is the grant route's earlier preview check; every mock setup is schema v2.) EVERY grant
 * route refuses what this refuses (R10W-B1).
 */
export function mockGrantClaimable(a: ExpressConnectAttemptV1, now = Date.now()): boolean {
  const f = factsOf(a.attemptId);
  const held = a.operation?.status === 'running' && !(f.operationLeaseUntil != null && f.operationLeaseUntil <= now);
  return ['granting', 'partial', 'recovery-required'].includes(a.state) && a.failureReason !== 'expired' && f.azureToken
    && !f.cancelled && !held;
}
/**
 * The API's `toView` retryable rule: a recorded operation the claim would accept again — but NEVER a running one, even
 * with a lapsed lease (`toView` checks `!running` on its own; the claim's lease branch is not part of the view). Kept
 * as its own condition beside the claim so the two cannot drift together (R11W-4). (`superseded` and `name-taken` are
 * never retryable — the API's `endsSetup`; such a setup's grant is then refused by the create preflight, as in the API.)
 */
function mockIsRetryable(a: ExpressConnectAttemptV1): boolean {
  return !!a.operation && a.operation.status !== 'complete' && a.operation.status !== 'running' && a.failureReason !== 'superseded'
    && a.failureReason !== 'name-taken' && mockGrantClaimable(a);
}
/**
 * The ONE view of a mock express setup for every route: `retryable` and `resumable` are recomputed from the record and
 * its facts on every answer (never stored), and a pending reservation is not shown as `resumedBy` (as the API's view).
 * The stored record is returned, as every mock record is, so a test's seed through a read reaches the store.
 */
export function expressAttemptView(a: ExpressConnectAttemptV1): ExpressConnectAttemptV1 {
  a.retryable = mockIsRetryable(a);
  a.resumable = mockIsResumable(a);
  // As the API's view: always present, null unless a finished hand-over names the setup that took over.
  a.resumedBy = a.resumedBy && !a.resumedBy.startsWith('pending:') ? a.resumedBy : null;
  a.resumeOf = a.resumeOf ?? null;
  return a;
}

/**
 * The API's cancellation (`express-grant-operation.repo.ts` cancel): from any live state, a setup whose grant is running
 * becomes `cancellation-requested`; one with recorded progress `recovery-required` (still finishable); one with nothing
 * recorded `abandoned`. The held authorization is cleared. A finished setup (granted, failed, abandoned) is unchanged.
 */
export function cancelMockExpressSetup(a: ExpressConnectAttemptV1): ExpressConnectAttemptV1 {
  if (['granted', 'failed', 'abandoned'].includes(a.state)) return a;
  a.state = a.operation?.status === 'running' ? 'cancellation-requested' : (a.operation?.journal.length ?? 0) > 0 ? 'recovery-required' : 'abandoned';
  setMockAttemptFacts(a.attemptId, { azureToken: false, cancelled: true });
  a.updatedAt = new Date().toISOString();
  return a;
}

/**
 * R9W-B1/B4 — the requested subscription, checked BEFORE a discovery replaces the snapshot, on every route:
 *  · not an id (an empty string included) → 400 from the request check — `express-dto.ts`, run before this;
 *  · not one the signer can see → the API's adapter throws a plain Error ("choose a subscription from the discovered
 *    list"), which the global filter answers as a generic 500 "Internal server error" — the text never reaches a client.
 */
export function discoverSubscriptionRefusal(requested: string | null | undefined, visible: readonly string[]): MockResult | null {
  // The format (an empty string included) was already refused by the request check (express-dto.ts, R10W-B2); only
  // null/undefined — "no subscription named" — reach here without a value.
  if (requested == null) return null;
  if (!visible.includes(requested)) return { status: 500, body: { statusCode: 500, message: 'Internal server error' } };
  return null;
}

/**
 * The API's checks before a discovery replaces the snapshot (R8W-B1), for every route that discovers: the setup must be
 * authorized and not started (400); a re-authorization's saved connection must still bind (409); and a re-authorization
 * may only read its SAVED subscription (400 "Reauthorization must keep …"). Null when discovery may proceed.
 */
export function discoverRefusal(attempt: ExpressConnectAttemptV1, subscriptionId?: string | null): MockResult | null {
  if (attempt.state !== 'granting' || attempt.operation) return err(400, DISCOVERY_REFUSED);
  if (!attempt.accountId) return null;
  const row = expressRows().find((item) => item.id === attempt.accountId);
  if (!row) return err(409, BOUND_REFUSAL);
  if (subscriptionId && subscriptionId.toLowerCase() !== row.subscriptionId.toLowerCase()) return err(400, REAUTH_KEEPS_SUBSCRIPTION);
  return null;
}

/**
 * "Finish setup" — the ONE resume for every mock express setup, whichever route created it (R8W-B2), as the API's
 * `resumeSetup`: only a resumable setup (400 otherwise); a re-authorization must still bind to its account (409); a NEW
 * connection whose target is already saved is marked `superseded` in place; otherwise ONE linked setup opens with the
 * original target and name (or account binding), and the stopped one closes as `abandoned` pointing at it — so the
 * reservation cannot be used twice. The linked setup is placed in the SAME store, so the route that answered for the old
 * one answers for it too. The mock never invents a Microsoft address: the new sign-in is simulated as completed.
 */
export function resumeMockExpressSetup(store: Record<string, ExpressConnectAttemptV1>, id: string, newId: string): MockResult {
  const old = store[id];
  if (!old || !mockIsResumable(old)) return err(400, NOT_RESUMABLE);
  if (old.accountId) {
    const row = expressRows().find((item) => item.id === old.accountId);
    if (!row || !old.scope || boundScopeOf(row).toLowerCase() !== old.scope.toLowerCase()) return err(409, BOUND_REFUSAL);
  }
  const now = new Date().toISOString();
  if (!old.accountId && mockExpressAccountForTarget(old.consentedTenantId, old.scope)) {
    store[id] = { ...old, failureReason: 'superseded', updatedAt: now };
    setMockAttemptFacts(id, { pendingResumeUntil: undefined });
    return ok(expressAttemptView(store[id]));
  }
  const next: ExpressConnectAttemptV1 = { v: 2, attemptId: newId, orgId: old.orgId, accountId: old.accountId,
    pendingAccount: old.accountId ? null : { name: old.pendingAccount?.name ?? 'Azure' }, state: 'granting', pendingExchange: null,
    failureReason: null, handoffId: null, evidence: null, consentedTenantId: old.consentedTenantId, startedAt: now, updatedAt: now,
    resumeOf: id, ...(old.scope ? { suggestedScope: old.scope } : {}) };
  store[newId] = next;
  setMockAttemptFacts(newId, { azureToken: true }); // the new Microsoft sign-in is simulated as completed
  // completeResume: the stopped setup closes, pointing at the new one; its authorization is dropped.
  store[id] = { ...old, state: 'abandoned', resumedBy: newId, pendingExchange: null, updatedAt: now };
  setMockAttemptFacts(id, { azureToken: false, pendingResumeUntil: undefined });
  return ok(expressAttemptView(next));
}

/** The directory every mock Microsoft sign-in lands in (the seeded Microsoft connection's own directory). */
export const MOCK_DIRECTORY = 'aaaaaaaa-1111-2222-3333-444444444444';
/** Microsoft's fixed pseudo-directory for PERSONAL accounts (the API's `MSA_CONSUMERS_TENANT`, express-signin.ts). */
const PERSONAL_DIRECTORY = '9188040d-6c67-4c5b-b112-36a304b66dad';
const NOT_A_DIRECTORY = 'Enter an Azure directory ID or verified domain';

/**
 * R12W-1 — the start's directory checks, as the API's `start` makes them AFTER the account checks and BEFORE the name
 * preflight (express-connect.service.ts): a requested directory that is the personal-account pseudo-directory is refused
 * (the request check has already admitted only a GUID or a domain shape); the directory in use — a saved account's,
 * a Microsoft connection's, or the requested one — is then resolved: a GUID to itself (lower case), a domain through
 * Microsoft's lookup (`tenant-resolver.ts` toTenantId). The mock SIMULATES that lookup: a domain resolves to the mock
 * directory, except one under the reserved `.invalid` top-level domain (RFC 2606), which resolves to nothing — the
 * API's 400 "that Azure directory could not be resolved". With no directory at all the API signs in through `common`;
 * the mock's simulated sign-in lands in the mock directory.
 */
function mockStartDirectory(requested: string | null | undefined, inUse: string | undefined): string | MockResult {
  if (requested != null && requested.trim().toLowerCase() === PERSONAL_DIRECTORY) return err(400, NOT_A_DIRECTORY);
  const ref = inUse ?? (requested == null ? null : requested.trim().toLowerCase());
  if (ref === null) return MOCK_DIRECTORY;
  if (ref.toLowerCase() === PERSONAL_DIRECTORY) return err(400, NOT_A_DIRECTORY);
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(ref)) return ref.toLowerCase();
  return ref.toLowerCase().endsWith('.invalid') ? err(400, 'that Azure directory could not be resolved') : MOCK_DIRECTORY;
}

/**
 * R12W-2/3 — the API's `handoff` (express-connect.service.ts) for EVERY mock express route: only a setup that is
 * `granting` or already waiting for an administrator, with no grant recorded and a known directory — otherwise 400 "this
 * attempt cannot be handed off" (abandoned, granted, a recorded or running grant, no directory). A waiting setup may be
 * handed off again (a new link). The setup's held authorization is dropped; 201, the route's POST default.
 */
export function handoffMockExpressSetup(a: ExpressConnectAttemptV1): MockResult {
  if (!['granting', 'awaiting-subscription-admin'].includes(a.state) || a.operation || !a.consentedTenantId) return err(400, 'this attempt cannot be handed off');
  a.state = 'awaiting-subscription-admin'; a.handoffId = nextId('mock-handoff'); a.pendingExchange = 'authorization-code';
  a.updatedAt = new Date().toISOString();
  setMockAttemptFacts(a.attemptId, { azureToken: false }); // the API clears the setup's tokens on a handoff
  return { status: 201, body: { attempt: expressAttemptView(a), handoffToken: 'mock-only-no-live-capability' } };
}

/**
 * R12W sweep — the API's `reissueAuthorization` for EVERY mock express route: the actor check comes first, and it
 * refuses a setup whose window has lapsed ("this authorization belongs to a different or expired application session" —
 * the mock has one session, and records a lapsed window as `failureReason: 'expired'`); then only a setup waiting for
 * Microsoft may be re-issued. The mock simulates the re-issued Microsoft sign-in as completed.
 */
export function reauthorizeMockExpressSetup(a: ExpressConnectAttemptV1): MockResult {
  if (a.failureReason === 'expired') return err(400, 'this authorization belongs to a different or expired application session');
  if (a.state !== 'awaiting-admin-consent') return err(400, 'this setup is not waiting for Microsoft');
  a.state = 'granting'; a.pendingExchange = null; a.consentedTenantId = a.consentedTenantId ?? MOCK_DIRECTORY;
  a.updatedAt = new Date().toISOString();
  setMockAttemptFacts(a.attemptId, { azureToken: true });
  return ok(expressAttemptView(a));
}

/** The owner-created attempts this module stores — listed with the demo ones by GET /mt/express (express-remediation.ts). */
export const mockOwnerExpressAttempts = (): ExpressConnectAttemptV1[] => Object.values(mockExpressAttempts);

/**
 * The saved express connection for a NEW connection's target, if any — same tenant and the exact machine scope (the
 * API's `findExpressForScope`). Used by express-remediation.ts: finishing a stopped NEW setup whose target is already
 * saved marks it `superseded` instead of opening a linked setup (GRANT-1 round 5).
 */
export function mockExpressAccountForTarget(tenantId: string | null, scope: string | null | undefined): string | null {
  if (!tenantId || !scope) return null;
  return expressRows().find((row) => row.clientId.toLowerCase() === MOCK_EXPRESS_CLIENT.toLowerCase()
    && row.azureTenantId.toLowerCase() === tenantId.toLowerCase() && boundScopeOf(row).toLowerCase() === scope.toLowerCase())?.id ?? null;
}

/**
 * The API's create preflight (`requireNewAccountAvailable` → `accounts.repo.ts` findExpressCreateConflict), applied
 * where the API applies it: at START (name only for a named connection; name and scope for one bridged from a Microsoft
 * session) and at GRANT for a new connection (name and scope). R7W-B1:
 *  · the NAME is checked first, against EVERY account of the org (any route), with the unique index's EXACT, binary
 *    comparison — "Acme-Prod" is not "acme-prod";
 *  · the SCOPE then matches a saved express account of the same application and directory, subscription and resource
 *    group, case-insensitively (Azure identifiers);
 *  · the refusal is the API's structured 409 (`express-account-conflict`, reason, accountId, message).
 */
export function newConnectionConflict(name: string | null | undefined, target?: { tenantId: string | null; scope: string | null | undefined } | null): MockResult | null {
  const named = name != null ? mockAccountRows(getScenario()).find((row) => row.name === name)?.id ?? null : null;
  const scoped = named || !target ? null : mockExpressAccountForTarget(target.tenantId, target.scope);
  const accountId = named ?? scoped;
  if (!accountId) return null;
  return { status: 409, body: { statusCode: 409, code: 'express-account-conflict', reason: named ? 'name' : 'scope', accountId,
    message: named ? 'An account with this name already exists. Open that account in Manage, or choose a different connection name before starting again.'
      : 'An Express account already exists for this Azure scope. Open that account in Manage to verify or reconnect it.' } };
}

/** The grant-time preflight for a NEW connection (a re-authorization is checked by its binding instead). */
export function grantConflict(attempt: ExpressConnectAttemptV1): MockResult | null {
  if (attempt.accountId || !attempt.pendingAccount) return null;
  return newConnectionConflict(attempt.pendingAccount.name, { tenantId: attempt.consentedTenantId, scope: attempt.scope });
}

/**
 * The ONE grant run in the mock, for every express route (owner, remediation, administrator page). Under
 * 'admin-required' it answers as the API does when the signer cannot write roles: the first write — the machine role's
 * DEFINITION — is refused (403), `classifyGrantFailure` names it `role-definition-rejected`, and the refusal is a
 * decision, so the setup stops `partial` with its planned checkpoint kept (nothing was written). Otherwise it completes.
 */
export function runMockExpressGrant(attempt: ExpressConnectAttemptV1): ExpressConnectAttemptV1 {
  // The claim takes a fresh lease (the API: now + 120 s); the mock run then finishes at once, so it never outlives it.
  setMockAttemptFacts(attempt.attemptId, { operationLeaseUntil: Date.now() + 120_000 });
  if (getScenario() !== 'admin-required') return completeMockExpressGrant(attempt);
  const preview = attempt.preview as import('@idlezero/contracts').ExpressGrantPreviewV3;
  const now = new Date().toISOString();
  attempt.state = 'partial'; attempt.failureReason = 'role-definition-rejected'; // the authorization is still held: retryable
  attempt.operation = { status: 'partial', journal: [{ key: 'machine', scope: preview.scope, roleDefinitionId: preview.machineRole.definitionId,
    assignmentId: 'mock-assignment-machine', principalId: 'mock-principal', stage: 'planned', ownership: 'unknown', at: now }] };
  attempt.updatedAt = now;
  return attempt;
}

/**
 * The ONE completion of an express grant in the mock (5W2-B2): saves or updates the account in the shared store,
 * resets its runtime proof as a renewed grant does, runs the provider step for the scenario, installs manifest v2, and
 * records the result on the attempt. Both express route sets (these handlers and express-remediation.ts) complete
 * through it, so a demo grant always yields an account the wizard can check. The caller has checked the review.
 */
export function completeMockExpressGrant(attempt: ExpressConnectAttemptV1): ExpressConnectAttemptV1 {
  const preview = attempt.preview as import('@idlezero/contracts').ExpressGrantPreviewV3;
  const now = new Date().toISOString(), subscriptionId = preview.subscriptionId;
  let row = attempt.accountId ? expressRows().find((item) => item.id === attempt.accountId) : undefined;
  if (!row) {
    row = { id: nextId('express-account'), name: attempt.pendingAccount?.name ?? 'Azure', subscriptionId, azureTenantId: attempt.consentedTenantId!,
      source: 'express-app', cloud: 'azure', identity: 'Microsoft application (mock)', tier: '—', scopeRg: /\/resourceGroups\/([^/]+)$/.exec(preview.scope)?.[1] ?? null,
      clientId: preview.clientId, health: 'degraded', healthStatus: 'unchecked', healthDetail: 'Permissions saved in the simulation; access not yet checked',
      lastTokenOkAt: null, lastRoleOkAt: null, lastCostOkAt: null, lastCostError: null, lastCostErrorCategory: null };
    mockExpressAccounts.push(row);
  }
  // A renewed grant invalidates prior runtime proof while preserving the unresolved cost diagnosis and provider
  // deadline, just like the API.
  row.lastTokenOkAt = null; row.lastRoleOkAt = null; row.lastCostOkAt = null;
  row.healthStatus = 'unchecked'; row.health = 'degraded'; row.healthDetail = 'Permissions saved in the simulation; access not yet checked';
  // GRANT-1 W3/W4: providers AFTER the roles, in their own journal; the account now holds manifest v2.
  const step = mockProviderStep(subscriptionId, getScenario());
  recordGrant(row, step.results);
  const role = (key: string, scope: string, roleDefinitionId: string) => ({ key, scope, roleDefinitionId, assignmentId: `mock-assignment-${key}`,
    principalId: 'mock-principal', stage: 'verified' as const, ownership: 'created' as const, at: now });
  attempt.accountId = row.id; attempt.state = 'granted'; attempt.failureReason = null;
  setMockAttemptFacts(attempt.attemptId, { azureToken: false }); // R10W-N1: the API's completion clears azureToken
  attempt.operation = { status: 'complete', journal: [role('machine', preview.scope, preview.machineRole.definitionId),
    role('subscription', preview.costScope, preview.subscriptionRole.definitionId)], providerJournal: step.journal };
  attempt.evidence = { v: 1, roleDefinitionId: preview.machineRole.definitionId, assignmentId: 'mock-assignment-machine', scope: preview.scope, verifiedAt: now,
    cost: { roleDefinitionId: preview.subscriptionRole.definitionId, assignmentId: 'mock-assignment-subscription', scope: preview.costScope },
    manifest: { version: 2, digest: preview.digest }, providers: step.results };
  attempt.updatedAt = now;
  return attempt;
}

const interactiveMockStorage = 'spot-mock-azure-connections-v1';
const mockAzureSubscription = 'cccccccc-1111-2222-3333-444444444444';
// A 48-hex id like the real ones: the express start's request check (R10W-B2) accepts nothing else.
function seedInteractiveConnection(id = 'c0ffee'.repeat(8)): AzureInteractiveConnectionV1 {
  return { id, tenantId: 'aaaaaaaa-1111-2222-3333-444444444444', expiresAt: new Date(Date.now() + 45 * 60_000).toISOString(),
    tenants: [{ id: 'aaaaaaaa-1111-2222-3333-444444444444', name: 'Acme directory (mock)' },
      { id: 'bbbbbbbb-1111-2222-3333-444444444444', name: 'Personal directory (mock)' }],
    subscriptions: [{ id: mockAzureSubscription, name: 'Pay-as-you-go (mock)' }],
    discovery: { subscriptions: 'ok', tenants: 'ok' } };
}
let mockInteractiveConnections: AzureInteractiveConnectionV1[] | undefined;
function interactiveConnections(): AzureInteractiveConnectionV1[] {
  if (!mockInteractiveConnections) {
    try {
      const saved: unknown = JSON.parse(sessionStorage.getItem(interactiveMockStorage) ?? 'null');
      if (Array.isArray(saved) && saved.every(c => c && typeof c.id === 'string' && Array.isArray(c.subscriptions) && Array.isArray(c.tenants))) mockInteractiveConnections = saved;
    } catch { /* Mock-only session storage can be unavailable. */ }
    mockInteractiveConnections ??= [seedInteractiveConnection()];
  }
  return mockInteractiveConnections;
}
function saveInteractiveConnections(): void {
  try { sessionStorage.setItem(interactiveMockStorage, JSON.stringify(mockInteractiveConnections)); } catch { /* Mock-only storage policy. */ }
}

export interface MockResult {
  status: number;
  body: unknown;
  /**
   * Response headers, and a NON-JSON body when one is set.
   *
   * Added 2026-09-19 for the cost export. Every mock response was JSON until then, which was fine while every
   * real one was — but the export serves CSV and states its row count in `X-Row-Count`, and a mock that could
   * express neither would have made the screen look like it worked while exercising a different shape than the
   * real server sends. §4.0's rule cuts both ways: the mock may not be thinner than the thing it stands in for.
   */
  headers?: Record<string, string>;
}

// Per-VM network state (so an NSG-restrict mutation persists in the mock session).
type MockRule = { name: string; port: string; source: string; access: 'Allow' | 'Deny' };
type MockNet = { publicIp: string | null; publicFqdn: string | null; privateIp: string | null; sshEndpoint: string | null; bastion: boolean; nsgInbound: MockRule[]; posture: string; bastionHostsAvailable?: string[] };
const vmNet = new Map<string, MockNet>();
function defaultNet(idx: number): MockNet {
  // Variant 0 = an IP WITH a DNS label (fqdn set, ssh prefers it); variant 1 = a public IP with NO DNS label (fqdn
  // null, ssh falls back to the IP); variant 2 = private-only (no IP → no fqdn) — the real describe's three cases.
  const variants: MockNet[] = [
    { publicIp: '192.0.2.4', publicFqdn: 'spot-devbox-orion.eastus.cloudapp.azure.com', privateIp: '10.0.0.4', sshEndpoint: 'ssh azureuser@spot-devbox-orion.eastus.cloudapp.azure.com', bastion: false, nsgInbound: [{ name: 'allow-ssh', port: '22', source: '0.0.0.0/0', access: 'Allow' }], posture: 'exposed' },
    { publicIp: '192.0.2.9', publicFqdn: null, privateIp: '10.0.0.5', sshEndpoint: 'ssh azureuser@192.0.2.9', bastion: false, nsgInbound: [{ name: 'allow-ssh', port: '22', source: '203.0.113.0/24', access: 'Allow' }], posture: 'restricted' },
    { publicIp: null, publicFqdn: null, privateIp: '10.0.0.6', sshEndpoint: null, bastion: true, nsgInbound: [{ name: 'allow-ssh', port: '22', source: 'VirtualNetwork', access: 'Allow' }], posture: 'bastion' },
  ];
  return JSON.parse(JSON.stringify(variants[idx % variants.length]));
}
const OPEN_SOURCES = ['0.0.0.0/0', '*', 'internet', '::/0']; // Azure's "whole internet" source forms
// 'exposed' requires BOTH a public IP (internet-reachable) AND an open management-port rule (codex: a
// private-only VM with an open NSG is bad hygiene but not internet-exposed the same way).
const recomputePosture = (n: MockNet): string => {
  if (n.bastion && !n.publicIp) return 'bastion';
  const openRule = n.nsgInbound.some((r) => r.access === 'Allow' && OPEN_SOURCES.includes(r.source.toLowerCase()));
  return n.publicIp && openRule ? 'exposed' : 'restricted';
};

// Per-VM snapshots (S3 stateful). Snapshots BILL storage — monthlyCost disclosed, never $0 (DOMAIN §3).
type MockSnap = { id: string; name: string; createdAt: string; sizeGiB: number; source: 'os' | 'data'; billingModel: 'incremental' | 'full'; monthlyCost: number | null; currency: string; state: string; consistency: 'crash' | 'application' };
const vmSnaps = new Map<string, MockSnap[]>();
const snapCost = (giB: number) => Math.round(giB * 0.05 * 100) / 100; // UPPER-BOUND: size × ~$0.05/GiB-mo (real = incremental)
function snapsFor(vmId: string): MockSnap[] {
  if (!vmSnaps.has(vmId)) {
    vmSnaps.set(vmId, [
      { id: `snap-${vmId}-1`, name: 'pre-eviction-auto', createdAt: new Date(Date.now() - 36e5).toISOString(), sizeGiB: 128, source: 'os', billingModel: 'incremental', monthlyCost: snapCost(128), currency: 'USD', state: 'ready', consistency: 'crash' },
    ]);
  }
  return vmSnaps.get(vmId)!;
}

// Per-VM managed disks live in disks.ts (LIFE-1 W6): the box routes here and the box-lifecycle routes share ONE store.

// ── M9 idle / workload + M10 access — per-VM mock state (so toggles/edits persist for the session) ──
// FAITHFUL to @idlezero/contracts m9-idle-autostop + m10-access-modes so a later seam-swap to the real
// /mt/idle/* + /v1/mt/vms/:id/access* routes is mechanical. NO live cloud call: every mutation here is a
// POLICY/FACT write to the mock store; the LIVE deallocate/lockdown a change implies is GATE-D owner-run.
import type {
  AccessMode, AccessViewV1, CostEstimateRequestV1, CreateBoxRequestV1, IdlePhase, IdleSignalSource, IdleSkipReason,
  MgmtAccessKind, NetworkCapabilitiesV1, Vm, VmIdlePolicyView, VmIdleStatus, WorkloadType,
} from '@idlezero/contracts';
import {
  CREATE_BOX_REGIONS, CREATE_BOX_SIZES, CREATE_BOX_SIZE_SPECS, DATA_DISK_GB, OS_DISK_GB,
  sshKeyLabelError, sshPublicKeyError, sshPublicKeyFingerprint, sshSourceCidrError, BOX_ENVIRONMENTS, WORKLOAD_TYPES, CREATE_BOX_IDLE_CHOICES,
} from '@idlezero/contracts';
import type { BoxEnvironmentV1, CreateBoxAddressNotMappedV1, CreateBoxAddressV1, CreateBoxIdleNotAppliedV1, SavedSshKeyV1 } from '@idlezero/contracts';

/** The names a connection made now gets, the same setting the API reads. */
const NEW_NAMES = CONNECTION_SCREEN_NAMES[NEW_CONNECTION_GENERATION];

export type MockSchedule = { enabled: boolean; openUk: string | null; closeUk: string | null; days: number[]; tz: string };
type MockKeepAwake = { suppressedUntil: string | null };
type MockIdle = {
  workload: WorkloadType;
  policy: VmIdlePolicyView;
  lastActiveAt: string | null;
  signalSource: IdleSignalSource;
  /** SERVER receive time of the freshest fact (drives staleness). null = nothing received yet. Mirrors M9Facts.lastSignalReceivedAtMs. */
  lastSignalReceivedAt: string | null;
  /** Demo agent that keeps reporting: every read counts as "a fact arrived just now", so a seeded box never goes stale mid-demo. */
  agentLive: boolean;
  /** When the box last became live `running` (boot-grace anchor). null = unknown. Mirrors M9Facts.lastBecameRunningAtMs. */
  lastBecameRunningAt: string | null;
  /** Protected-job lease (build/test/training). Pins the box only while active AND leaseUntil is in the future. */
  protectedJob: { active: boolean; leaseUntil: string } | null;
  /** Live traffic / session right now. Counts only while the freshest signal is fresh (a stale value is ignored). */
  trafficPresent: boolean;
  /** Workload-health probe. A non-interactive box is idle only when `up`; interactive boxes ignore it. */
  health: 'up' | 'down' | 'unknown';
};
type MockAccess = { mode: AccessMode; appPorts: number[]; mgmtAccess: MgmtAccessKind; setBy: string; setAt: string };

const vmSchedule = new Map<string, MockSchedule>();

/**
 * The mock org's domains (GET /v1/mt/domains) — `accountId` is the account each one is bound to, as the real list carries it
 * (MtDomainV1.accountId), so the create wizard offers acme.dev for acme-prod (ac1) and nothing verified for acme-eu (ac2).
 * UI-F-009: each domain's mapped hosts with their routing state; spot-recovering has a live host, spot-devbox-orion one still
 * pending; every other box is unmapped, so both box-page states render in mock.
 * UI-F-014: the rows have the REAL MtDomainV1 shape (`tls` is an object; `binding` is the account id once verified, else
 * null — the server's toView), and every TLS status is `none` because the real server never issues a certificate yet.
 * old-acme.dev is a once-verified domain whose re-verify now fails (`unverified`), so that state renders in mock too.
 */
const SEEDED_DOMAINS: readonly MtDomainV1[] = [
  {
    id: 'd1', domain: 'acme.dev', accountId: 'ac1', ownership: 'verified', apexKind: 'apex',
    dns: { wildcardRecord: 'pending', recordType: 'ALIAS', target: 'activator.example.com' },
    tls: { status: 'none' }, lastVerifiedAt: '2026-11-30T09:12:00Z', reverifyMode: 'automated', binding: 'ac1',
  },
  {
    id: 'd2', domain: 'acme-eu.com', accountId: 'ac2', ownership: 'verifying', apexKind: 'apex',
    dns: { wildcardRecord: 'pending', recordType: 'ALIAS', target: 'activator.example.com' },
    tls: { status: 'none' }, reverifyMode: 'automated', binding: null,
  },
  {
    id: 'd3', domain: 'old-acme.dev', accountId: 'ac1', ownership: 'unverified', apexKind: 'apex',
    dns: { wildcardRecord: 'pending', recordType: 'ALIAS', target: 'activator.example.com' },
    tls: { status: 'none' }, lastVerifiedAt: '2026-10-02T14:40:00Z', reverifyMode: 'automated', binding: null,
  },
];
const SEEDED_DOMAIN_BOXES: ReadonlyArray<DomainBoxHostV1 & { domainId: string }> = [
  { domainId: 'd1', host: 'spot-recovering.acme.dev', boxAzureId: '/x/vm2', state: 'active' },
  { domainId: 'd1', host: 'orion.acme.dev', boxAzureId: '/x/vm1', state: 'pending' },
];
/**
 * UI-F-015 — the session's domains, mutable: the Domains screen adds, proves and removes them (resetMockState re-seeds).
 * `mockDomainBoxes` are the seeded mappings still held; a removed domain takes its mappings with it, as the real release does.
 */
const MOCK_DOMAINS: MtDomainV1[] = SEEDED_DOMAINS.map((d) => ({ ...d }));
const mockDomainBoxes: Array<DomainBoxHostV1 & { domainId: string }> = [...SEEDED_DOMAIN_BOXES];
/**
 * UI-F-015 — each domain's current TXT challenge and how many checks it has had since. The mock has no DNS: the FIRST
 * check after a record was shown answers "not found yet" (still verifying), the SECOND verifies — so both states render.
 * No challenge, or an expired one → 422 verify_failed, as on the server.
 */
const mockDomainChallenges = new Map<string, { expiresAt: string; checks: number }>();
let mockDomainSeq = 0;
/** UI-F-008: wake addresses mapped by a create this session (cleared by resetMockState); `pending` — the mock has no activator. */
const createdDomainBoxes: Array<DomainBoxHostV1 & { domainId: string }> = [];

/**
 * UI-F-008 — the create's wake address, by the real `ensureBoxAddress` rule: the host already mapping THIS box is answered as
 * made; a domain that is not verified or not bound to the create's account → `domain-not-usable`; a name that is not one DNS
 * label → `name-not-an-address`; a host mapping another box → `host-taken`; else the mapping is added (shown on the box page).
 */
function mockEnsureAddress(domainId: string, name: string, boxAzureId: string, accountId: string): { address: CreateBoxAddressV1 } | { addressNotMapped: CreateBoxAddressNotMappedV1 } {
  const dom = MOCK_DOMAINS.find((d) => d.id === domainId);
  if (!dom || dom.ownership !== 'verified' || dom.accountId !== accountId) return { addressNotMapped: { domainId, reason: 'domain-not-usable' } };
  if (name.length > 63 || name.startsWith('-') || name.endsWith('-')) return { addressNotMapped: { domainId, reason: 'name-not-an-address' } };
  const host = `${name}.${dom.domain}`;
  const held = [...mockDomainBoxes, ...createdDomainBoxes].find((m) => m.host === host);
  if (held && held.boxAzureId !== boxAzureId) return { addressNotMapped: { domainId, reason: 'host-taken' } };
  if (!held) createdDomainBoxes.push({ domainId, host, boxAzureId, state: 'pending' });
  return { address: { host } };
}
const vmKeepAwake = new Map<string, MockKeepAwake>();
const vmIdle = new Map<string, MockIdle>();
const vmAccess = new Map<string, MockAccess>();

/**
 * What the box-lifecycle routes borrow from this file (LIFE-1 W6). `forgetBox` is the real Delete's "box record" step:
 * the row goes, and with it the per-box state keyed by it. Snapshots are NOT dropped — a box Delete leaves them in Azure.
 */
const lifecycleDeps: LifecycleDeps = {
  forgetBox: (vmId) => {
    const i = db.vms.findIndex((v) => v.id === vmId);
    if (i >= 0) {
      // UI-F-011 — the real delete's `releaseBoxAddresses`: the wake addresses a create mapped to this box go with its record,
      // so a re-create of the same name maps the host again instead of meeting `host-taken`
      const boxAzureId = db.vms[i].azureId;
      for (let k = createdDomainBoxes.length - 1; k >= 0; k--) if (createdDomainBoxes[k].boxAzureId === boxAzureId) createdDomainBoxes.splice(k, 1);
      db.vms.splice(i, 1);
    }
    for (const m of [vmNet, vmDisks, vmSchedule, vmKeepAwake, vmIdle, vmAccess]) m.delete(vmId);
  },
  publicIpName: (vmId) => {
    const i = db.vms.findIndex((v) => v.id === vmId);
    if (i < 0) return null;
    const net = vmNet.get(vmId) ?? defaultNet(i); // the same default the network routes show for this box
    return net.publicIp ? `${db.vms[i].name}-ip` : null;
  },
};

/** What the box-template routes borrow from this file (REQ-BOX-TEMPLATE): the per-box facts a template saves. */
const templateDeps: TemplateDeps = {
  publicIp: (vmId) => {
    const i = db.vms.findIndex((v) => v.id === vmId);
    return i < 0 ? null : (vmNet.get(vmId) ?? defaultNet(i)).publicIp !== null;
  },
  schedule: (vmId) => {
    const vm = db.vms.find((v) => v.id === vmId);
    if (!vm) return undefined;
    const s = vmSchedule.get(vmId);
    if (s) return s.enabled ? { enabled: true, openUk: s.openUk ?? undefined, closeUk: s.closeUk ?? undefined, days: [...s.days], tz: s.tz } : null;
    return vm.schedule?.enabled ? { enabled: true, openUk: vm.schedule.openUk ?? undefined, closeUk: vm.schedule.closeUk ?? undefined, days: [...vm.schedule.days], tz: mtSettingsStore.scheduleTzDefault } : null;
  },
  sshKey: (keyId) => {
    const k = sshKeysStore.find((x) => x.id === keyId);
    return k ? { id: k.id, fingerprint: k.fingerprint, scope: k.scope } : null;
  },
  boxFingerprints: (vmId) => mockSshKeysFor(vmId).assigned.map((a) => a.fingerprint),
};

// BEYOND-SPOT C2 observe-for-cost mock state (§4.0 realistic non-empty + representative states). The observed set
// ALWAYS includes the VM-compute meter (codex C2). Live inventory/cost are owner-gated (GATE-D) — mocked here.
type MockObserved = {
  v: 1; id: string; accountId: string; canonicalResourceId: string; vmInstanceId: string;
  attachedResources: { resourceId: string; kind: string; attachedFrom: string; attachedTo?: string }[];
  observeStartAt: string; lastVerifiedMatchAt: string; finalizedAt?: string;
  name: string; size: string; region: string; priorityAsSeen: string; state: string; lastCostAt?: string; lastSeenAt: string;
};
type MockDiscoverable = { azureVmId: string; vmInstanceId: string; name: string; size: string; region: string; priorityAsSeen: string; powerStateAsSeen: string; managedByThisOrg: boolean; managedByOtherOrg: boolean };
const observeScopes = new Map<string, 'exclusive' | 'shared'>();
let observedVms: MockObserved[] = [];
// which existing VMs each account's exclusive scope can offer to observe (the operator's non-spot boxes + one already-managed)
const discoverableByAccount: Record<string, MockDiscoverable[]> = {};
function seedObserve(): void {
  observeScopes.clear();
  observeScopes.set('acc1', 'exclusive'); // acc1 is a dedicated subscription → observation unlocked (demoable)
  const iso = (daysAgo: number) => new Date(Date.now() - daysAgo * 86_400_000).toISOString();
  observedVms = [
    {
      v: 1, id: 'obs-legacy', accountId: 'acc1', canonicalResourceId: '/subscriptions/dedicated/rg/legacy/vm/legacy-db',
      vmInstanceId: 'uuid-legacy', name: 'legacy-db', size: 'Standard_D4s_v3', region: 'eastus', priorityAsSeen: 'on-demand',
      attachedResources: [
        { resourceId: '/subscriptions/dedicated/rg/legacy/vm/legacy-db', kind: 'vm-compute', attachedFrom: iso(20) },
        { resourceId: '/disk/legacy-os', kind: 'os-disk', attachedFrom: iso(20) },
        { resourceId: '/disk/legacy-data', kind: 'data-disk', attachedFrom: iso(20) },
        { resourceId: '/ip/legacy', kind: 'public-ip', attachedFrom: iso(20) },
      ],
      observeStartAt: iso(20), lastVerifiedMatchAt: iso(0.02), lastCostAt: iso(0.08), state: 'observed-active', lastSeenAt: iso(0.02),
    },
    {
      v: 1, id: 'obs-archive', accountId: 'acc1', canonicalResourceId: '/subscriptions/dedicated/rg/arch/vm/archive-vm',
      vmInstanceId: 'uuid-archive', name: 'archive-vm', size: 'Standard_B2ms', region: 'westeurope', priorityAsSeen: 'on-demand',
      attachedResources: [
        { resourceId: '/subscriptions/dedicated/rg/arch/vm/archive-vm', kind: 'vm-compute', attachedFrom: iso(9) },
        { resourceId: '/disk/arch-os', kind: 'os-disk', attachedFrom: iso(9) },
      ],
      observeStartAt: iso(9), lastVerifiedMatchAt: iso(0.02), state: 'observed-cost-unavailable', lastSeenAt: iso(0.02),
    },
  ];
  discoverableByAccount.acc1 = [
    { azureVmId: '/subscriptions/dedicated/rg/rep/vm/reporting-vm', vmInstanceId: 'uuid-report', name: 'reporting-vm', size: 'Standard_D2s_v3', region: 'eastus', priorityAsSeen: 'on-demand', powerStateAsSeen: 'running', managedByThisOrg: false, managedByOtherOrg: false },
    { azureVmId: '/subscriptions/dedicated/rg/bat/vm/batch-worker', vmInstanceId: 'uuid-batch', name: 'batch-worker', size: 'Standard_E4s_v3', region: 'eastus', priorityAsSeen: 'on-demand', powerStateAsSeen: 'deallocated', managedByThisOrg: false, managedByOtherOrg: false },
    { azureVmId: '/subscriptions/dedicated/rg/ci/vm/spot-ci', vmInstanceId: 'uuid-spotci', name: 'spot-ci', size: 'Standard_D2as_v5', region: 'eastus', priorityAsSeen: 'spot', powerStateAsSeen: 'running', managedByThisOrg: true, managedByOtherOrg: false },
  ];
}
seedObserve();

const ALL_WORKLOADS: WorkloadType[] = ['interactive', 'serving', 'k8s'];
// Demo: a stable per-VM seed so each box shows a distinct, sensible default workload.
function seedWorkload(vmId: string): WorkloadType {
  if (vmId === 'vm1') return 'interactive';
  if (vmId === 'vm3') return 'serving';
  if (vmId === 'vm4') return 'k8s';
  return 'interactive';
}
// The effective idle policy a member sees — the org default with the per-VM workload's opt-in applied.
// auto-sleep is OFF by default for serving/k8s (DOMAIN: turning it on drains/stops the node) — encoded by
// `enabledWorkloads` excluding them, so `enabled && enabledWorkloads.includes(workload)` is the effective gate.
function defaultPolicy(): VmIdlePolicyView {
  return {
    source: 'org-default',
    enabled: true,
    idleThresholdMin: 30,
    graceMin: 5,
    bootGraceMin: 10,
    signalFreshnessSec: 180,
    idleOverridesSticky: false,
    enabledWorkloads: ['interactive'], // serving/k8s are NOT opted in by default (workload-aware default-off)
    allowCoarse: true,
  };
}
function idleFor(vmId: string): MockIdle {
  if (!vmIdle.has(vmId)) {
    // vm1 looks recently-active; others idle-ish. lastActiveAt null = unknown → fail-open, never "idle".
    const lastActiveMinAgo = vmId === 'vm1' ? 2 : 42;
    vmIdle.set(vmId, {
      workload: seedWorkload(vmId),
      policy: defaultPolicy(),
      lastActiveAt: new Date(Date.now() - lastActiveMinAgo * 60_000).toISOString(),
      signalSource: 'agent',
      lastSignalReceivedAt: null,
      agentLive: true, // the seeded boxes behave like a box with a live agent: fresh signal, no wake anchor, no lease
      lastBecameRunningAt: null,
      protectedJob: null,
      trafficPresent: false,
      health: 'up', // a healthy-but-quiet seeded box, so opting a serving/k8s box in does not change a seeded card
    });
  }
  return vmIdle.get(vmId)!;
}
/**
 * Set a box's M9 workload type — the ONE rule for PUT /mt/idle/vms/:id/workload and a create that names `workloadType`
 * (UI-P1-003 W6: the real create applies it through the same MtIdleService.putWorkload).
 */
function setMockWorkload(vmId: string, w: WorkloadType): void {
  const m = idleFor(vmId);
  m.workload = w; // operator-set type is AUTHORITATIVE over the agent's advisory
  // Changing TO serving/k8s drops the workload's idle opt-in (auto-sleep default-off for those) — DOMAIN.
  if ((w === 'serving' || w === 'k8s')) m.policy.enabledWorkloads = m.policy.enabledWorkloads.filter((x) => x !== w);
  else if (!m.policy.enabledWorkloads.includes('interactive')) m.policy.enabledWorkloads = [...m.policy.enabledWorkloads, 'interactive'];
}
/**
 * Apply a per-VM idle policy patch — the ONE rule for PUT /mt/idle/vms/:id/policy and a create that names `idle` (UI-F-005: the
 * real create applies it through the same MtIdleService.putVmPolicy). Bounds are validated by the callers.
 */
function applyMockVmIdlePolicy(m: MockIdle, b: { enabled?: boolean; idleThresholdMin?: number; graceMin?: number; bootGraceMin?: number; idleOverridesSticky?: boolean; allowCoarse?: boolean }): void {
  const p = m.policy;
  p.source = 'vm';
  if (b.enabled != null) {
    // "Sleep when idle" toggle: enabling for serving/k8s ALSO opts the workload in (turning it on
    // drains/stops the node) — encode by adding the workload to enabledWorkloads; disabling clears policy.enabled.
    p.enabled = b.enabled;
    if (b.enabled && !p.enabledWorkloads.includes(m.workload)) p.enabledWorkloads = [...p.enabledWorkloads, m.workload];
  }
  if (b.idleThresholdMin != null) p.idleThresholdMin = b.idleThresholdMin;
  if (b.graceMin != null) p.graceMin = b.graceMin;
  if (b.bootGraceMin != null) p.bootGraceMin = b.bootGraceMin;
  if (b.idleOverridesSticky != null) p.idleOverridesSticky = b.idleOverridesSticky;
  if (b.allowCoarse != null) p.allowCoarse = b.allowCoarse;
}
/**
 * The box's schedule — ONE source (same-model falsification T10, 2026-09-22). There were two copies: the box's own
 * `schedule` field, which the dry-run read, and this store, which the Schedule card reads and edits. They were
 * seeded independently (a box created with an active-hours window showed the 08:00–20:00 default on its card), and
 * an edit changed only this one, so the dry-run kept answering from a schedule nobody could see. Now this store is
 * seeded FROM the box, a create stores its window and timezone here, a PUT writes back to the box, and the dry-run
 * reads THIS — on the real server all three read the same intent tags.
 */
function scheduleFor(vmId: string): MockSchedule {
  if (!vmSchedule.has(vmId)) {
    const own = db.vms.find((v) => v.id === vmId)?.schedule ?? null;
    vmSchedule.set(vmId, own?.enabled && own.openUk && own.closeUk
      ? { enabled: true, openUk: own.openUk, closeUk: own.closeUk, days: [...own.days], tz: 'UTC' }
      : { enabled: false, openUk: null, closeUk: null, days: [], tz: 'UTC' });
  }
  return vmSchedule.get(vmId)!;
}

/**
 * The window's next open or close — PARITY with the server's `scheduleResponse` (2026-09-22). Found by stepping five
 * minutes at a time over the next eight days with the same window rule, then to the minute. null when off.
 */
function withNextTransition(s: MockSchedule, now = new Date()): MockSchedule & { nextTransition: { kind: 'open' | 'close'; atIso: string } | null } {
  if (!s.enabled || !s.openUk || !s.closeUk) return { ...s, nextTransition: null };
  const start = now.getTime();
  const openNow = scheduleOpenNow(s, now);
  for (let t = start + 300_000; t <= start + 8 * 86_400_000; t += 300_000) {
    if (scheduleOpenNow(s, new Date(t)) === openNow) continue;
    let at = t - 300_000;
    while (scheduleOpenNow(s, new Date(at)) === openNow) at += 60_000;
    return { ...s, nextTransition: { kind: openNow ? 'close' : 'open', atIso: new Date(Math.floor(at / 60_000) * 60_000).toISOString() } };
  }
  return { ...s, nextTransition: null };
}

/**
 * Is the schedule's window open NOW, in the schedule's own timezone — the mock twin of the real `scheduledDesired`
 * (reconcile-shared/desired-state.ts): the day must be listed and open <= minute < close. Org holidays are not
 * modelled by the mock. An unknown timezone reads as UTC rather than throwing.
 */
// One formatter per zone: `nextCloseIso` asks the window rule once a MINUTE over 15 days (21,600 calls), and building an
// Intl.DateTimeFormat per call would dominate the cost.
const zoneFormatters = new Map<string, Intl.DateTimeFormat>();
function zoneFormatter(timeZone: string): Intl.DateTimeFormat {
  let f = zoneFormatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-GB', { timeZone, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    zoneFormatters.set(timeZone, f);
  }
  return f;
}
function scheduleOpenNow(s: MockSchedule, now = new Date()): boolean {
  if (!s.enabled || !s.openUk || !s.closeUk) return false;
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = zoneFormatter(s.tz).formatToParts(now);
  } catch {
    parts = zoneFormatter('UTC').formatToParts(now);
  }
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  const weekdayIso = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(get('weekday')) + 1;
  const minutes = Number(get('hour')) * 60 + Number(get('minute'));
  const toMin = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
  return s.days.includes(weekdayIso) && minutes >= toMin(s.openUk) && minutes < toMin(s.closeUk);
}
/** Owner FIRSTRUN=MIN-30-MIN (2026-10-27) — twin of the real `MIN_FIRST_RUN_MINUTES`; the parity test pins them together. */
export const MOCK_MIN_FIRST_RUN_MINUTES = 30;
/**
 * The schedule's next CLOSE as an ISO instant, or null when it has none — the mock twin of the real
 * `boundedOverrideUntil` (reconcile-shared/schedule-time.ts), including its owner FIRSTRUN=MIN-30-MIN floor
 * (2026-10-27): the close must be at least 30 minutes after `now` (exactly 30 qualifies), so a box created at 17:45 with
 * an 18:00 close runs until the NEXT close. The mock has no luxon, so it reuses `scheduleOpenNow` (the window rule, in
 * the schedule's own timezone) and steps ONE MINUTE at a time over the 15 days after the floor looking for the first
 * open→closed edge at or after it (the schedule's resolution is a minute, so a one-minute closed gap such as 00:00–23:59
 * is seen; a five-minute step stepped over it). Org holidays are not modelled by the mock. Exported only so the parity
 * test can pin it against the real function over a shared case table.
 */
export function nextCloseIso(s: MockSchedule, now = new Date()): string | null {
  if (!s.enabled || !s.openUk || !s.closeUk) return null;
  const step = 60_000;
  const start = Math.ceil((now.getTime() + MOCK_MIN_FIRST_RUN_MINUTES * step) / step) * step;
  let prevOpen = scheduleOpenNow(s, new Date(start - step));
  for (let t = start; t <= start + 15 * 86_400_000; t += step) {
    const open = scheduleOpenNow(s, new Date(t));
    if (prevOpen && !open) return new Date(t).toISOString(); // the first minute that is no longer open IS the close
    prevOpen = open;
  }
  return null;
}
/**
 * The manual override IN EFFECT right now — the mock twin of `effectiveDesired`'s expiry rule (reconcile-shared/
 * desired-state.ts): an override with no `manualOverrideUntil` is sticky; one with a future instant holds until then; an
 * expired (or unparseable) one no longer counts, so the schedule governs again. Read by the dry-run plan and the idle
 * intent, so the bounded birth override (OVERRIDE=NONE) is observable: the box stops being held at its first close.
 */
function overrideInEffect(vm: { manualOverride?: string | null; manualOverrideUntil?: string | null }, now = Date.now()): 'run' | 'stop' | 'none' {
  if (vm.manualOverride !== 'run' && vm.manualOverride !== 'stop') return 'none';
  if (!vm.manualOverrideUntil) return vm.manualOverride;
  const until = Date.parse(vm.manualOverrideUntil);
  return Number.isFinite(until) && now < until ? vm.manualOverride : 'none';
}
function accessFor(vmId: string): MockAccess {
  if (!vmAccess.has(vmId)) {
    vmAccess.set(vmId, { mode: 'public', appPorts: [443], mgmtAccess: 'ssh-key', setBy: 'system', setAt: new Date(Date.now() - 36e5).toISOString() });
  }
  return vmAccess.get(vmId)!;
}

/** The spot facts the idle derivation needs to keep the DISTINCT block class (DOMAIN §4) — NOT collapse it to "idle". */
/** The intent the real `intentOf` derives from the box: a manual-override tag wins, else the mirrored desired state. */
interface IdleIntent { desired: 'running' | 'stopped'; overrideActive: boolean }
interface SpotFacts {
  evictedAt: string | null | undefined;
  capacityBlocked: boolean | undefined;
  quotaBlocked: boolean | undefined;
  lastStartError: string | null | undefined; // capacity | quota | spot_price_too_low | sku_region_unavailable
  /** When Azure ACCEPTED the last start (an instant). With the box not running and a start still wanted, the recorded failure is a PRIOR one. */
  startAcceptedAt?: string | null;
  /** The mirrored desired state (NOT the override-aware intent): `isStartPending` reads the row's own `desiredState`. */
  desiredState?: string | null;
}
/**
 * Mock twin of reconcile-shared/pending-start.ts `isStartPending`: Azure accepted a start (a real instant), the box is not
 * observed running (case-insensitive, as `spotStateOf` reads it) and a start is still wanted (desired is not 'stopped').
 * The real `spotStateOf` consults it ONLY before turning a recorded start-failure class into a spot block.
 */
function isStartPendingMock(f: Pick<SpotFacts, 'startAcceptedAt' | 'desiredState'>, powerState: string): boolean {
  return typeof f.startAcceptedAt === 'string' && !Number.isNaN(Date.parse(f.startAcceptedAt))
    && powerState.toLowerCase() !== 'running' && f.desiredState !== 'stopped';
}
// Pure: derive the rendered idle status from the per-VM facts.
// MIRRORS the REAL rule: `spotStateOf` + `decideVmIdle` (api/src/org/mt-idle/idle-decision.ts) + `phaseOf`
// (mt-idle.service.ts), in the SAME ORDER of checks:
//   1 spot guard (evicted → capacity → start-failing; any power state but `running` is 'off' → not-running)
//   2 policy-disabled · 3 intent not running → not-running · 4 sticky manual override (unless idleOverridesSticky) →
//   manual-override · 5 workload-not-enabled · 6 coarse-signal-disallowed · 7 boot grace (inside bootGraceMin →
//   boot-grace; past it with no signal newer than the wake → unknown-activity) · 8 keep-awake → suppressed ·
//   9 protected-job lease active AND unexpired → active-workload · 10 non-interactive workload whose health is not
//   `up` → active-workload · 11 traffic present AND the signal fresh → active-workload (stale traffic is ignored) ·
//   12 no activity data → unknown-activity · 13 signal older than the freshness window (or never received) →
//   signal-stale · 14 under the threshold → within-threshold · 15 inside the grace window → grace
//   (stopAt = lastActive + threshold + grace) · 16 past it → stop (phase idle-candidate, no skip reason, no
//   countdown — the worker deallocates on its next tick).
//   phase = 'skipped-spot-state' ONLY for evicted / capacity-blocked / start-failing; boot-grace and suppressed have
//   their own phase; within-threshold reads 'idle-candidate' (as `phaseOf` does); every other skip reads 'active'.
function computeIdleStatus(vmId: string, powerState: string, spot: SpotFacts, intent: IdleIntent, scenarioFacts: Partial<MockIdle> = {}): VmIdleStatus {
  const m: MockIdle = { ...idleFor(vmId), ...scenarioFacts }; // a scenario overlays READ-ONLY: leaving it restores the stored facts
  const ka = vmKeepAwake.get(vmId);
  const policy = { ...m.policy };
  const now = Date.now();
  const workloadEnabled = policy.enabledWorkloads.includes(m.workload);
  const lastActiveAt = m.lastActiveAt;
  const lastActiveMs = lastActiveAt ? new Date(lastActiveAt).getTime() : null;
  const idleForMin = lastActiveMs != null ? Math.max(0, Math.round((now - lastActiveMs) / 60_000)) : null;
  // The ONE recorded start-failure class, resolved as the box list does (toSafe `recordedStartError`): an explicit class
  // wins, else the legacy capacity/quota booleans. A start Azure accepted that has not come up yet makes it a PRIOR
  // failure, not a live block (real `spotStateOf` → `isStartPending`), so the box falls through to its power state.
  const recordedClass = spot.lastStartError ?? (spot.capacityBlocked ? 'capacity' : spot.quotaBlocked ? 'quota' : null);
  const liveClass = isStartPendingMock(spot, powerState) ? null : recordedClass;
  // capacity is its own class; quota/price/sku are start-failing (each a DISTINCT operator action, never "idle").
  const startFailing = liveClass != null && (['quota', 'spot_price_too_low', 'sku_region_unavailable'].includes(liveClass) || isStartOperatorAction(liveClass));
  const capacityBlocked = liveClass === 'capacity';
  const running = powerState.toLowerCase() === 'running';
  // M9Facts.lastSignalReceivedAtMs: a live demo agent has just reported; otherwise the stored receive time (null = never).
  const receivedMs = m.agentLive ? now : m.lastSignalReceivedAt ? new Date(m.lastSignalReceivedAt).getTime() : null;
  const fresh = receivedMs != null && now - receivedMs <= policy.signalFreshnessSec * 1000;
  const bootAtMs = m.lastBecameRunningAt ? new Date(m.lastBecameRunningAt).getTime() : null;
  const suppressed = !!ka?.suppressedUntil && new Date(ka.suppressedUntil).getTime() > now;
  const leased = !!m.protectedJob && m.protectedJob.active && new Date(m.protectedJob.leaseUntil).getTime() > now;

  let phase: IdlePhase;
  let skipReason: IdleSkipReason | null;
  let stopAt: string | null = null;
  // Spot guards run FIRST and win over the power state (as `spotStateOf` does): eviction → capacity → start-failing.
  if (spot.evictedAt) { phase = 'skipped-spot-state'; skipReason = 'evicted-or-recovering'; }
  else if (capacityBlocked) { phase = 'skipped-spot-state'; skipReason = 'capacity-blocked'; }
  else if (startFailing) { phase = 'skipped-spot-state'; skipReason = 'start-failing'; }
  else if (!running) { phase = 'active'; skipReason = 'not-running'; } // spot state 'off' → decideVmIdle 'not-running' → phaseOf 'active'
  else if (!policy.enabled) { phase = 'active'; skipReason = 'policy-disabled'; }
  else if (intent.desired !== 'running') { phase = 'active'; skipReason = 'not-running'; }
  else if (intent.overrideActive && !policy.idleOverridesSticky) { phase = 'active'; skipReason = 'manual-override'; }
  else if (!workloadEnabled) { phase = 'active'; skipReason = 'workload-not-enabled'; }
  else if (m.signalSource === 'coarse' && !policy.allowCoarse) { phase = 'active'; skipReason = 'coarse-signal-disallowed'; }
  else if (bootAtMs != null && now - bootAtMs < policy.bootGraceMin * 60_000) { phase = 'boot-grace'; skipReason = 'boot-grace'; }
  else if (bootAtMs != null && (receivedMs == null || receivedMs <= bootAtMs)) { phase = 'active'; skipReason = 'unknown-activity'; } // no post-wake evidence
  else if (suppressed) { phase = 'suppressed'; skipReason = 'suppressed'; }
  else if (leased) { phase = 'active'; skipReason = 'active-workload'; }
  else if (m.workload !== 'interactive' && m.health !== 'up') { phase = 'active'; skipReason = 'active-workload'; } // serving/k8s: a down/unknown box is a HEALTH problem, never idle
  else if (m.trafficPresent && fresh) { phase = 'active'; skipReason = 'active-workload'; } // freshness-bounded: a stale trafficPresent is ignored
  else if (lastActiveMs == null) { phase = 'active'; skipReason = 'unknown-activity'; }
  else if (!fresh) { phase = 'active'; skipReason = 'signal-stale'; }
  else {
    const idleForMs = now - lastActiveMs;
    const thresholdMs = policy.idleThresholdMin * 60_000;
    const graceMs = policy.graceMin * 60_000;
    if (idleForMs < thresholdMs) { phase = 'idle-candidate'; skipReason = 'within-threshold'; }
    else if (idleForMs < thresholdMs + graceMs) { phase = 'grace'; skipReason = null; stopAt = new Date(lastActiveMs + thresholdMs + graceMs).toISOString(); }
    else { phase = 'idle-candidate'; skipReason = null; } // 'stop' decision
  }

  return {
    vmId,
    workload: m.workload,
    policy,
    phase,
    lastActiveAt,
    idleForMin,
    signalSource: lastActiveAt ? m.signalSource : 'none',
    stopAt,
    suppressedUntil: suppressed ? (ka?.suppressedUntil ?? null) : null, // as the real status: only a keep-awake still in the future
    skipReason,
    idleStateVersion: 1,
    // Cost honesty (DOMAIN §3): auto-sleep saves COMPUTE ONLY — disk + public IP keep billing, never "$0/free".
    costDisclosure: 'compute stops; disk + public IP still bill',
  };
}

/**
 * The idle outcomes of a RUNNING box that nothing else in the UI can reach (the real facts arrive through the agent
 * ingest, which is not mocked), as scenarios. They show on `ondemand-build-agent` (vm5: running, interactive, policy on,
 * no override, 42 min idle in the seed) and are a read-only overlay — the stored facts are untouched. The sticky manual
 * RUN override (vm1), the spot classes (vm2/vm3, capacity/quota) and keep-awake (the card's own button) have their own
 * seeds or controls. `idle-desired-stopped` is not a fact: it is the box's mirrored desired state, see `scenarioVm`.
 */
const IDLE_SCENARIO_BOX = 'vm5';
function idleScenarioFacts(sc: Scenario, vmId: string): Partial<MockIdle> {
  if (vmId !== IDLE_SCENARIO_BOX) return {};
  const minAgo = (n: number) => new Date(Date.now() - n * 60_000).toISOString();
  switch (sc) {
    case 'idle-boot-grace': return { lastBecameRunningAt: minAgo(2) };
    case 'idle-lease': return { protectedJob: { active: true, leaseUntil: new Date(Date.now() + 30 * 60_000).toISOString() } };
    case 'idle-stale': return { agentLive: false, lastSignalReceivedAt: minAgo(60) };
    case 'idle-grace': return { lastActiveAt: minAgo(32) }; // inside the 5-minute grace window after the 30-minute threshold
    default: return {};
  }
}

/**
 * Mock-only fixture setter for the idle facts the REAL rule reads but no mock route can write (the real ones arrive
 * through the agent ingest, which is not mocked): signal receive time, wake time, protected-job lease, and the box's
 * desired-power intent mirror. Used by tests and by a dev console to demo each skip reason. Setting an explicit
 * `lastSignalReceivedAt` takes the box off the "live agent" shortcut unless `agentLive` is passed too.
 */
export function setMockIdleFacts(vmId: string, facts: Partial<Pick<MockIdle,
  'lastActiveAt' | 'signalSource' | 'lastSignalReceivedAt' | 'agentLive' | 'lastBecameRunningAt' | 'protectedJob' | 'trafficPresent' | 'health'>> & {
  desiredState?: 'running' | 'stopped';
  /** Azure accepted a start at this instant (the same field the box list reads); `null` clears it. */
  startAcceptedAt?: string | null;
}): void {
  const { desiredState, startAcceptedAt, ...idleFacts } = facts;
  const m = idleFor(vmId);
  if ('lastSignalReceivedAt' in idleFacts && !('agentLive' in idleFacts)) m.agentLive = false;
  Object.assign(m, idleFacts);
  const vm = db.vms.find((v) => v.id === vmId) as ((typeof db.vms)[number] & { startAcceptedAt?: string | null }) | undefined;
  if (vm && desiredState) vm.desiredState = desiredState;
  if (vm && startAcceptedAt !== undefined) vm.startAcceptedAt = startAcceptedAt;
}

// Per-cloud network capability flags the access card reads (mock = Azure box). Mirrors NetworkCapabilitiesV1.
const MOCK_NET_CAPS: NetworkCapabilitiesV1 = {
  cloud: 'azure',
  supportsAsgSource: true,
  supportsPrivateMode: true,
  privateInfraKind: 'bastion',
  perBoxIsolationKind: 'nic-nsg',
};
function accessView(vmId: string): AccessViewV1 {
  const a = accessFor(vmId);
  const priv = a.mode === 'private';
  return {
    boxAzureId: vmId,
    accessMode: a.mode,
    appPorts: a.appPorts,
    mgmtAccess: a.mgmtAccess,
    drift: { status: 'conformant', observedAt: a.setAt, intendedVersion: 1 },
    cost: {
      // Honest IP/Bastion cost — a stopped box is NEVER shown as free (DOMAIN §3).
      line: priv
        ? 'Private (Bastion) — no public IP, but the Bastion host bills ~$140/mo while provisioned.'
        : 'Public — a Standard static public IP keeps billing (~$3.6/mo) even while the box is asleep.',
      hasStaticIpCost: !priv,
    },
    capabilities: MOCK_NET_CAPS,
    ruleDetailAvailable: true,
  };
}

const SCHED_TIME = /^([01]\d|2[0-3]):[0-5]\d$/; // HH:MM 24h

// Mirror the real ScheduleDto EXACTLY (mt-vmops.controller.ts: @IsArray @ArrayMaxSize(7) @IsInt({each}) @Min(1)
// @Max(7)) so the mock rejects precisely what the backend rejects — ISO weekdays 1..7 (1=Mon..7=Sun), integers,
// at most 7. Non-empty is the service-level rule for an ENABLED schedule. NOT uniqueness — the real DTO has no
// @ArrayUnique, so enforcing it here would make the mock stricter than reality (a reverse fidelity gap).
const invalidScheduleDays = (days: unknown): boolean =>
  !Array.isArray(days) || days.length === 0 || days.length > 7 || days.some((d) => !Number.isInteger(d) || (d as number) < 1 || (d as number) > 7);


// Unmanaged Azure VMs (S6 governance → GAP-CONN A2 report shape) — discoverable + adoptable (spot-only). Each VM is
// BOUND to the mock account whose credential "discovered" it (ac1/ac2 = the default-scenario /mt/accounts rows).
type MockUnmanaged = { accountId: string; azureId: string; name: string; resourceGroup: string; region: string; size: string; priority: string; isSpot: boolean; powerState: string };
const seedUnmanaged = (): MockUnmanaged[] => ([
  { accountId: 'ac1', azureId: '/subscriptions/s/resourceGroups/dev-rg/providers/Microsoft.Compute/virtualMachines/legacy-spot-1', name: 'legacy-spot-1', resourceGroup: 'dev-rg', region: 'eastus', size: 'Standard_D4s_v5', priority: 'Spot', isSpot: true, powerState: 'unknown' },
  { accountId: 'ac1', azureId: '/subscriptions/s/resourceGroups/dev-rg/providers/Microsoft.Compute/virtualMachines/prod-ondemand', name: 'prod-ondemand', resourceGroup: 'dev-rg', region: 'eastus', size: 'Standard_D8s_v5', priority: 'Regular', isSpot: false, powerState: 'unknown' },
  // a SECOND readable account's VM (codex nb-3: multi-account variety — the account facet/binding is demoable)
  { accountId: 'ac3', azureId: '/subscriptions/33333333-3333-3333-3333-333333333333/resourceGroups/fabrikam-nonprod/providers/Microsoft.Compute/virtualMachines/old-worker', name: 'old-worker', resourceGroup: 'fabrikam-nonprod', region: 'westeurope', size: 'Standard_D2s_v5', priority: 'Spot', isSpot: true, powerState: 'unknown' },
]);
let unmanagedVms: MockUnmanaged[] = seedUnmanaged();

/**
 * The budget routes' mock state. The ORG budget lives in `db.orgBudget` (data.ts) — the ONE source for GET/PUT
 * /mt/budget and the derived budget alerts (GET /mt/alerts). `null` there = the scenario's seed: $500 with an 80% alert
 * (against the billed $198 month-to-date that is 40%; over-budget's $2890 is over it), $220 in `near-budget` (198 of 220
 * = 90%, past the 80% alert), none in `empty`. Project and tag budgets set in the session are kept here, and the tag
 * fixture `project=portal` (the approved mock's "etiket proje=portal" row) is seeded outside `empty`.
 */
const mockProjectBudgets: Record<string, { target: number; thresholdPct: number }> = {};
const mockTagBudgets: Record<string, Record<string, { target: number; thresholdPct: number }>> = {};
/**
 * The saved budgets on one tag key as ScopedBudget rows (sorted by value): the session's saves plus, outside `empty`, the
 * fixture project=portal — $400 at 90%, its spend in another currency → excluded and no verdict. Served by
 * GET /mt/budget/by-tag (one key) and GET /mt/budget/tags (every key).
 */
function mockTagBudgetRows(sc: string, key: string) {
  const values: Record<string, { target: number; thresholdPct: number; foreign?: boolean }> =
    sc !== 'empty' && key === 'project' ? { portal: { target: 400, thresholdPct: 90, foreign: true } } : {};
  for (const [value, v] of Object.entries(mockTagBudgets[key] ?? {})) values[value] = { ...values[value], ...v };
  return Object.entries(values).sort(([a], [b]) => a.localeCompare(b)).map(([value, v]) => ({
    id: `tag:${key}:${value}`, scope: 'tag', project: value, tagKey: key, label: value,
    target: v.target, spent: 0, currency: 'USD', spentCurrency: 'USD', thresholdPct: v.thresholdPct, spentBasis: 'estimate',
    currencyMismatch: v.foreign === true, comparable: false, over: false, nearLimit: false,
  }));
}
function orgBudgetView(sc: string) {
  const seed = sc === 'empty' ? { target: 0, thresholdPct: 80 } : sc === 'near-budget' ? { target: 220, thresholdPct: 80 } : { target: 500, thresholdPct: 80 };
  const b = db.orgBudget ?? seed;
  const spent = sc === 'over-budget' ? 2890 : 198; // the same billed month-to-date GET /mt/cost serves
  const over = b.target > 0 && spent > b.target;
  const nearLimit = b.target > 0 && !over && spent >= (b.target * b.thresholdPct) / 100;
  return { target: b.target, spent, currency: 'USD', spentCurrency: 'USD', thresholdPct: b.thresholdPct, spentBasis: 'billed', currencyMismatch: false, comparable: true, over, nearLimit };
}

// Session-mutable copy: create/disable cascade into the list, so the mock shows the enterprise side effects the
// real system has rather than a static picture (§4.0).
const mockEventSources: EventSourceView[] = [...MOCK_EVENT_SOURCES];

const ok = (body: unknown, headers?: Record<string, string>): MockResult => ({ status: 200, body, ...(headers ? { headers } : {}) });
/** When the demo's capacity backoff window opened — fixed per page load, so its countdown runs down (codex R5-2). */
const BACKOFF_ANCHOR_MS = Date.now();
const err = (status: number, error: string): MockResult => ({ status, body: { error, message: error } });

// Mock billing/entitlement state (the demo plan + members; persists for the mock session).
// Limits derive from the SHARED plan catalog (@idlezero/contracts PLAN_CATALOG_V1) — the same table the
// UI's upgrade prompts show, so mock enforcement can never drift from the displayed claims (§4.0).
// null (wire form of unlimited) → Infinity for in-mock comparisons.
const planLimits = (tier: PlanTierV1) => {
  const s = PLAN_CATALOG_V1[tier];
  return { maxServers: s.maxServers ?? Infinity, maxUsers: s.maxUsers ?? Infinity };
};
/** The smallest tier whose SEAT ceiling fits `needed` users (users twin of smallestTierForServersV1). */
const smallestTierForUsers = (needed: number): PlanTierV1 | null =>
  PLAN_TIER_ORDER_V1.find((t) => { const mu = PLAN_CATALOG_V1[t].maxUsers; return mu === null || needed <= mu; }) ?? null;
// 'standard' (5 boxes) keeps the healthy seed COHERENT: 4 seeded boxes fit the plan with one slot
// left, so create works once and the NEXT create hits the cap → the 402/upgrade flow is demoable
// end-to-end (free's cap of 1 would make the 4-box seed an impossible state). ONE constant so the
// module seed and resetMockState can never disagree (codex R1-F4).
const DEFAULT_PLAN_TIER: PlanTierV1 = 'standard';
const mockBilling: { planTier: PlanTierV1; members: Array<{ userId: string; role: string }>; pendingDowngradeTier?: PlanTierV1 | null; billingInterval: BillingInterval | null } = {
  planTier: DEFAULT_PLAN_TIER,
  members: [{ userId: 'u-admin', role: 'org-admin' }],
  // The seeded plan is a normal monthly customer. A PAID plan with no recorded period is an anomaly the real rule
  // refuses on purpose (it cannot prove the customer is not mid-year), so seeding one would make every mock upgrade
  // refuse — a state no real customer is in. A checkout overwrites this with the period it actually sold.
  billingInterval: 'month',
};
// Checkout does NOT change the entitlement (webhook-only semantics, §9.4 / codex R1-F2): the chosen tier
// parks here and is applied on the NEXT billing read — simulating "the webhook landed while the user was
// away at Stripe". The UI can therefore only claim success after a refetch PROVES the tier changed.
let pendingCheckoutTier: PlanTierV1 | null = null;
let pendingCheckoutInterval: BillingInterval = 'month'; // the period the parked checkout was bought on
let mockReconcileJob: Record<string, unknown> | null = null;
/**
 * A refund HELD for a person's decision (owner decision D1 = BYTYPE-HOLD, 2026-09-19): a canceled customer whose payment
 * carries an earlier refund with no service/goodwill label. Same shape the real `GET /platform/billing/subscriptions`
 * returns on the row, so the decision panel is demoable and its tests run against the real contract.
 */
const seedRefundHolds = (): Array<Record<string, unknown>> => [
  { subscriptionId: 'sub_mock_held', currency: 'usd', reason: 'unlabelled-prior-refund', unlabelledAmount: 2000, unlabelledCount: 1, ifService: 3000, ifGoodwill: 5000 },
  // The other hold (F02): a line the planner cannot read as subscription service — no amount can be offered.
  { subscriptionId: 'sub_mock_oddline', currency: 'usd', reason: 'unclassified-invoice-line',
    lines: [{ invoiceId: 'in_mock_9', amount: 2500, description: 'Onboarding fee' }] },
  // The third (refund review 2026-09-22): the history changed after part of the refund was paid.
  { subscriptionId: 'sub_mock_changed', currency: 'usd', reason: 'changed-during-refund', refundedSoFar: 3000, plannedTotal: 5000,
    what: 'refunds made outside this cancellation went from 0 to 1200 (minor units)', refundsOutside: { from: 0, to: 1200 } },
];
const withRefundReviews = () => seedRefundHolds().map((hold, i) => ({ ...hold,
  ...(hold.reason === 'changed-during-refund' ? { live: { settled: 3000, pending: 0, failed: 0 } } : {}),
  review: { revision: 0, snapshotDigest: String(i + 1).padStart(64, '0'), heldSince: '2026-09-25T12:00:00.000Z', snapshotAt: '2026-09-26T12:00:00.000Z', detailsComplete: true,
    sources: hold.reason === 'unlabelled-prior-refund' ? [{ refundId: 're_prior', paymentIntentId: 'pi_prior', invoiceIds: ['in_prior'], amount: 2000, currency: 'usd', createdAt: '2026-09-20T12:00:00.000Z', status: 'succeeded', observedKind: 'unlabelled', mode: 'test' }] : [] } as RefundHoldReviewV1,
}));
let mockRefundHolds: Array<Record<string, unknown> & { review: RefundHoldReviewV1 }> = withRefundReviews();
let mockRefundPreviewCounter = 10;
const mockRefundPreviews = new Map<string, { request: string; proof: string; amount: number }>();
// The scenario seeds the billing state when it CHANGES (not on every read, which would undo a mock checkout).
let scenarioBillingSeeded: string | null = null;
const applyScenarioBilling = () => {
  const s = getScenario();
  if (s === scenarioBillingSeeded) return;
  scenarioBillingSeeded = s;
  if (s === 'yearly-plan') { mockBilling.planTier = 'professional'; mockBilling.billingInterval = 'year'; mockBilling.pendingDowngradeTier = null; }
};
const applyPendingCheckout = () => {
  applyScenarioBilling();
  if (pendingCheckoutTier) { mockBilling.planTier = pendingCheckoutTier; mockBilling.billingInterval = pendingCheckoutInterval; pendingCheckoutTier = null; }
};
// Mock org IP allowlist + the demo "current IP" (so the self-lockout pre-gate can be exercised in the mock).
const MOCK_CURRENT_IP_CIDR = '203.0.113.0/24';
const mockOrgSecurity: { cidrs: string[] } = { cidrs: [] };

// ── M7 onboarding (the Connect/manage-account wizard) — mock state + pure builders. NO live cloud call:
// `complete` SIMULATES registration (the real IaC apply that grants RBAC is ⛔ GATE-D, owner-run). All shapes
// match @idlezero/contracts m7-onboarding (the GATE-B-converged contract). ──
type MockTier = 'readonly' | 'power' | 'activator';
type MockProvider = 'azure' | 'aws' | 'gcp';
const TIER_ORDER: MockTier[] = ['readonly', 'power', 'activator'];
const tierIncludes = (granted: MockTier, want: MockTier) => TIER_ORDER.indexOf(granted) >= TIER_ORDER.indexOf(want);

// In-progress onboarding binds (pre-account; cleared per mock session).
type MockBind = { bindId: string; provider: MockProvider; requestedTier: MockTier; expiresAt: string; expectedAccount: Record<string, string | undefined>; state: 'pending' | 'verified' | 'needs-attention'; createdAt: string };
const onboardingBinds = new Map<string, MockBind>();
// Onboarded accounts the wizard registered THIS session (added to /mt/accounts so the cascade is visible).
type MockOnboarded = { id: string; cloud: MockProvider; name: string; identity: string; health: 'healthy' | 'degraded' | 'down'; healthDetail: string; tier: string; grantedTier: MockTier; capabilityFlags: { canRead: boolean; canCost: boolean; canPower: boolean; canActivate: boolean }; accountState: 'verified' | 'needs-attention' };
const onboardedAccounts: MockOnboarded[] = [];
// The two wired multi-tenant demo accounts GET /mt/accounts always serves — ONE constant shared with the
// create handler's account validation so the picker's universe and the validator can never drift.
const WIRED_MT_ACCOUNTS: Record<string, string> = { ac1: 'acme-prod', ac2: 'acme-eu' };

// Org settings — a mutable store so the Settings EDIT screen's Save round-trips (GET reflects the last PUT) in mock mode.
let mtSettingsStore = {
  idleDev: true, idleServing: false, defaultSchedule: 'Mon–Fri 08:00–20:00 UTC',
  defaultAccess: 'public' as 'public' | 'private', resourceCap: 50, retentionDays: 90, theme: 'light',
  scheduleTzDefault: 'Europe/London', onDemandConfirmThresholdUsd: 150 as number | null, onDemandMonthlyCapUsd: null as number | null,
};

// M13 saved SSH keys — a mutable store so Settings › SSH Keys + the Create-Box picker round-trip in mock mode
// (§4.0 mock parity: without these handlers the picker silently hides itself and the SSH tab errors).
// PERSONAL keys belong to the mock's single signed-in user; ORG keys are the active org's shared list.
const seedSshKeys = (): SavedSshKeyV1[] => [
  { v: 1, id: 'msk1', scope: 'user', label: 'laptop', publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIG9ja1NlZWRQZXJzb25hbEtleTAwMDAwMDAwMDAwMDAwMDAw a@laptop', fingerprint: 'SHA256:mockPersonalLaptop0000000000000000000000000', createdAt: '2026-07-10T09:00:00.000Z' },
  { v: 1, id: 'msk2', scope: 'org', label: 'ci-deploy', publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIG1vY2tTZWVkT3JnU2hhcmVkS2V5MDAwMDAwMDAwMDAwMDAw ci@acme', fingerprint: 'SHA256:mockOrgCiDeploy0000000000000000000000000000', createdAt: '2026-07-08T14:00:00.000Z' },
];
let sshKeysStore: SavedSshKeyV1[] = seedSshKeys();
/** The public key of the mock box `vm5` (ondemand-build-agent): a REAL ed25519 key (a throwaway) that is in nobody's saved keys. */
export const MOCK_UNSAVED_BOX_KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIJfcNnb0Np0f+FksdNw2fZLBO4GCXRLL1Y6cQneT3bj1 build-agent@mock';
// W2 possession challenges (mock): a signature paste containing a complete SSH SIGNATURE armor "verifies".
const sshChallenges = new Map<string, { keyId: string; scope: 'user' | 'org' }>();
/** W3 per-box SSH-key verdict states — one representative variant per seeded VM (§4.0 scenario coverage):
 *  vm1 installed(+1 unassigned) · vm2 not-in-last-report · vm3 unknown-stale · others not-reported. */
function mockSshKeysFor(vmId: string): {
  assigned: Array<{ fingerprint: string; label?: string; verdict: string; observedAt?: string; reason?: string }>;
  unassignedObservedCount?: number;
} {
  const fp = 'SHA256:mockPersonalLaptop0000000000000000000000000';
  // vm5 was created with a key nobody saved (MOCK_UNSAVED_BOX_KEY): the delete dialog finds no saved key for it and offers the paste-again path
  if (vmId === 'vm5') return { assigned: [{ fingerprint: sshPublicKeyFingerprint(MOCK_UNSAVED_BOX_KEY) ?? fp, label: 'build-agent', verdict: 'not-reported' }] };
  const fresh = new Date(Date.now() - 45_000).toISOString();
  const stale = new Date(Date.now() - 3 * 3600_000).toISOString();
  if (vmId === 'vm1') return { assigned: [{ fingerprint: fp, label: 'laptop', verdict: 'reported-installed', observedAt: fresh }], unassignedObservedCount: 1 };
  if (vmId === 'vm2') return { assigned: [{ fingerprint: fp, label: 'laptop', verdict: 'not-in-last-report', observedAt: fresh }], unassignedObservedCount: 0 };
  if (vmId === 'vm3') return { assigned: [{ fingerprint: fp, label: 'laptop', verdict: 'unknown', observedAt: stale, reason: 'stale' }] };
  return { assigned: [{ fingerprint: fp, label: 'laptop', verdict: 'not-reported' }] };
}

/**
 * The fingerprint of a saved key: the REAL OpenSSH one (`sshPublicKeyFingerprint`, pure — no crypto API), so a key pasted
 * again in the delete dialog can match a box's recorded fingerprint exactly as it does against the server. The old
 * deterministic stand-in remains for a line that has no decodable blob (never reached through the POST, which validates first).
 */
function mockSshFingerprint(key: string): string {
  const real = sshPublicKeyFingerprint(key);
  if (real) return real;
  const norm = key.trim().split(/\s+/).slice(0, 2).join(' ');
  let h1 = 5381, h2 = 52711;
  for (let i = 0; i < norm.length; i++) { h1 = ((h1 * 33) ^ norm.charCodeAt(i)) >>> 0; h2 = ((h2 * 31) ^ norm.charCodeAt(i)) >>> 0; }
  return 'SHA256:' + (h1.toString(36) + h2.toString(36)).repeat(6).slice(0, 43);
}

// SP accounts the wizard registered THIS session via POST /mt/accounts (the Vault-backed credential model — R3.4).
// The mock DISCARDS the secret/cert value: it stores ONLY the source + metadata, so no secret ever sits in the browser
// store (design §4 / §5.3). A fresh SP account is "credential registered — not yet verified" (F2); a recheck simulates
// a successful live ARM token probe → healthy (in a real env with no `az` the probe honestly fails).
type MockSpSource = 'sp-secret' | 'sp-cert';
// `scopeRg` = the wizard Step-5 choice (null = subscription-wide). Role state simulates the RECHECK's role-usable
// probe (wizard-v2 Round-3): 'unknown' until probed; the FIRST probe after a connect/scope-change returns 'blocked'
// (simulating RBAC-propagation lag / a not-yet-made grant — so the amber auto-retry state is demoable), the SECOND
// flips to 'ok' (the auto-retry then turns it green, exactly the production arc). `roleOkAt` is stamped on the flip.
type MockRoleState = 'unknown' | 'blocked' | 'ok';
type MockSpAccount = {
  id: string; name: string; subscriptionId: string; source: MockSpSource; verified: boolean;
  secretExpiresAt: string | null; scopeRg: string | null; roleState: MockRoleState; roleProbes: number;
  roleOkAt: string | null; seeded?: boolean;
  costState?: 'ok' | 'forbidden' | 'unauthorized' | 'unavailable' | null;
  // A5 (verify check 4): the Monitoring probe's simulated outcome. null/undefined = never probed (declared-only path).
  monitoringState?: 'ok' | 'forbidden' | null;
  monitoringOkAt?: string | null;
  costOkAt?: string | null;
  costAckAt?: string | null;
  declaredNetcAt?: string | null;
  declaredMonAt?: string | null;
  clientId?: string | null; // SP appId (non-secret) — pre-fills the cost-grant az command (parity with SafeMtAccount)
};
// ac3 is SEEDED (not session-created) so the Fix flow's PATCH/recheck/DELETE actually work on the demo SP row
// (codex impl-1 F3: a static ac3 opened the Fix wizard but every mutation 404'd). Excluded from the 'empty' scenario.
// ac4 is the INCIDENT row (§4.0 every state demoable): signs in fine but role-blocked — the "UI green, worker 403" fix flow.
/**
 * A FACTORY, re-run by `resetMockState` (2026-09-19). This was a module-level literal that the reset never touched, so a
 * test that removed or mutated an SP account leaked that into every test after it — found when an account-removal
 * test made a later, unrelated prerequisites test fail. Fresh objects each time: rows are mutated in place (health,
 * role state), so re-using the same objects would leak those mutations too.
 */
const seedSpAccounts = (): MockSpAccount[] => [
  { id: 'ac3', name: 'contoso-dev', subscriptionId: '33333333-3333-3333-3333-333333333333', source: 'sp-secret', verified: true, secretExpiresAt: '2026-09-01', scopeRg: 'fabrikam-nonprod', roleState: 'ok', roleProbes: 1, roleOkAt: '2026-07-01T08:00:00.000Z', costState: 'ok', costOkAt: '2026-07-01T08:00:01.000Z', monitoringState: 'ok', monitoringOkAt: '2026-07-01T08:00:02.000Z', clientId: 'a3a3a3a3-1111-4c3d-9e9e-333333333333', seeded: true },
  { id: 'ac4', name: 'azure-fabrikam', subscriptionId: '44444444-4444-4444-4444-444444444444', source: 'sp-secret', verified: true, secretExpiresAt: '2027-03-01', scopeRg: null, roleState: 'blocked', roleProbes: 1, roleOkAt: null, costState: 'forbidden', costOkAt: null, monitoringState: 'forbidden', clientId: 'a4a4a4a4-2222-4c3d-9e9e-444444444444', seeded: true },
  // ac5: the TRANSIENT billed-cost state (§4.0 every state demoable — re-audit F3): signs in, role ok, cost API hiccup.
  // A recheck RESOLVES it (mirrors the real fresh probe: a genuine transient goes away on retry).
  { id: 'ac5', name: 'azure-portal-2', subscriptionId: '55555555-5555-5555-5555-555555555555', source: 'sp-secret', verified: true, secretExpiresAt: '2027-01-01', scopeRg: null, roleState: 'ok', roleProbes: 1, roleOkAt: '2026-07-04T11:20:00.000Z', costState: 'unavailable', costOkAt: null, clientId: 'a5a5a5a5-3333-4c3d-9e9e-555555555555', seeded: true },
  // ac6: the UNAUTHORIZED billed-cost state (cost-401-guidance design §5): the cost API REJECTS the subscription
  // (unsupported offer / tenant mismatch) — STICKY across rechecks; a role grant (and retry) can never fix it.
  { id: 'ac6', name: 'azure-sponsored', subscriptionId: '66666666-6666-6666-6666-666666666666', source: 'sp-secret', verified: true, secretExpiresAt: '2027-06-01', scopeRg: null, roleState: 'ok', roleProbes: 1, roleOkAt: '2026-07-04T09:00:00.000Z', costState: 'unauthorized', costOkAt: null, clientId: 'a6a6a6a6-4444-4c3d-9e9e-666666666666', seeded: true },
];
const spAccounts: MockSpAccount[] = seedSpAccounts();
/** The Identity-column label the SaaS Accounts list shows per credential model (design §3 reconcile-back). */
const identityForSource = (source: 'sp-secret' | 'sp-cert' | 'wif'): string =>
  source === 'sp-cert' ? 'SP · certificate (vaulted)' : source === 'sp-secret' ? 'SP · client secret (vaulted)' : 'Federated (secret-less)';
/** Project a mock SP account into the MtAccount row shape the list renders. Mirrors the REAL SafeMtAccount→MtAccount
 *  projection (web api.ts toAccountRow): tier is an HONEST "—" (an SP registration has no verified access tier — tier
 *  is the WIF/onboarding grant concept) and `currentTier` is absent so the upgrade panel fails closed, same as real. */
const ROLE_FORBIDDEN_MSG = 'The account lacks permission for this operation'; // the real safeAzureMessage 'forbidden' category
const COST_FORBIDDEN_MSG = 'billed-cost access forbidden — grant “Cost Management Reader” on the subscription';
// Mirrors the REAL probeCostAccess reason string byte-for-byte (mock↔real parity, §4.0).
const COST_UNAUTHORIZED_MSG = 'billed-cost access rejected by Azure Cost Management — not a role issue';
/**
 * The org's accounts, as GET /mt/accounts serves them for the scenario — and the population the Express create preflight
 * checks a name against (R7W-B1), as the API checks ALL of the org's accounts, whatever their route.
 */
function mockAccountRows(sc: Scenario) {
  // session-onboarded (WIF) accounts + session-registered SP accounts cascade into the list (§4.0). Each row carries
  // its credential-model `source` so the Identity column + the source-aware Manage panel render correctly (design §3).
  const sessionRows = onboardedAccounts.map((a) => ({ id: a.id, cloud: a.cloud, name: a.name, identity: a.identity, health: a.health, healthDetail: a.healthDetail, tier: a.tier, currentTier: a.grantedTier, source: 'wif' as const }));
  const spRows = [...spAccounts.map(spRow), ...mockExpressAccounts.map(expressView)];
  if (sc === 'empty') return [...sessionRows, ...spAccounts.filter((a) => !a.seeded).map(spRow), ...mockExpressAccounts.map(expressView)];
  return [
    // 'express-upgrade' lists its express fixtures FIRST, so each accounts-screen mark and the Create box reason show.
    ...(sc === 'express-upgrade' ? expressFixtureAccounts.map(expressView) : []),
    // A WIF account (secret-less) + a degraded WIF account + an SP-secret account — all three credential models are
    // demoable in the default scenario (design §3 reconcile-back; §4.0 every state on mock data).
    // ids/names come from WIRED_MT_ACCOUNTS so the create handler validates the SAME universe (no drift).
    { id: 'ac1', cloud: 'azure', name: WIRED_MT_ACCOUNTS.ac1, identity: identityForSource('wif'), health: 'healthy', healthDetail: 'Healthy', tier: 'power + wake', currentTier: 'activator', source: 'wif' as const },
    { id: 'ac2', cloud: 'azure', name: WIRED_MT_ACCOUNTS.ac2, identity: identityForSource('wif'), health: 'degraded', healthDetail: 'Cost-reader missing', tier: 'read-only', currentTier: 'readonly', source: 'wif' as const },
    ...sessionRows,
    ...spRows,
  ] as Array<{ id: string; name: string }>;
}

function spRow(a: MockSpAccount) {
  // Health parity with the REAL classifier (classifyMtAccountHealth) in ITS ordering: secret-expired outranks
  // everything (the root cause of a failed sign-in), then role-blocked (signs in but no usable RBAC role — the
  // incident state, wizard-v2 Round-3), then expiring(≤30d), then unchecked, then ok (codex impl-1 F4).
  const DAY = 86_400_000;
  const daysLeft = a.secretExpiresAt ? Math.ceil((new Date(a.secretExpiresAt).getTime() - Date.now()) / DAY) : null;
  let healthStatus: 'ok' | 'unchecked' | 'secret-expiring' | 'secret-expired' | 'role-blocked' | 'cost-blocked';
  let health: 'healthy' | 'degraded' | 'down';
  let detail: string;
  const durableCost = a.costState === 'forbidden' || a.costState === 'unauthorized';
  const costAcked = a.costState === 'unauthorized' && a.costAckAt != null;
  if (daysLeft !== null && daysLeft <= 0) {
    healthStatus = 'secret-expired'; health = 'down';
    detail = daysLeft === 0 ? 'SP credential expired today — re-key it' : `SP credential expired ${-daysLeft}d ago — re-key it`;
  } else if (a.verified && a.roleState === 'blocked') {
    healthStatus = 'role-blocked'; health = 'down';
    detail = ROLE_FORBIDDEN_MSG;
  } else if (a.verified && durableCost && !costAcked) {
    // PERMISSIONS-AT-CONNECT D4 parity: a DURABLE cost failure is an ATTENTION state (spend untracked);
    // transient never escalates; the unauthorized ack suppresses this input only.
    healthStatus = 'cost-blocked'; health = 'degraded';
    detail = a.costState === 'unauthorized'
      ? 'billed cost not available on this subscription type — spend untracked; acknowledge in Manage → Verify access'
      : 'billed cost not readable — spend untracked (overpayment risk); grant “Cost Management Reader” on the subscription';
  } else if (daysLeft !== null && daysLeft <= 30) {
    healthStatus = 'secret-expiring'; health = 'degraded';
    detail = `SP credential expires in ${daysLeft}d — rotate soon`;
  } else if (!a.verified) {
    healthStatus = 'unchecked'; health = 'degraded';
    detail = 'Not checked yet — run a recheck';
  } else {
    healthStatus = 'ok'; health = 'healthy';
    detail = costAcked
      ? 'Healthy — cost unavailable on this subscription type (acknowledged)'
      : a.secretExpiresAt ? `Healthy · secret expires ${new Date(a.secretExpiresAt).toISOString().slice(0, 10)}` : 'Healthy · credential authenticates';
  }
  return {
    id: a.id, cloud: 'azure' as const, name: a.name, nameGeneration: 1 as const, subscriptionId: a.subscriptionId, identity: identityForSource(a.source),
    health, healthStatus, healthDetail: detail, tier: '—', source: a.source,
    // Verify check-2 surface (parity with the real SafeMtAccount): scope + role markers. OK + 0 boxes is NOT an error.
    scopeRg: a.scopeRg,
    lastTokenOkAt: a.verified ? new Date().toISOString() : null,
    lastRoleOkAt: a.roleOkAt,
    lastRoleError: a.roleState === 'blocked' ? ROLE_FORBIDDEN_MSG : null,
    lastRoleBoxCount: a.roleState === 'ok' ? (a.scopeRg ? 3 : 8) : null,
    // Verify check-3 surface (parity with the real recheck's cost probe — OPTIONAL access, never health-changing).
    lastCostOkAt: a.costState === 'ok' ? (a.costOkAt ?? new Date().toISOString()) : (a.costOkAt ?? null),
    lastCostError: a.costState === 'forbidden' ? COST_FORBIDDEN_MSG
      : a.costState === 'unauthorized' ? COST_UNAUTHORIZED_MSG
      : a.costState === 'unavailable' ? 'billed-cost service unavailable — transient; retry later' : null,
    lastCostErrorCategory: a.costState === 'forbidden' ? 'forbidden'
      : a.costState === 'unauthorized' ? 'unauthorized'
      : a.costState === 'unavailable' ? 'transient' : null,
    costAcknowledgedAt: a.costAckAt ?? null,
    // Verify check-4 surface (A5 parity — the zero-VM-safe Activity-Log probe): a live 'ok' upgrades the
    // Monitoring badge from declared→proven; forbidden mirrors the real categorized reason.
    lastMonitoringOkAt: a.monitoringState === 'ok' ? (a.monitoringOkAt ?? new Date().toISOString()) : (a.monitoringOkAt ?? null),
    lastMonitoringError: a.monitoringState === 'forbidden'
      ? 'activity-log access forbidden — grant “Monitoring Reader” on the subscription' : null,
    lastMonitoringErrorCategory: a.monitoringState === 'forbidden' ? 'forbidden' : null,
    declaredGrants: { networkContributor: a.declaredNetcAt ?? null, monitoringReader: a.declaredMonAt ?? null },
    clientId: a.clientId ?? null,
  };
}
const AZURE_GUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
// Azure RG-name grammar (mirror of the real DTO/service): 1–90 of alphanumerics/._()-, no trailing period.
const RG_NAME_MOCK = /^[A-Za-z0-9._()-]{1,90}$/;
const rgNameInvalid = (rg: string): boolean => !RG_NAME_MOCK.test(rg) || rg.endsWith('.');

// The least-priv role JSON the security reviewer reads (design §4 — the SHAPE; exact strings are GATE-B-confirmed).
function roleJsonFor(provider: MockProvider, tier: MockTier): Record<string, unknown> {
  const read = provider === 'azure'
    ? ['Microsoft.Compute/virtualMachines/read', 'Microsoft.Compute/virtualMachines/instanceView/read', 'Microsoft.CostManagement/query/read']
    : provider === 'aws'
      ? ['ec2:DescribeInstances', 'ce:GetCostAndUsage']
      : ['compute.instances.get', 'compute.instances.list'];
  const power = provider === 'azure'
    ? ['Microsoft.Compute/virtualMachines/start/action', 'Microsoft.Compute/virtualMachines/deallocate/action', 'Microsoft.Resources/tags/write (manualOverride* only — scoped to the managed RG)']
    : provider === 'aws'
      ? ['ec2:StartInstances', 'ec2:StopInstances', `ec2:CreateTags/DeleteTags (manualOverride* keys only, double-conditioned managedBy+${NEW_NAMES.ownerTag})`]
      : ['compute.instances.start', 'compute.instances.stop'];
  const activator = provider === 'azure'
    // parity with the corrected model (2026-07-23): the STANDING Azure role has NO EventGrid action — the
    // install-time IaC creates the topic/subscription; events reach the app as webhook pushes.
    ? ['(no standing event permission — Event Grid topic/subscription are created once by the install IaC)']
    : provider === 'aws'
      ? ['sqs:ReceiveMessage (install-created relay; consume only)']
      : ['pubsub.subscriptions consume (install-created channel)'];
  const allow = [...read, ...(tierIncludes(tier, 'power') ? power : []), ...(tierIncludes(tier, 'activator') ? activator : [])];
  return {
    role: `${NEW_NAMES.guidePrefix}devboxes-operator`,
    provider,
    tier,
    allow,
    // explicit deny-list — least-priv by construction (design §4 / §5 A5). DNS-free (A7).
    deny: ['data disks · snapshots', 'IAM / role-assignment admin', 'VM/instance create + delete', 'subscription Owner / Contributor at sub scope', 'any DNS / zone / _acme-challenge'],
    scoped: provider === 'azure' ? 'resourceGroup = rg-spot-*' : provider === 'aws' ? `tag ${NEW_NAMES.managedTag} AND ${NEW_NAMES.ownerTag}=<org-nonce>` : 'project label vmBelongsToOrgAccount',
    revoke: 'remove the role assignment / delete the role — instant, customer-controlled, anytime',
  };
}

const FORM_FOR: Record<MockProvider, 'terraform' | 'cfn-stackset' | 'bicep' | 'gcp-tf'> = { azure: 'bicep', aws: 'cfn-stackset', gcp: 'gcp-tf' };
const IDENTITY_FOR: Record<MockProvider, string> = {
  azure: 'Entra app + scoped SP (secret-less)',
  aws: 'cross-account role + ExternalId (secret-less)',
  gcp: 'Workload Identity Federation (secret-less)',
};

function dryRunPlan(provider: MockProvider, tier: MockTier) {
  const willCreate: { kind: string; name: string; detail: string }[] = [];
  if (provider === 'azure') willCreate.push({ kind: 'scoped-sp', name: `${NEW_NAMES.guidePrefix}devboxes-sp`, detail: 'scoped SP via admin consent (no secret held by us)' }, { kind: 'custom-role', name: `${NEW_NAMES.guidePrefix}devboxes-operator`, detail: 'custom RBAC role on the managed RG only' });
  if (provider === 'aws') willCreate.push({ kind: 'iam-role', name: `${NEW_NAMES.guidePrefix}devboxes-operator`, detail: 'cross-account role; trust policy enforces your ExternalId' });
  if (provider === 'gcp') willCreate.push({ kind: 'wif-pool', name: `${NEW_NAMES.guidePrefix}devboxes-pool`, detail: 'Workload Identity Pool + Provider (dual-audience)' }, { kind: 'custom-role', name: `${NEW_NAMES.guidePrefix}devboxes-operator`, detail: 'least-priv custom role + impersonated SA' });
  if (tierIncludes(tier, 'activator')) {
    // parity with the real preview (2026-07-23): Azure's standing role holds NO event permission — the
    // install IaC creates the Event Grid topic+subscription once; other clouds keep the read/consume channel.
    willCreate.push(provider === 'azure'
      ? { kind: 'event-channel-install', name: `${NEW_NAMES.guidePrefix}events`, detail: 'install-time Event Grid system-topic + subscription creation (one-time IaC); the standing role adds NO event permission — events arrive as webhook pushes' }
      : { kind: 'event-channel-read', name: `${NEW_NAMES.guidePrefix}events-read`, detail: 'READ/consume on the install-created event channel (no write)' });
  }
  return {
    v: 1 as const,
    provider,
    tier,
    form: FORM_FOR[provider],
    willCreate,
    rolePolicyJson: roleJsonFor(provider, tier),
    templateDownloadRef: `signed://iac/${provider}/${tier}/v1`,
    guardrailNotes: [
      provider === 'aws' ? 'An SCP may deny iam:CreateRole — the StackSet then fails predictably (named, not bypassed).' : provider === 'azure' ? `An Azure Policy may forbid a role at RG scope; managedBy/${NEW_NAMES.ownerTag} are deny-protected by an optional customer policy.` : 'A GCP org-policy may restrict WIF pools; shared-project isolation is app-side until RM-tag IAM.',
      'Apply with YOUR cloud admin — we never hold admin. Uninstall = apply the reverse IaC / delete the role (revokes instantly).',
    ],
  };
}

const capFlags = (granted: MockTier) => ({
  canRead: true,
  canCost: true,
  canPower: tierIncludes(granted, 'power'),
  canActivate: tierIncludes(granted, 'activator'),
});
// EFFECTIVE flags (design §4 / real effectiveCapabilityFlags): on `needs-attention` the ungranted tier's flags stay
// FALSE — only canRead/canCost (the always-granted advisory base) are true until the org-admin verifies/accepts.
const effectiveCapFlags = (granted: MockTier, state: 'verified' | 'needs-attention') =>
  state === 'verified' ? capFlags(granted) : { canRead: true, canCost: true, canPower: false, canActivate: false };
const tierLabel = (t: MockTier) => (t === 'readonly' ? 'read-only + cost' : t === 'power' ? 'power + start/stop' : 'power + wake');

/**
 * The ONE account universe `GET /mt/accounts` serves — the wired demo rows, session-onboarded (WIF), session-registered
 * SPs, and the legacy store. Every route that takes an `accountId` validates against THIS, as the real routes all
 * resolve through the org's one accounts repo. Event-source create used to check its own prerequisite FIXTURES
 * instead, so it refused five of the eight accounts the screen offered (found in the eyes-on capture, 2026-09-19).
 */
function mtAccountName(id: string | null | undefined): string | undefined {
  if (!id) return undefined;
  return WIRED_MT_ACCOUNTS[id]
    ?? onboardedAccounts.find((a) => a.id === id)?.name
    ?? spAccounts.find((a) => a.id === id)?.name
    ?? db.accounts.find((a) => a.id === id)?.name;
}

function matchId(path: string, prefix: string, suffix = ''): string | null {
  const m = path.match(new RegExp(`^${prefix}/([^/]+)${suffix}$`));
  return m ? m[1] : null;
}

// ── Per-account CAPABILITIES mock (design/CAPABILITY-MANAGEMENT-DESIGN.md, §4.0) ──────────────────────────────────
// Session-scoped admin intent overrides set via PATCH (default = recommended-on). Faithful to CapabilityStatusV1.
const mockCapIntent: Record<string, Partial<Record<ToggleableCapabilityKey, boolean>>> = {};
function mockCapabilities(accountId: string, express?: MockExpressGrantRecord): CapabilityStatusV1[] {
  const io = mockCapIntent[accountId] ?? {};
  const degraded = accountId === 'ac2'; // the degraded demo account: create not fully granted, cost missing
  // GRANT-1 W4 (capability-status.ts): an EXPRESS account on manifest v1 certainly cannot create a box — `missing` with
  // the "update the permissions" reason, never the effective `declared`; run-command is not part of any express grant.
  const expressV1 = !!express && (express.expressManifestVersion ?? 1) < 2;
  const base: Array<{ key: CapabilityStatusV1['key']; title: string; toggleable: boolean; grantState: CapabilityGrantState; scopeLevel: 'rg' | 'subscription'; requiredRole: string | null }> = [
    { key: 'observe', title: 'See VMs (inventory + power state)', toggleable: false, grantState: 'granted', scopeLevel: 'rg', requiredRole: 'Virtual Machine Contributor' },
    { key: 'power', title: 'Start / deallocate + override tags', toggleable: true, grantState: 'declared', scopeLevel: 'rg', requiredRole: 'Virtual Machine Contributor' },
    { key: 'cost-billed', title: 'Billed spend (Cost Management actuals)', toggleable: true, grantState: degraded ? 'missing' : 'granted', scopeLevel: 'subscription', requiredRole: 'Cost Management Reader' },
    { key: 'monitoring', title: 'Activity / eviction history + CPU metrics', toggleable: true, grantState: 'declared', scopeLevel: 'subscription', requiredRole: 'Monitoring Reader' },
    { key: 'create', title: 'Create box (VM + disk lifecycle)', toggleable: true, grantState: degraded ? 'partial' : expressV1 ? 'missing' : 'declared', scopeLevel: 'rg', requiredRole: 'VM + Network Contributor' },
    { key: 'run-command', title: 'Run command inside a box (org-admin)', toggleable: true, grantState: express ? 'not-applicable' : 'declared', scopeLevel: 'rg', requiredRole: 'Virtual Machine Contributor' },
    { key: 'events', title: 'Spot eviction webhook install', toggleable: false, grantState: 'not-applicable', scopeLevel: 'rg', requiredRole: null },
  ];
  return base.map((r): CapabilityStatusV1 => {
    const intent = r.toggleable ? io[r.key as ToggleableCapabilityKey] ?? true : true;
    const usable = r.grantState === 'granted' || r.grantState === 'declared';
    const effective = intent && usable;
    const reason = effective
      ? null
      : !intent
        ? 'disabled by admin (capability turned off)'
        : r.grantState === 'partial'
          ? 'create needs Network Contributor'
          : r.grantState === 'missing'
            ? (expressV1 && r.key === 'create' ? expressV1MissingReason(EXPRESS_V1_CANNOT_CREATE, express!.scopeRg) : 'not granted')
            : r.grantState === 'not-applicable'
              ? (express && r.key === 'run-command' ? 'not part of the permissions an express connection grants' : 'install-time only — not an account grant')
              : null;
    return {
      v: 1, key: r.key, title: r.title, toggleable: r.toggleable, intent, grantState: r.grantState, effective,
      scopeLevel: r.scopeLevel, requiredRole: r.requiredRole,
      missing: r.grantState === 'partial' ? ['Network Contributor'] : r.grantState === 'missing'
        ? (expressV1 && r.key === 'create' ? [...requiredCapability('create').actions] : [r.requiredRole ?? r.key]) : [],
      probeHealth: 'ok', lastSuccessAt: null, reason,
    };
  });
}


export function handle(method: string, rawPath: string, body: unknown): MockResult {
  /**
   * The query string is split off ONCE, here, and every route matches the bare path (2026-09-19).
   *
   * The browser installer used to drop the query before calling this, while tests called it WITH the query — so
   * every route that reads one (delivery paging, SSH key `scope`, cost `region`, permissions `accountId`, …)
   * behaved one way under test and another in the demo: an org-scoped SSH key could not be verified or deleted in
   * the browser, and an event source's drawer showed another source's deliveries. Both callers now pass the
   * query; this is the one place that splits it.
   */
  const qAt = rawPath.indexOf('?');
  const path = qAt < 0 ? rawPath : rawPath.slice(0, qAt);
  const query = new URLSearchParams(qAt < 0 ? '' : rawPath.slice(qAt + 1));
  const sc = getScenario();
  const role = getRole();
  /**
   * The capacity / quota scenarios as ONE projection of a stored box (2026-10-21). The box list and the idle card each
   * applied the scenario with their own copy of the rule, and the single-box read did not apply it at all: in scenario
   * `capacity` the list said "Capacity blocked" while the box's own page said "Running", with no block and no backoff
   * notice. Every mt read of a box goes through this one rule, including the failure COUNT: the box page's notice
   * and its dry-run once said 4 and 0 failed starts side by side, because each read the count from a different place.
   * Capacity shows four failures in a row (the countdown demo); a quota block has at least the one failed start that
   * revealed it.
   */
  const scenarioVm = (v: (typeof db.vms)[number]): (typeof db.vms)[number] =>
    // 'idle-desired-stopped': the running build agent's mirrored desired state is 'stopped' (a stop is wanted, not yet done)
    // — the idle rule then reads 'not-running' for a box that IS running. Same projection for the list and the box page.
    sc === 'idle-desired-stopped' && v.id === IDLE_SCENARIO_BOX ? { ...v, desiredState: 'stopped' }
    // 'drift-b': the quarantined box is an on-demand one that lost BOTH ownership tags (case B of the recovery, design §14)
    : sc === 'drift-b' && v.id === 'vm4' ? { ...v, priority: 'on-demand', maxPrice: null }
    : v.priority !== 'spot' ? v
      // 'start-accepted': Azure accepted a start a minute ago and the box is still down — the capacity failure on record
      // reads as a PREVIOUS failure, not a current block (the real toSafe `pending` rule; see `startPending`).
      : sc === 'start-accepted' && v.id === 'vm2'
        ? { ...v, powerState: 'deallocated', lastStartError: 'capacity', spotStartFailures: 2, startAcceptedAt: new Date(BACKOFF_ANCHOR_MS - 60_000).toISOString() } as (typeof db.vms)[number]
        // …and `spot-blocked` (vm3) shows the OTHER backoff: a TRANSIENT start failure (a timeout or throttling, or an
        // accepted start that never came up) — not a block class, so no reason and no capacity flag, only the retry
        // countdown with the neutral wait sentence. Two failures in a row, last attempt when the mock loaded.
        : sc === 'start-accepted' && v.id === 'vm3'
          ? { ...v, powerState: 'deallocated', lastStartError: 'transient', spotStartFailures: 2 } as (typeof db.vms)[number]
      : sc === 'capacity' ? { ...v, capacityBlocked: true, powerState: 'deallocated', spotStartFailures: 4 }
        : sc === 'quota' ? { ...v, quotaBlocked: true, powerState: 'deallocated', spotStartFailures: Math.max(v.spotStartFailures ?? 0, 1) }
          : v;
  /**
   * GRANT-1 W5: under 'express-upgrade' the private box `spot-blocked` (vm3) is managed through the express account
   * bound to `rg-legacy`, and its network lives in another group — so its Bastion search covers rg-legacy only, a Bastion
   * create is refused `outside-connection-scope`, and a quota request is refused `capability-unavailable`, as the API does.
   */
  const expressBoxAccount = (vmId: string) => (sc === 'express-upgrade' && vmId === 'vm3' ? expressFixtureAccounts.find((a) => a.id === 'express-v1') : undefined);

  // ---- auth / health / status ----
  if (path === '/health') return ok({ status: 'ok', db: 'up', time: new Date().toISOString() });
  if (path === '/auth/csrf') return ok({ csrfToken: 'mock-csrf' });
  // /auth/me carries the GLOBAL platform role ('admin' | 'operator'), as the real server does — never the org role.
  if (path === '/auth/me') return ok({ username: 'admin', role: getPlatformAdmin() ? 'admin' : 'operator' });
  if (path === '/auth/my-ip') return ok({ ip: '203.0.113.7', private: false }); // create-box CIDR autofill parity (documentation IP; public → no external lookup fires in mock mode)
  if (path === '/auth/login') return ok({ username: 'admin', role: getPlatformAdmin() ? 'admin' : 'operator' });
  if (path === '/auth/logout') return ok({});
  if (path === '/auth/register' && method === 'POST') {
    const u = (body as { username?: string })?.username;
    return { status: 201, body: { username: u ?? 'new-user' } };
  }
  if (path === '/auth/login/2fa' && method === 'POST') {
    const code = (body as { code?: string })?.code;
    if (code === '000000') return err(401, 'two-factor mismatch'); // demo: this code always fails
    return ok({ username: 'admin', role: getPlatformAdmin() ? 'admin' : 'operator' }); // the PLATFORM role, like /auth/me (T11)
  }

  // ---- billing / entitlements (mock plan state) ----
  if (path === '/billing/me' && method === 'GET') {
    applyPendingCheckout(); // the simulated webhook lands before the next read
    const spec = PLAN_CATALOG_V1[mockBilling.planTier];
    return ok({
      planTier: mockBilling.planTier,
      status: mockBilling.planTier === 'free' ? 'none' : 'active',
      // wire-shape parity with the real API: unlimited serializes as null (JSON has no Infinity)
      entitlement: { maxServers: spec.maxServers, maxUsers: spec.maxUsers },
      canGrow: true,
      reason: mockBilling.planTier === 'free' ? 'free-no-subscription' : 'active',
      usage: { users: mockBilling.members.length, servers: db.vms.length },
    });
  }
  if (path === '/billing/checkout' && method === 'POST') {
    if (role !== 'admin') return err(403, 'org-admin required to change the plan');
    const tier = (body as { tier?: string })?.tier;
    if (!tier || !(tier in PLAN_CATALOG_V1) || !PLAN_CATALOG_V1[tier as PlanTierV1].paid) return err(400, 'tier must be a paid plan tier');
    // parity with the real route: an org with a live subscription must upgrade in place, never re-checkout
    if (PLAN_CATALOG_V1[mockBilling.planTier].paid) return err(409, 'this organization already has a subscription — use upgrade/downgrade instead');
    // WEBHOOK-ONLY semantics (§9.4): starting a checkout never changes the entitlement — the tier is
    // parked and applied on the next billing read (the simulated webhook). See applyPendingCheckout.
    pendingCheckoutTier = tier as PlanTierV1;
    pendingCheckoutInterval = (body as { interval?: string })?.interval === 'year' ? 'year' : 'month';
    return ok({ url: '/billing?upgraded=' + tier }); // real flow → a Stripe Checkout URL (https)
  }
  if (path === '/platform/billing/subscriptions' && method === 'GET') {
    if (!getPlatformAdmin()) return err(403, 'forbidden'); // the GLOBAL platform role, not the org role
    const paid = PLAN_CATALOG_V1[mockBilling.planTier].paid;
    const rows = paid ? [{
      rootOrgId: 'o-mock', orgName: 'Acme (mock)', planTier: mockBilling.planTier,
      planLabel: PLAN_CATALOG_V1[mockBilling.planTier].label, status: 'active',
      billingInterval: 'month', currentPeriodEnd: '2026-08-01T00:00:00.000Z',
      pendingDowngradeTier: mockBilling.pendingDowngradeTier ?? null, stripeSubscriptionId: 'sub_mock',
      lastStripeEventAt: '2026-07-19T12:00:00.000Z', needsReconcile: false, updatedAt: '2026-07-19T12:00:00.000Z',
    }] : [];
    const summary = paid ? { [mockBilling.planTier]: { month: 1, year: 0, unknown: 0 } } : {};
    // A customer who has already left, whose refund is held for a decision (D1). The row stays after the decision, as
    // the real list keeps a canceled subscription; only its hold goes.
    const held = [{
      rootOrgId: 'o-mock-left', orgName: 'Globex (mock)', planTier: 'free', planLabel: PLAN_CATALOG_V1.free.label, status: 'canceled',
      billingInterval: 'month', currentPeriodEnd: '2026-07-01T00:00:00.000Z', pendingDowngradeTier: null, stripeSubscriptionId: 'sub_mock_held',
      lastStripeEventAt: '2026-07-10T12:00:00.000Z', needsReconcile: false, updatedAt: '2026-07-10T12:00:00.000Z',
      refundsNeedingAction: 0, refundHolds: mockRefundHolds,
    }];
    return ok({ subscriptions: [...rows, ...held], summary });
  }
  if (/^\/platform\/billing\/invoices\//.test(path) && method === 'GET') {
    if (!getPlatformAdmin()) return err(403, 'forbidden'); // the GLOBAL platform role, not the org role
    return ok({ invoices: [
      { id: 'in_mock1', number: 'ACME-0001', created: '2026-07-01T00:00:00.000Z', amountDue: 4900, amountPaid: 4900, currency: 'usd', status: 'paid', hostedInvoiceUrl: null, invoicePdf: null },
    ] });
  }
  if (/^\/platform\/billing\/subscriptions\/.+\/cancel$/.test(path) && method === 'POST') {
    if (!getPlatformAdmin()) return err(403, 'forbidden'); // the GLOBAL platform role, not the org role
    const immediate = (body as { immediate?: boolean })?.immediate === true;
    if (immediate) { mockBilling.planTier = 'free'; mockBilling.pendingDowngradeTier = null; }
    else mockBilling.pendingDowngradeTier = 'free';
    return ok({ canceled: true, immediate, refund: immediate ? { amount: 2450, currency: 'usd', refunds: [{ paymentIntent: 'pi_mock1', amount: 2450, refundId: 're_mock1', status: 'pending' }], error: null } : null });
  }
  if (/^\/platform\/billing\/subscriptions\/.+\/refund-hold(?:-refresh|-preview)?$/.test(path) && method === 'POST') {
    if (!getPlatformAdmin()) return err(403, 'forbidden');
    const b = (body ?? {}) as { subscriptionId?: string; revision?: number; snapshotDigest?: string; decisions?: RefundLocalDecisionV1[]; previewDigest?: string };
    if (typeof b.subscriptionId !== 'string' || !b.subscriptionId) return err(400, 'subscriptionId is required');
    const hold = path.split('/')[4] === 'o-mock-left' ? mockRefundHolds.find(h => h.subscriptionId === b.subscriptionId) : undefined;
    if (!hold) return err(404, 'no held refund for this subscription');
    if (hold.reason !== 'unlabelled-prior-refund') return err(409, 'this hold has no service/goodwill question');
    if (path.endsWith('-refresh')) {
      hold.review = { ...hold.review, revision: hold.review.revision + 1, snapshotDigest: String(++mockRefundPreviewCounter).padStart(64, '0'), snapshotAt: new Date().toISOString() };
      mockRefundPreviews.delete(String(hold.subscriptionId)); return ok({ review: hold.review });
    }
    if (b.revision !== hold.review.revision || b.snapshotDigest !== hold.review.snapshotDigest) return err(409, 'refund details changed — refresh');
    const sources = hold.review.sources.filter(r => r.observedKind === 'unlabelled' && !['failed', 'canceled'].includes(r.status));
    if (!Array.isArray(b.decisions) || b.decisions.length !== sources.length || new Set(b.decisions.map(d => d?.refundId)).size !== sources.length || b.decisions.some(d => !d || typeof d !== 'object' || !sources.some(r => r.refundId === d.refundId) || !['service', 'goodwill'].includes(d.treatAs))) return err(400, 'choose exactly once for each unlabelled refund');
    const choices = [...b.decisions].sort((a, b) => a.refundId < b.refundId ? -1 : 1);
    const amount = Math.max(0, Number(hold.ifGoodwill) - choices.filter(d => d.treatAs === 'service').reduce((sum, d) => sum + sources.find(r => r.refundId === d.refundId)!.amount, 0));
    const requestKey = JSON.stringify({ subscriptionId: b.subscriptionId, revision: b.revision, snapshotDigest: b.snapshotDigest, choices });
    if (path.endsWith('-preview')) {
      const proof = String(++mockRefundPreviewCounter).padStart(64, '0'); mockRefundPreviews.set(b.subscriptionId!, { request: requestKey, proof, amount });
      return ok({ preview: { subscriptionId: b.subscriptionId, revision: b.revision, snapshotDigest: b.snapshotDigest, previewDigest: proof, amount, currency: hold.currency } });
    }
    const preview = mockRefundPreviews.get(b.subscriptionId!);
    if (!preview || preview.request !== requestKey || preview.proof !== b.previewDigest || preview.amount !== amount) return err(409, 'review and confirm the current amount');
    mockRefundPreviews.delete(b.subscriptionId!); mockRefundHolds = mockRefundHolds.filter(h => h !== hold);
    return ok({ refund: { amount, currency: hold.currency, refunds: amount > 0 ? [{ paymentIntent: 'pi_mockheld', amount, refundId: 're_mockheld', status: 'pending' }] : [], error: null } });
  }
  if (/^\/platform\/billing\/subscriptions\/.+\/refund-resolved-outside$/.test(path) && method === 'POST') {
    if (!getPlatformAdmin()) return err(403, 'forbidden');
    const b = (body ?? {}) as { subscriptionId?: string; revision?: number; snapshotDigest?: string; amountMinor?: number; currency?: string };
    if (typeof b.subscriptionId !== 'string' || !b.subscriptionId) return err(400, 'subscriptionId is required');
    const hold = path.split('/')[4] === 'o-mock-left' ? mockRefundHolds.find(h => h.subscriptionId === b.subscriptionId) : undefined;
    if (!hold) return err(404, 'no held refund for this subscription');
    if (hold.reason === 'unlabelled-prior-refund') return err(409, 'answer the service/goodwill question instead');
    if (b.revision !== hold.review.revision || b.snapshotDigest !== hold.review.snapshotDigest) return err(409, 'held record changed — refresh');
    if ((b.amountMinor !== undefined) !== (b.currency !== undefined) || (b.amountMinor !== undefined && (!Number.isSafeInteger(b.amountMinor) || b.amountMinor < 0 || !stripeCurrencyInfo(b.currency) || b.currency !== hold.currency || (['isk', 'ugx'].includes(b.currency!) && b.amountMinor % 100 !== 0)))) return err(400, 'invalid outside amount');
    const live = hold.live as { pending: number } | undefined;
    if (live?.pending) return err(409, 'a refund is still settling');
    mockRefundHolds = mockRefundHolds.filter(h => h !== hold);
    return ok({ refund: { amount: 0, currency: hold.currency, refunds: [], settled: true, reason: 'settled outside this system by a person', error: null } });
  }
  if (/^\/platform\/billing\/subscriptions\/.+\/refund-retry$/.test(path) && method === 'POST') {
    if (!getPlatformAdmin()) return err(403, 'forbidden'); // the GLOBAL platform role, not the org role
    return ok({ refund: { amount: 2450, currency: 'usd', refunds: [{ paymentIntent: 'pi_mock1', amount: 2450, refundId: 're_mock2', status: 'succeeded' }], reason: 'already refunded', error: null } });
  }
  /**
   * D18 — terminate for abuse/fraud. MIRRORS the real route's refusals (§4.0 real-ahead: a mock that accepts what
   * the server refuses teaches a flow that 400s): the platform role, the mandatory trimmed reason, and the
   * subscription-identity guard. It refunds nothing, exactly as the real one does not.
   */
  if (path.startsWith('/platform/billing/subscriptions/') && path.endsWith('/terminate') && method === 'POST') {
    if (!getPlatformAdmin()) return err(403, 'forbidden');
    const b = (body ?? {}) as { reason?: unknown; expectedSubscriptionId?: string };
    const reason = typeof b.reason === 'string' ? b.reason.trim() : '';
    if (reason.length < 10 || reason.length > 500) return err(400, 'reason must be 10–500 characters');
    if (b.expectedSubscriptionId && b.expectedSubscriptionId !== 'sub_mock') {
      return err(409, "this org's subscription changed since the screen was drawn — nothing was terminated; refresh and check before retrying");
    }
    mockBilling.planTier = 'free'; mockBilling.billingInterval = null; mockBilling.pendingDowngradeTier = null;
    audit('terminate', 'platform-admin', `terminated for abuse: ${reason}`);
    return ok({ terminated: true, refunded: false, reason });
  }
  /**
   * CONNECT MICROSOFT — the interactive, user-authorized connection. The mock had NO handlers for it at all, so the
   * whole panel rendered as nothing in the prototype build (`status()` 404s, the panel swallows it and stays
   * hidden) — a shipped surface the mock did not depict (§4.0). Added 2026-09-25 with the readiness card, so the
   * flow and its "what has this proven" states are demoable and capturable.
   *
   * The `error` scenario makes the VM list refuse with 403, which is how the readiness card's REFUSED row is
   * reached; `capacity` makes discovery half-fail, which is how the partial-discovery copy is reached.
   */
  if (path.startsWith('/mt/azure-interactive/')) {
    const half = getScenario() === 'capacity';
    const connections = interactiveConnections();
    if (path === '/mt/azure-interactive/status' && method === 'GET') return ok({ enabled: true, connections: connections.map(c => half ? { ...c, subscriptions: [], discovery: { subscriptions: 'failed', tenants: 'ok' } } : c) });
    if (path === '/mt/azure-interactive/start' && method === 'POST') {
      const id = [...crypto.getRandomValues(new Uint8Array(24))].map(x => x.toString(16).padStart(2, '0')).join('');
      connections.unshift(seedInteractiveConnection(id)); saveInteractiveConnections();
      return ok({ authorizeUrl: `/accounts?azure_connection=connected&azure_connection_id=${id}` });
    }
    if (path === '/mt/azure-interactive/configure' && method === 'POST') {
      const input = body as AzureInteractiveConfigureV1;
      const selected = connections.find(c => c.id === input?.connection);
      if (!selected) return err(403, 'Reconnect Microsoft for this session');
      const name = typeof input.name === 'string' ? input.name.trim() : '';
      if (!name || name.length > 80 || [...name].some(c => c.charCodeAt(0) < 32 || (c.charCodeAt(0) >= 127 && c.charCodeAt(0) <= 159))) return err(400, 'Enter a connection name of 1 to 80 characters');
      if (half || input.subscriptionId !== mockAzureSubscription || (input.resourceGroup !== undefined && !['rg-dev', 'rg-test'].includes(input.resourceGroup))) return err(403, 'Choose a visible subscription and resource group');
      selected.name = name; selected.scope = { subscriptionId: input.subscriptionId, ...(input.resourceGroup ? { resourceGroup: input.resourceGroup } : {}) };
      saveInteractiveConnections(); return ok(selected);
    }
    if (path === '/mt/azure-interactive/disconnect' && method === 'POST') {
      const id = (body as { connection?: string } | undefined)?.connection;
      if (id && !connections.some(c => c.id === id)) return err(403, 'Connection not found');
      mockInteractiveConnections = id ? connections.filter(c => c.id !== id) : []; saveInteractiveConnections(); return ok({ disconnected: true });
    }
    if (path === '/mt/azure-interactive/disconnect-session' && method === 'POST') { mockInteractiveConnections = []; saveInteractiveConnections(); return ok({ disconnected: true }); }
    if (path === '/mt/azure-interactive/resource-groups' && method === 'GET') return ok([{ name: 'rg-dev' }, { name: 'rg-test' }]);
    if (path === '/mt/azure-interactive/vms' && method === 'GET') {
      // The error scenario is a REFUSAL (403), not an empty list — that is the readiness row we could not otherwise show.
      if (getScenario() === 'error') return err(403, 'Your Microsoft account does not have permission to list machines here');
      return ok([{ id: '/subscriptions/c/resourceGroups/rg-dev/providers/Microsoft.Compute/virtualMachines/spot-1',
        name: 'spot-1', resourceGroup: 'rg-dev', location: 'westeurope', priority: 'spot',
        powerState: 'deallocated', enrolled: false, manageable: true }]);
    }
    if (path === '/mt/azure-interactive/vm' && method === 'GET') {
      return ok({ id: query.get('resourceId') ?? '/vm', name: 'spot-1', resourceGroup: 'rg-dev', location: 'westeurope',
        priority: 'spot', powerState: 'running', enrolled: true, manageable: true });
    }
    if (path === '/mt/azure-interactive/enroll' && method === 'POST') return ok({});
    if (path === '/mt/azure-interactive/power' && method === 'POST') {
      return ok({ action: (body as { action?: string })?.action ?? 'start', status: 'submitted', auditRecorded: true });
    }
  }
  if (path === '/platform/billing/reconcile' && method === 'POST') {
    if (!getPlatformAdmin()) return err(403, 'forbidden'); // the GLOBAL platform role, not the org role
    const total = PLAN_CATALOG_V1[mockBilling.planTier].paid ? 1 : 0;
    mockReconcileJob = { status: 'completed', startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), total, processed: total, synced: total, failed: [] };
    return ok({ started: true, job: { ...mockReconcileJob, status: 'running', processed: 0, synced: 0 } });
  }
  if (path === '/platform/billing/reconcile/status' && method === 'GET') {
    if (!getPlatformAdmin()) return err(403, 'forbidden'); // the GLOBAL platform role, not the org role
    return ok({ job: mockReconcileJob });
  }
  if (path === '/billing/cancel-downgrade' && method === 'POST') {
    if (role !== 'admin') return err(403, 'org-admin required to change the plan');
    if (!mockBilling.pendingDowngradeTier) return err(400, 'there is no scheduled downgrade to cancel');
    mockBilling.pendingDowngradeTier = null;
    return ok({ reverted: true });
  }
  if (path === '/billing/prices' && method === 'GET') {
    // parity with GET /billing/prices: the seed script's placeholder amounts, minor units, both intervals
    const amounts: Record<string, { month: number; year: number }> = {
      standard: { month: 1900, year: 19000 },
      professional: { month: 4900, year: 49000 },
      enterprise: { month: 19900, year: 199000 },
    };
    const prices = Object.fromEntries(Object.entries(amounts).map(([t, a]) => [t, {
      month: { amount: a.month, currency: 'usd' },
      year: { amount: a.year, currency: 'usd' },
    }]));
    return ok({ prices, testMode: true }); // mock deployment behaves like a Stripe TEST account
  }
  if (path === '/billing/upgrade-preview' && method === 'GET') {
    if (role !== 'admin') return err(403, 'org-admin required');
    const q = query;
    const tier = q.get('tier') as PlanTierV1 | null;
    const interval = q.get('interval') ?? 'month';
    const order: PlanTierV1[] = ['free', 'standard', 'professional', 'enterprise'];
    if (!tier || !(tier in PLAN_CATALOG_V1) || !PLAN_CATALOG_V1[tier].paid) return err(400, 'tier must be a paid plan tier');
    if (!PLAN_CATALOG_V1[mockBilling.planTier].paid) return err(400, 'no live subscription — subscribe via checkout first');
    if (order.indexOf(tier) <= order.indexOf(mockBilling.planTier)) return err(400, `${tier} is not an upgrade from ${mockBilling.planTier}`);
    const amounts: Record<string, { month: number; year: number }> = {
      standard: { month: 1900, year: 19000 }, professional: { month: 4900, year: 49000 }, enterprise: { month: 19900, year: 199000 },
    };
    const target = amounts[tier][interval === 'year' ? 'year' : 'month'];
    const current = amounts[mockBilling.planTier as string]?.month ?? 0;
    // deterministic mock proration: half the current month is "unused" and credited
    return ok({ amountDue: Math.max(0, target - Math.floor(current / 2)), currency: 'usd', prorationDate: Math.floor(Date.now() / 1000) });
  }
  if (path === '/billing/upgrade' && method === 'POST') {
    if (role !== 'admin') return err(403, 'org-admin required to change the plan');
    const tier = (body as { tier?: string })?.tier as PlanTierV1 | undefined;
    const order: PlanTierV1[] = ['free', 'standard', 'professional', 'enterprise'];
    if (!tier || !(tier in PLAN_CATALOG_V1) || !PLAN_CATALOG_V1[tier].paid) return err(400, 'tier must be a paid plan tier');
    if (!PLAN_CATALOG_V1[mockBilling.planTier].paid) return err(400, 'no live subscription — subscribe via checkout first');
    const period = resolveBillingInterval(mockBilling.billingInterval, (body as { interval?: BillingInterval })?.interval);
    const lengthens = period.ok && period.interval === 'year' && mockBilling.billingInterval === 'month';
    if (order.indexOf(tier) < order.indexOf(mockBilling.planTier) || (order.indexOf(tier) === order.indexOf(mockBilling.planTier) && !lengthens)) {
      return err(400, `${tier} is not an upgrade from ${mockBilling.planTier}`);
    }
    if (!period.ok) return err(400, period.reason); // the owner's rule: a yearly plan may not become monthly
    // WEBHOOK-ONLY semantics preserved: the tier applies on the next billing read (simulated webhook);
    // an upgrade supersedes a scheduled downgrade, exactly like the real route
    pendingCheckoutTier = tier;
    pendingCheckoutInterval = period.interval;
    mockBilling.pendingDowngradeTier = null;
    return ok({ accepted: true, tier });
  }
  if (path === '/billing/downgrade' && method === 'POST') {
    // parity with POST /billing/downgrade (§4b): SCHEDULES only — the tier itself never changes here; the
    // pending marker applies at "period end" (which the mock never advances, matching at-period-end honesty).
    if (role !== 'admin') return err(403, 'org-admin required to change the plan');
    const tier = (body as { tier?: string })?.tier as PlanTierV1 | undefined;
    const order: PlanTierV1[] = ['free', 'standard', 'professional', 'enterprise'];
    if (!tier || !(tier in PLAN_CATALOG_V1) || tier === 'enterprise') return err(400, 'tier must be a lower plan tier');
    if (!PLAN_CATALOG_V1[mockBilling.planTier].paid) return err(400, 'no active paid subscription to downgrade');
    if (order.indexOf(tier) >= order.indexOf(mockBilling.planTier)) return err(400, `${tier} is not a downgrade from ${mockBilling.planTier}`);
    const t = PLAN_CATALOG_V1[tier];
    const servers = db.vms.length;
    const users = mockBilling.members.length;
    if ((t.maxServers !== null && servers > t.maxServers) || (t.maxUsers !== null && users > t.maxUsers)) {
      return err(409, `current usage exceeds the ${t.label} plan (boxes ${servers}/${t.maxServers ?? '∞'}, seats ${users}/${t.maxUsers ?? '∞'}) — reduce usage first`);
    }
    if (tier !== 'free') {
      const dPeriod = resolveBillingInterval(mockBilling.billingInterval, (body as { interval?: BillingInterval })?.interval);
      if (!dPeriod.ok) return err(400, dPeriod.reason); // dropping a tier may not also shorten the period
    }
    mockBilling.pendingDowngradeTier = tier;
    return ok({ scheduled: true, tier, effectiveAt: '2026-08-01T00:00:00.000Z' });
  }
  // ── EVENT SOURCES (M5 ingest) — seeded while GATE B1 is open, because the DATA and the RULES are the same
  // whichever concept the owner picks. Faithful to the shipped API rather than to what a screen would prefer
  // (§4.0 real-ahead): a mock that accepts what the real route REFUSES teaches a design that cannot ship. ──
  if (path === '/mt/event-sources' && method === 'GET') return ok(mockEventSources);

  if (path.startsWith('/mt/event-sources/prerequisites/') && method === 'GET') {
    const acct = matchId(path, '/mt/event-sources/prerequisites') ?? '';
    // Advisory READ, ANY member: knowing a prerequisite is unmet explains a failure the customer already sees.
    // The route's two refusals, in its order: a malformed id, then an id that is not this org's account.
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(acct)) return err(400, 'invalid accountId');
    if (!mtAccountName(acct)) return err(400, 'no such account in this organization');
    // Fixtures carry the interesting verdicts; any other account of the org reads as registered (the common case).
    return ok(MOCK_PREREQS[acct] ?? { v: 1, provider: 'Microsoft.EventGrid', accountId: acct, verdict: 'registered', action: null, reason: null, failure: null, observedAt: new Date().toISOString() });
  }

  if (path.startsWith('/mt/event-sources/deliveries') && method === 'GET') {
    // ORG-ADMIN ONLY, unlike the source list: rows carry request headers and body previews — redacted of
    // credentials but still the raw shape of traffic aimed at this tenant.
    if (role !== 'admin') return err(403, 'org-admin required');
    const q = query;
    // A repeated key is refused, not silently resolved to the first value: the real route receives an ARRAY and
    // refuses, and `URLSearchParams.get()` would take the first — one surface narrowing where the other refuses.
    for (const k of ['endpointId', 'before', 'beforeId', 'limit']) {
      if (q.getAll(k).length > 1) return err(400, `${k} was given more than once`);
    }
    const endpointId = q.get('endpointId') ?? undefined;
    const before = q.get('before') ?? undefined;
    const beforeId = q.get('beforeId') ?? undefined;
    const limitRaw = q.get('limit') ?? undefined;

    // The SAME refusals the route makes. A mock that quietly accepts these would design a screen that breaks the
    // first time it meets the real API.
    if (endpointId !== undefined && !/^[A-Za-z0-9_:-]{1,128}$/.test(endpointId.trim() === '' ? '' : endpointId)) return err(400, 'invalid endpointId');
    if ((before === undefined) !== (beforeId === undefined)) {
      return err(400, 'paging needs both `before` and `beforeId`, or neither');
    }
    if (before !== undefined && Number.isNaN(new Date(before).getTime())) return err(400, 'invalid before');
    if (beforeId !== undefined && !/^evt-[0-9a-f]{24}$/.test(beforeId)) return err(400, 'invalid beforeId');
    const n = limitRaw === undefined ? 50 : Number(limitRaw);
    if (!Number.isInteger(n) || n < 1) return err(400, 'invalid limit');

    let rows = MOCK_DELIVERIES.filter((d) => !endpointId || d.endpointId === endpointId);
    if (before !== undefined) {
      const t = new Date(before).getTime();
      // The KEYSET cursor, tie-break included: time, or the same time with a smaller id. Two rows in the fixture
      // deliberately share a millisecond, so a screen paging past them exercises the case that motivated it.
      rows = rows.filter((d) => {
        const dt = new Date(d.receivedAt).getTime();
        return dt < t || (dt === t && d._id < (beforeId as string));
      });
    }
    rows = [...rows].sort((a, b) => {
      const dt = new Date(b.receivedAt).getTime() - new Date(a.receivedAt).getTime();
      return dt !== 0 ? dt : (a._id < b._id ? 1 : -1);
    });
    const capped = Math.min(200, n);
    return ok({
      rows: rows.slice(0, capped),
      hasMore: rows.length > capped,
      // What the view COVERS, said rather than implied: unmatched traffic belongs to the platform, not a tenant.
      scope: 'tenant-attributed',
      sourceFiltered: endpointId !== undefined,
    });
  }

  if (path === '/mt/event-sources' && method === 'POST') {
    if (role !== 'admin') return err(403, 'org-admin required');
    const spec = (body ?? {}) as { accountId?: string; provider?: string; authMode?: IngestAuthMode; expectedSubscriptionName?: unknown; expectedSubscriptionNames?: unknown };
    // The route's own refusals (event-sources.controller.ts / service): a mode outside the enum, then a foreign account.
    if (!spec.authMode || !['eventgrid-entra', 'eventgrid-secret', 'hmac-relay'].includes(spec.authMode)) return err(400, 'invalid authMode'); // required, as the DTO's @IsIn makes it
    if (!spec.accountId || !mtAccountName(spec.accountId)) return err(400, 'no such account in this organization');
    const validName = (name: unknown): name is string => typeof name === 'string' && /^[A-Za-z0-9._-]{1,128}$/.test(name);
    if (spec.expectedSubscriptionName !== undefined && !validName(spec.expectedSubscriptionName)) return err(400, 'invalid subscription name');
    if (spec.expectedSubscriptionNames !== undefined && (
      !Array.isArray(spec.expectedSubscriptionNames) || spec.expectedSubscriptionNames.length > 4 ||
      !spec.expectedSubscriptionNames.every(validName)
    )) return err(400, 'invalid additional subscription names');
    const endpointId = `es_${Math.random().toString(16).slice(2, 14)}`;
    const created = mockCreated({
      ...mockEventSources[0],
      endpointId,
      // Derived from ITS OWN id, as the real view is. Spreading the first seeded source carried that source's path,
      // so the screen told a customer to point Azure at somebody else's endpoint (eyes-on capture, 2026-09-19).
      webhookPath: `/ingest/azure/${endpointId}`,
      accountId: spec.accountId,
      authMode: spec.authMode ?? 'eventgrid-secret',
      createdAt: new Date().toISOString(),
      lastDeliveryAt: null,
      lastValidatedAt: null,
      expectedSubscriptionName: (spec.expectedSubscriptionName as string | undefined) ?? null,
      expectedSubscriptionNames: (spec.expectedSubscriptionNames as string[] | undefined) ?? null,
    });
    mockEventSources.push(created.source);
    return ok(created);
  }

  {
    const rotateId = matchId(path, '/mt/event-sources', '/rotate-key');
    if (rotateId && method === 'POST') {
      if (role !== 'admin') return err(403, 'org-admin required');
      const src = mockEventSources.find((x) => x.endpointId === rotateId);
      // The secret is shown ONCE, at rotation, and is never re-fetchable — the whole reason this route exists.
      return src ? ok(mockCreated(src)) : err(404, 'no such event source');
    }
    const disableId = matchId(path, '/mt/event-sources', '/disable');
    if (disableId && method === 'POST') {
      if (role !== 'admin') return err(403, 'org-admin required');
      const i = mockEventSources.findIndex((x) => x.endpointId === disableId);
      if (i < 0) return err(404, 'no such event source');
      // Disabled, never removed: a source you cannot see is a source you cannot re-enable.
      mockEventSources[i] = { ...mockEventSources[i], status: 'disabled' };
      return ok(mockEventSources[i]);
    }
  }

  if (path === '/orgs/context' && method === 'GET') return ok({ orgId: 'o-mock', role: role === 'admin' ? 'org-admin' : role });
  if (path === '/orgs/security/ip-allowlist' && method === 'GET') return ok({ cidrs: mockOrgSecurity.cidrs });
  if (path === '/orgs/security/ip-allowlist' && method === 'PUT') {
    if (role !== 'admin') return err(403, 'org-admin required');
    const next = ((body as { cidrs?: string[] })?.cidrs ?? []).map((c) => c.trim()).filter(Boolean);
    const bad = next.find((c) => !/^(\d{1,3}\.){3}\d{1,3}\/\d{1,2}$|^[0-9a-fA-F:]+\/\d{1,3}$/.test(c));
    if (bad) return err(400, `invalid CIDR: ${bad}`);
    // simulate the self-lockout pre-gate: the new set (if non-empty) must include the mock "current IP"
    if (next.length > 0 && !next.includes(MOCK_CURRENT_IP_CIDR)) {
      return err(400, 'this allowlist would lock you out — it must include your current IP');
    }
    mockOrgSecurity.cidrs = next;
    return ok({ cidrs: next });
  }
  if (path === '/orgs/members' && method === 'GET') return ok(mockBilling.members);
  if (path === '/orgs/members' && method === 'POST') {
    if (role !== 'admin') return err(403, 'org-admin required to add a member');
    const ent = planLimits(mockBilling.planTier);
    if (mockBilling.members.length >= ent.maxUsers) {
      return { status: 402, body: { code: 'PLAN_LIMIT', resource: 'users', message: `users limit reached (${ent.maxUsers}); upgrade to add more`, limit: ent.maxUsers, current: mockBilling.members.length, upgradeTo: smallestTierForUsers(mockBilling.members.length + 1) } };
    }
    const { username, role: memberRole } = (body as { username?: string; role?: string }) ?? {};
    if (!username) return err(400, 'username required');
    const member = { userId: 'u-' + username, role: memberRole ?? 'operator' };
    mockBilling.members.push(member);
    return ok(member);
  }

  // ---- derived alerts (mirrors the API's pure rules: budget breach + distinct capacity/quota/eviction + worker stalled) ----

  // ---- global activity log ----

  // ---- spot metrics (S7): aggregate the audit rows into distinct event counts ----

  // ---- settings (mock: persists nothing but produces the real side-effect: an audit row) ----

  // ---- mt-* (multi-tenant, org-scoped) — ADDITIVE; the UI migrates page-by-page (rank-3). Reuses the SAME
  // mock db; mt VM reads return the SafeVm projection (a subset of the full mock Vm). RBAC + scenarios reused. ----
  {
    // Mirror of the real azure-error startBlockReason (the operator-facing ACTION per distinct block class — DOMAIN §4:
    // capacity ≠ quota ≠ price ≠ sku each need a DIFFERENT next step, never "wait for capacity" for all).
    const SPOT_BLOCK_REASON: Record<string, string> = {
      ...START_OPERATOR_ACTIONS,
      capacity: 'Azure could not allocate spot capacity — wait/retry, or try another SKU or zone',
      quota: 'Subscription quota exceeded — raise the vCPU/cores quota in the Azure portal',
      spot_price_too_low: 'The spot price is above your max-price bid — raise the max-price (retrying will not help)',
      sku_region_unavailable: 'This VM size is not offered in the selected region/zone — choose another size or region',
    };
    const startBlockReasonMock = (code: string | null | undefined): string | null =>
      code && code in SPOT_BLOCK_REASON ? SPOT_BLOCK_REASON[code] : null;
    // Mirror the real SafeVm toSafe: derive the DISTINCT block class. An explicit `lastStartError` (price/sku) wins;
    // else the legacy capacity/quota booleans map to their class. capacityBlocked/quotaBlocked are then DERIVED from
    // the class so the UI never collapses price/sku/quota into a generic "capacity" (DOMAIN §4).
    type MtVmRow = (typeof db.vms)[number] & { lastStartError?: string | null; startAcceptedAt?: string | null; lastActionAt?: string | null };
    const recordedStartError = (v: MtVmRow): string | null => v.lastStartError ?? (v.capacityBlocked ? 'capacity' : v.quotaBlocked ? 'quota' : null);
    // Mirror of the real toSafe `pending` rule (mt-vms.service.ts): Azure accepted a start (a real instant), the box is
    // not running, and a start is still wanted (desired is not 'stopped'). While pending, the recorded failure is a
    // PREVIOUS failure — it is no current block (no reason, no capacity/quota flag, no backoff countdown).
    const startPending = (v: MtVmRow): boolean =>
      typeof v.startAcceptedAt === 'string' && !Number.isNaN(Date.parse(v.startAcceptedAt)) && v.powerState !== 'running' && v.desiredState !== 'stopped';
    const deriveStartError = (v: MtVmRow): string | null => (startPending(v) ? null : recordedStartError(v));
    // Demo per-box hourly RATES (the real backend serves these via Retail Prices). Cost-honest (DOMAIN §3):
    //  - computeRatePerHr = the spot compute $/hr while RUNNING (null = Retail-Prices rate unknown → UI shows "—", NOT $0);
    //  - idleRatePerHr = the disk + public IP $/hr that keeps billing while DOWN — NEVER "$0"/free.
    // Demo rates (disk + IP prorated to /hr from a monthly figure — the retired legacy costSummary's numbers), so the
    // Boxes screen and the cost page agree. vm with an unknown rate (a SKU the mock can't price) is disclosed as "—", never zero.
    const SPOT_COMPUTE_RATE: Record<string, number | null> = {
      Standard_F8s_v2: 0.34,
      Standard_F16s_v2: 0.68,
    };
    const IDLE_RATE_PER_HR = Math.round(((3.4 + 0.62) / (30 * 24)) * 1000) / 1000; // disk + IP monthly → ~$0.006/hr
    const computeRateFor = (v: { size: string }): number | null =>
      v.size in SPOT_COMPUTE_RATE ? SPOT_COMPUTE_RATE[v.size] : null; // unknown SKU → null → "—" (never $0)
    const toMt = (v: MtVmRow) => {
      const proof = db.audit.find(a => a.vmId === v.id && a.stopCause?.status === 'durable')?.stopCause;
      const marker = proof?.status === 'durable' ? { provenance: 'durable' as const, classification: proof.classification, coverage: proof.coverage }
        : v.evictedAt ? { provenance: 'legacy' as const } : undefined;
      const lastStartError = deriveStartError(v);
      return {
        ...(startPending(v) ? { startAcceptedAt: new Date(v.startAcceptedAt as string).toISOString(), priorStartError: recordedStartError(v) } : {}),
        ...createMetaFor(v.id), // REQ-BOX-TEMPLATE: the create identity (createRequestId / fromTemplate) of a journaled or template-started box
        id: v.id, azureId: v.azureId, accountId: expressBoxAccount(v.id)?.id ?? v.accountId, name: v.name, region: v.region, size: v.size,
        priority: v.priority, powerState: v.powerState, desiredState: v.desiredState, project: v.project,
        // keep spot failure states distinct (DOMAIN §4) so the UI never collapses them to a generic "Asleep"
        capacityBlocked: lastStartError === 'capacity', quotaBlocked: lastStartError === 'quota',
        evictedAt: proof?.status === 'durable' && (proof.classification !== 'evicted' || proof.retired || proof.recoveredAt) ? null : v.evictedAt, stopCauseMarker: marker,
        // SafeVm spot-health fields (real toSafe): the bid ceiling + the DISTINCT block class + its operator action.
        maxPrice: v.maxPrice ?? null,
        spotStartFailures: v.spotStartFailures ?? 0,
        lastStartError,
        startBlockReason: startBlockReasonMock(lastStartError),
        // M9 workload type (operator-set, authoritative) — the SAME per-VM value the detail screen uses, surfaced on the list.
        workload: idleFor(v.id).workload,
        // cost-honest per-box rates (DOMAIN §3): compute $/hr while running (null→"—"); disk+IP $/hr while down (never $0).
        computeRatePerHr: computeRateFor(v),
        idleRatePerHr: IDLE_RATE_PER_HR,
        rateCurrency: 'USD' as const,
        // W3 per-box SSH-key verdicts — one representative STATE per seeded VM (§4.0: every state demoable).
        sshKeys: mockSshKeysFor(v.id),
        // LIFE-1 W6 (real toSafe): `deleting` only while a delete fences the box (omitted otherwise), and its zones
        // ([] = regional) — what the kept-disk attach filter compares a disk's placement with.
        ...(boxDeleting(v.id) ? { deleting: true as const } : {}),
        zones: zonesOf(v.id),
        // Tag drift (real toSafe): a box that left the org's claimed set carries WHEN and WHY; the reason is omitted
        // when unknown to the mirror, exactly as the real projection omits a null reason.
        quarantinedAt: v.quarantined ? v.lastSeenAt : null,
        ...(v.quarantined ? { quarantineReason: 'tag-drift' } : {}),
        // UI-P1-003 wave 6 (real toSafe): the purpose chosen at create, omitted when the box has none
        ...(v.environment ? { environment: v.environment } : {}),
        // Backoff (real toSafe always carries backoffActive / nextRetryAt / retryCount): a capacity-blocked box is shown
        // waiting for its next start attempt so the box screen's countdown notice is demoable (scenario `capacity`).
        // One consistent point on the real policy (codex 2026-10-21 R5-2): the box's own failure count (4 in the
        // capacity scenario, set by `scenarioVm`) gives the window by the real formula (4 → 8 minutes), the SAME count
        // in both fields and in the dry-run, anchored when the mock loaded so the countdown runs down rather than
        // resetting on every read, and ends like the real window does.
        ...mockStartBackoff(lastStartError, v.spotStartFailures ?? 0, v.lastActionAt ? Date.parse(v.lastActionAt) : ((sc === 'capacity' && lastStartError === 'capacity') || (sc === 'quota' && lastStartError === 'quota') || (sc === 'start-accepted' && lastStartError === 'transient')) ? BACKOFF_ANCHOR_MS : null, Date.now()),
      };
    };
    // DEV provision-config: pure-mock demos have NO live gate (no server/creds), so live is never available here →
    // the create wizard's "live" toggle stays disabled in mock mode (honest — a real create needs the real backend).
    /**
     * GET /mt/vms/placement — PARITY with MtVmOpsService.placementAdvice (D13 group C, 2026-09-19).
     *
     * The mock varies the answer BY REGION on purpose. A fixture that always returned "capacity likely" would
     * make the hint look decorative, and the two states that matter most are the awkward ones: a region where
     * capacity is unlikely (so the "better odds elsewhere" line has something to say) and a region Azure will
     * not score at all — which must render as "—", never as a low number.
     */
    if (path === '/mt/vms/placement' && method === 'GET') {
      const size = query.get('size') ?? '';
      const regions = (query.get('regions') ?? '').split(',').map((r) => r.trim()).filter(Boolean);
      const note = "Capacity only — Azure's own word for the chance of getting spot capacity when it was asked (the time is shown). It is not eviction risk: a region with capacity now can still reclaim boxes often — see Eviction & spot. It says nothing about your max-price bid; quota and a size the region does not offer are shown separately when Azure reports them, and a region without quota is never recommended. At most eight regions are compared — Azure's limit for one question.";
      const asOf = new Date().toISOString();
      if (regions.length === 0) return ok({ asOf, size, reason: 'ok', scores: [], best: null, note });
      // GRANT-1: an express account still on the older permission set has no placement-score action — Azure refuses (403).
      const placementAccount = expressRows().find((a) => a.id === query.get('accountId'));
      if (placementAccount && (placementAccount.expressManifestVersion ?? 1) < 2) return ok({ asOf, size, reason: 'forbidden', scores: [], best: null, note });
      // Azure answers in WORDS (2026-09-22). westeurope High, eastus MEDIUM but with no quota (capacity is likely, the
      // start would still fail — so it must never be recommended, DA3), uksouth unscored, and northeurope does not
      // offer the size — every state the hint must tell apart; anywhere else is Medium.
      const ROW: Record<string, { level: 'high' | 'medium' | 'low' | null; restricted: boolean; quotaAvailable: boolean | null }> = {
        westeurope: { level: 'high', restricted: false, quotaAvailable: true },
        eastus: { level: 'medium', restricted: false, quotaAvailable: false },
        uksouth: { level: null, restricted: false, quotaAvailable: null },
        northeurope: { level: null, restricted: true, quotaAvailable: null },
      };
      // The server's ranking (placement-rank.ts): no quota sorts below every region that might work and is never "available" (DA3).
      const rank = (r: { level: string | null; restricted: boolean; quotaAvailable: boolean | null }) => (r.restricted ? -2 : r.quotaAvailable === false ? -1 : r.level === 'high' ? 3 : r.level === 'medium' ? 2 : r.level === 'low' ? 1 : 0);
      const scores = regions
        .map((r) => ({ region: r, ...(ROW[r] ?? { level: 'medium' as const, restricted: false, quotaAvailable: true }) }))
        .sort((a, b) => rank(b) - rank(a))
        .map((r) => ({ ...r, available: !r.restricted && r.quotaAvailable !== false && (r.level === 'high' || r.level === 'medium') }));
      return ok({ asOf, size, reason: 'ok', scores, best: scores.find((x) => x.available)?.region ?? null, note });
    }

    // LIFE-1 W6: `mt/box-operations` and `mt/disks` (kept disks) — box-lifecycle.ts answers its own routes.
    {
      const lifecycle = handleBoxLifecycle(method, path, query, body, lifecycleDeps);
      if (lifecycle) return withTemplateKeptDisks(lifecycle); // the template scenarios list the template's kept disk beside the seeds
    }
    // REQ-BOX-TEMPLATE: `mt/box-templates` (five routes) and the create-attempt status read — box-templates.ts answers its own routes.
    {
      const tpl = handleBoxTemplates(method, path, body, templateDeps);
      if (tpl) return tpl;
    }
    if (path === '/mt/vms/provision-config' && method === 'GET') {
      // the mock never spends: its box actions stay available unless the demo turns the money switch off (LIFE-1 Part G)
      if (sc === 'error') return err(500, 'Internal server error'); // the switch cannot be read: actions stay offered, the server decides
      return ok({ liveCreateEnabled: templatesLiveGateOn(sc), spendEnabled: sc !== 'spend-off' }); // the template scenarios simulate the live switches ON (still no cloud, no money)
    }
    if (path === '/mt/vms' && method === 'GET') {
      if (sc === 'empty') return ok([]);
      if (sc === 'error') return err(500, 'reconcile_unavailable');
      // the capacity/quota scenarios through the one shared projection, so the list and the box page agree
      return ok([...db.vms.map(scenarioVm).map(toMt), ...attemptRows(sc)]); // `templates-two` adds two unresolved create attempts
    }
    // M12 create box (POST /mt/vms) — PARITY with the real route (design/CREATE-BOX-LIVE-DESIGN.md §3.3):
    // org-admin only ('vm.lifecycle' is the admin-only permission family), the SAME shared §4.8 grammars, and the
    // MOCK azureId prefix the real server returns while IDLEZERO_ALLOW_LIVE_CREATE is off — so the wizard's mock badge
    // renders identically in mock mode and against the real (gated) backend.
    if (path === '/mt/vms' && method === 'POST') {
      if (!can('vm.lifecycle', role)) return err(403, 'forbidden');
      const b = (body ?? {}) as Partial<CreateBoxRequestV1>;
      // REQ-BOX-TEMPLATE (design §3.2): a replay of a journaled create answers from the attempt BEFORE the name gate, and
      // every rejection up to the reservation carries `attempt: 'none'` — the only marker that ends the client's journal.
      const replay = createReplay(b, (vmId) => { const row = db.vms.find((v) => v.id === vmId); return row ? toMt(scenarioVm(row)) : undefined; });
      if (replay) return replay;
      const noAttempt = (r: MockResult): MockResult => withNoAttemptMarker(r, b);
      let templateKeptDisk = false;
      // Provision-mode double-gate parity: mock demos have no live gate, so a 'live' request is refused here exactly
      // as the real server refuses it when IDLEZERO_ALLOW_LIVE_CREATE is off (defense-in-depth; the UI disables 'live').
      // (the template scenarios simulate the switches ON — box-templates.ts — and then create the same mock row)
      if (b.provisionMode === 'live' && !templatesLiveGateOn(sc)) return noAttempt(err(400, 'live create requested but the server live gate is off (IDLEZERO_ALLOW_LIVE_CREATE) — pick mock, or ask the owner to enable the gate'));
      // and reject a malformed mode, matching the real server's @IsIn(PROVISION_MODES) 400 (mock↔real fidelity).
      if (b.provisionMode != null && b.provisionMode !== 'mock' && b.provisionMode !== 'live') return noAttempt(err(400, 'provisionMode must be mock or live'));
      // UI-P1-003 wave 6 — PARITY with the real DTO's @IsIn: the purpose and the recorded workload are optional, and a value
      // outside the shared contract lists is the same 400 (the same message) before anything is reserved.
      if (b.environment != null && !(BOX_ENVIRONMENTS as readonly unknown[]).includes(b.environment)) return noAttempt(err(400, `environment must be one of ${BOX_ENVIRONMENTS.join(', ')}`));
      if (b.workloadType != null && !(WORKLOAD_TYPES as readonly unknown[]).includes(b.workloadType)) return noAttempt(err(400, `workloadType must be one of ${WORKLOAD_TYPES.join(', ')}`));
      // UI-F-005 — PARITY with the real DTO's @IsIn (strict: the string '30' is not the number 30)
      if (b.idle != null && !(CREATE_BOX_IDLE_CHOICES as readonly unknown[]).includes(b.idle)) return noAttempt(err(400, `idle must be one of ${CREATE_BOX_IDLE_CHOICES.join(', ')}`));
      // UI-F-008 — PARITY with the real DTO: `address` is an object carrying a string domainId (the mock's seeded ids are short)
      if (b.address != null && (typeof b.address !== 'object' || typeof b.address.domainId !== 'string' || !/^[A-Za-z0-9]{1,64}$/.test(b.address.domainId))) {
        return noAttempt(err(400, 'address.domainId must be a domain id'));
      }
      if (!b.name || !/^[a-z0-9-]{1,64}$/.test(b.name)) return noAttempt(err(400, 'name must be lowercase alphanumeric/hyphen'));
      if (db.vms.some((v) => v.name === b.name)) return noAttempt(err(409, `a box named "${b.name}" already exists in this organization — pick another name`));
      // Validate the account against the SAME universe GET /mt/accounts serves (the wizard's picker):
      // the wired demo rows + session-onboarded (WIF) + session-registered SPs + the legacy db store.
      // (Pre-existing parity bug found 2026-07-19: validating only db.accounts ('acc1'..) rejected every
      // id the picker actually offers ('ac1'..) — the mock create flow could never succeed.)
      const mtAcctName = mtAccountName(b.accountId);
      if (!b.accountId || !mtAcctName) return noAttempt(err(400, 'no such account in this organization'));
      if (b.sshPublicKey) { const e = sshPublicKeyError(b.sshPublicKey); if (e) return noAttempt(err(400, e)); }
      if (b.publicIp !== false && b.sshSourceCidr) { const e = sshSourceCidrError(b.sshSourceCidr); if (e) return noAttempt(err(400, e)); }
      // LIFE-1 Part D5: a kept disk instead of a new one — refused BEFORE any cap slot, exactly as the real create
      // does. The mock is never a live create, so a kept disk is always refused here (the real non-live answer).
      if (b.existingDataDiskId !== undefined && b.existingDataDiskId !== null) {
        if (typeof b.existingDataDiskId !== 'string') return noAttempt(err(400, 'existingDataDiskId must be a string'));
        if (b.existingDataDiskId.length > 512) return noAttempt(err(400, 'existingDataDiskId must be shorter than or equal to 512 characters'));
        if ((b.dataDiskGb ?? 0) > 0) return noAttempt(err(400, 'choose a new data disk OR a kept disk, not both'));
        // REQ-BOX-TEMPLATE: a re-attach started from a template (single-use reference, same instance) is the one kept-disk
        // create the mock accepts; any other keeps the real non-live answer.
        const keptGate = templateKeptDiskGate(b);
        if (!keptGate) return noAttempt(err(400, 'a kept disk can only be attached to a real box (live create)'));
        if ('refusal' in keptGate) return noAttempt(keptGate.refusal);
        templateKeptDisk = true;
      }
      // Plan entitlement gate — mirrors the real EntitlementService.reserveServerSlot 402 (same body shape,
      // so the UI's upgrade prompt is exercised against the mock exactly as against the real API).
      {
        const ent = planLimits(mockBilling.planTier);
        if (db.vms.length + 1 > ent.maxServers) {
          const limit = ent.maxServers; // finite whenever this branch fires (Infinity never exceeds)
          return noAttempt({ status: 402, body: { code: 'PLAN_LIMIT', resource: 'servers', message: `servers limit reached (${limit}); upgrade to add more`, limit, current: db.vms.length, upgradeTo: smallestTierForServersV1(db.vms.length + 1) } });
        }
      }
      // From here the slot is reserved: a rejection is `failed-safely` for a journaled create (nothing reached Azure) and carries no marker
      if (sc === 'capacity') return failedAfterReservation(err(400, 'create VM failed: SkuNotAvailable (spot capacity)'), b); // distinct block classes stay demoable
      if (sc === 'error') return failedAfterReservation(err(503, 'azure_unavailable'), b);
      if (sc === 'create-failed-safely') return failedAfterReservation(err(500, 'the create was stopped before anything was created in Azure'), b);
      const id = 'v' + Math.random().toString(16).slice(2, 10);
      // Under 'create-in-flight' the create has NOT finished: the row is the real server's pending reservation — its
      // Azure id is still `pending:<id>` and it sits in `creating` — rather than a provisioned box already starting.
      const inFlight = sc === 'create-in-flight';
      const vm: Vm & { environment?: BoxEnvironmentV1 } = {
        // UI-P1-003 wave 6: the purpose rides on the row (the real create stores it on the reservation row). The workload type
        // is applied as the box's M9 workload once the box exists — below, after the row is in
        ...(b.environment ? { environment: b.environment } : {}),
        // a `live` create under the template scenarios (simulated switches) reads as a real box: no mock azureId prefix
        id, azureId: inFlight ? `pending:${id}` : b.provisionMode === 'live' ? `/x/${id}` : `/subscriptions/mock/resourceGroups/spot-rg/providers/Microsoft.Compute/virtualMachines/${id}`,
        name: b.name, project: b.project ?? null, accountId: b.accountId, accountName: mtAcctName,
        region: b.region ?? 'eastus', size: b.size ?? 'Standard_D2as_v5', priority: 'spot',
        maxPrice: b.maxPrice ?? -1, evictionPolicy: 'Deallocate', powerState: inFlight ? 'creating' : 'starting', desiredState: 'running',
        manualOverride: 'run', manualOverrideUntil: null,
        // reflect an active-hours window set at create (TZ-3) so the box is not shown as always-on when scheduled;
        // full tz + GET /schedule mock parity is TZ-8.
        schedule: b.schedule?.enabled
          ? { enabled: true, openUk: b.schedule.openUk ?? null, closeUk: b.schedule.closeUk ?? null, days: b.schedule.days ?? [] }
          : null,
        spotStartFailures: 0,
        capacityBlocked: false, quotaBlocked: false, evictedAt: null, quarantined: false,
        lastSeenAt: new Date().toISOString(),
      };
      db.vms.push(vm);
      // PARITY with the real create: a NEW box starts on the server's default M9 workload (serving — DEFAULT_WORKLOAD in
      // mt-idle.service.ts; the seeded boxes keep their own), and a named workload type then becomes its workload (the same
      // rule as PUT /mt/idle/vms/:id/workload) once the create has finished — an in-flight create has not finished yet.
      idleFor(id).workload = 'serving';
      if (b.workloadType && !inFlight) setMockWorkload(id, b.workloadType as WorkloadType);
      // UI-F-005: a named idle choice becomes the box's per-VM idle policy once the create has finished (after the workload, as the
      // real create applies it) — the same rule as PUT /mt/idle/vms/:id/policy, with that route's org-admin check: a caller
      // without it still gets the box, answered with `idleNotApplied` (the real wave-6 pattern). Omitted = the org default.
      let idleNotApplied: CreateBoxIdleNotAppliedV1 | undefined;
      if (b.idle != null && !inFlight) {
        if (role === 'admin') applyMockVmIdlePolicy(idleFor(id), b.idle === 'never' ? { enabled: false } : { enabled: true, idleThresholdMin: b.idle });
        else idleNotApplied = { requested: b.idle, reason: 'the idle choice could not be saved' };
      }
      // The window set at create is the box's schedule, in the timezone it was set in — else the org's default, as the
      // real create resolves it (T10: the card used to show the 08:00–20:00 default instead).
      if (vm.schedule) {
        const created = { enabled: true, openUk: vm.schedule.openUk, closeUk: vm.schedule.closeUk, days: [...vm.schedule.days], tz: b.schedule?.tz || mtSettingsStore.scheduleTzDefault };
        vmSchedule.set(id, created);
        // PARITY with the real create (OVERRIDE=NONE, owner decision 2026-10-27): the birth run override is bounded to the
        // schedule's next close in its zone; without a schedule it stays sticky (null here = the real ''). No close found
        // (no active days) keeps it sticky, as the real provisioner does.
        vm.manualOverrideUntil = nextCloseIso(created);
      }
      // UI-F-008: the wake address once the box exists (after the workload and idle steps, as the real create orders them)
      const addressAnswer = b.address && !inFlight ? mockEnsureAddress(b.address.domainId, b.name, vm.azureId, b.accountId) : {};
      audit('create', 'user:admin', `mt create box ${vm.name} (${vm.size}/${vm.region})`, { vmId: id });
      // REQ-BOX-TEMPLATE: the box carries its create identity; a journaled create is recorded (and, under
      // `create-journal-lost-answer`, the answer is lost: the box exists, the browser never hears)
      const lostAnswer = recordCreated(b, vm, { keptDisk: templateKeptDisk });
      if (lostAnswer) return lostAnswer;
      return ok({ ...toMt(vm), ...(idleNotApplied ? { idleNotApplied } : {}), ...addressAnswer });
    }
    {
      const id = matchId(path, '/mt/vms');
      if (id && method === 'GET') {
        const vm = db.vms.find((v) => v.id === id);
        if (!vm) return err(404, 'not_found');
        // OPERATION VIEW (design §13, AC12): only the DETAIL read carries it (the real `get`, not the list), and only while the
        // registry holds an unfinished adopt / release / re-adopt of this box.
        const held = ownershipViewFor(id, sc);
        return ok(held ? { ...toMt(scenarioVm(vm)), ownershipOperation: held } : toMt(scenarioVm(vm)));
      }
      // Delete box (DELETE /mt/vms/:id) — PARITY with mt-vmops.controller `remove` (LIFE-1 W6): org-admin only; a
      // MOCK box ('/subscriptions/mock/…') loses its row → 204; a real box ('/x/…' seeds) gets a journaled operation →
      // 200 BoxOperationV1, whose outcome follows the delete-* scenarios. No cloud call, no money (box-lifecycle.ts).
      if (id && method === 'DELETE') {
        // REQ-BOX-TEMPLATE: a `templateReceipt` binds the delete to the template saved from this box (box-templates.ts)
        const gate = deleteReceiptGate(id, body, !!openOpFor(id));
        if (gate.refusal) return gate.refusal;
        const deleted = deleteBox(id, gate.rest, lifecycleDeps);
        afterBoxDelete(id, gate.receipt, deleted);
        return deleted;
      }
    }
    /**
     * The ORG-SCOPED VM operations (`/mt/vms/:id/*`) — PARITY with mt-vmops.controller.ts (2026-09-19).
     *
     * These existed only on the legacy `/vms/:id/*` paths, which the SaaS app never calls, so the box detail could
     * not offer them even in the demo. Each route here keeps the REAL contract rather than the legacy one: its role
     * (operators may run most operations; run-command, clone, release and quota requests are org-admin only), its
     * status (201 where Nest's POST default applies, 200 where the route sets it, no body where it returns void),
     * its validation, and its spot-only refusals. The simulation behind each one is the legacy handler's.
     */
    {
      const m = /^\/mt\/vms\/([^/]+)\/(disks|disks\/grow|disks\/detach|disks\/attach-existing|snapshots|snapshots\/restore|snapshots\/delete|redeploy|reimage|resize|max-price|run-command|network\/nsg|network\/attach-ip|network\/detach-ip|network\/bastion|locks|clone|release|project|quota-increase)$/.exec(path);
      if (m) {
        const id = m[1];
        const op = m[2];
        // LIFE-1 Part D4, the W6 route, in the server's order: OrgRolesGuard (its own words) → the fence interceptor (a
        // missing box passes it) → the DTO → the box lookup (reviews W6-J2, W6-R4-J1)
        if (op === 'disks/attach-existing' && method === 'POST') {
          if (role !== 'admin') return err(403, 'requires org role: org-admin');
          const fenced = fencedRefusal(id);
          if (fenced) return fenced;
          return attachExistingDisk(id, body);
        }
        // the server's order (review W6-R6-J1): the role guard, then the fence interceptor — which refuses an attempt
        // that is running even when the box row is already gone — and only then the handler's box lookup. (The guard's
        // exact refusal WORDING for these pre-W6 routes is follow-up W6-F2.)
        const ADMIN_ONLY = new Set(['run-command', 'clone', 'release', 'quota-increase', 'disks/attach-existing']);
        const writes = method !== 'GET';
        if (writes && !(role === 'admin' || (role === 'operator' && !ADMIN_ONLY.has(op)))) {
          return err(403, ADMIN_ONLY.has(op) ? 'org-admin required' : 'forbidden');
        }
        // LIFE-1 BoxMutationInterceptor: every mutating box action is refused while a delete fences the box (reads
        // stay open — a delete's result stays readable).
        if (writes) { const fenced = fencedRefusal(id); if (fenced) return fenced; }
        if (op === 'release' && method === 'POST') {
          const operationId = (body as { operationId?: unknown } | undefined)?.operationId;
          if (operationId !== undefined) {
            if (typeof operationId !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(operationId)) return err(400, 'invalid operationId');
            const receipt = ownershipReceiptFor(id, operationId, 'release', sc);
            if (receipt) return ok({ operationId: receipt.operationId, outcome: receipt.outcome });
            const active = ownershipViewFor(id, sc);
            if (active?.operationId !== operationId || active.request !== 'release') return err(404, 'ownership operation not found');
          }
        }
        const vm = db.vms.find((v) => v.id === id);
        if (!vm) return err(404, 'not_found');
        const noBody = (status = 200): MockResult => ({ status, body: null });
        const b = (body ?? {}) as Record<string, unknown>;
        const isSpot = vm.priority === 'spot';
        // LIFE-1 Part G (mt-vmops.service.ts assertSpendAllowed): with the money switch off, an action that creates or
        // enlarges a billed resource is refused AFTER its own checks and before any write (review W6-J1)
        const spendOff = (action: string): MockResult | null => (sc === 'spend-off'
          ? err(409, `${action} creates or enlarges a billed Azure resource and needs the owner's money switch (ALLOW_LIVE_VM_CREATE=true) for this run — it is off`)
          : null);
        const netOf = () => { if (!vmNet.has(id)) vmNet.set(id, defaultNet(db.vms.indexOf(vm))); return vmNet.get(id)!; };

        if (op === 'disks' && method === 'GET') return ok(publicDisks(id)); // each data disk says createdByApp + zones (W6)
        if (op === 'snapshots' && method === 'GET') return ok(snapsFor(id));
        if (op === 'locks' && method === 'GET') return ok({ level: 'none', names: [] });
        if (op === 'disks' && method === 'POST') {
          const sizeGiB = b.sizeGiB; const sku = b.sku;
          if (typeof sizeGiB !== 'number' || !Number.isInteger(sizeGiB) || sizeGiB < 1 || sizeGiB > 32767) return err(400, 'sizeGiB must be a whole number of GiB between 1 and 32767');
          if (typeof sku !== 'string' || !DISK_RATE[sku]) return err(400, 'sku must be one of Standard_LRS, StandardSSD_LRS, Premium_LRS');
          { const off = spendOff('Adding a data disk'); if (off) return off; }
          disksFor(id).push(newDataDisk(id, sizeGiB, sku)); // created by the app, in the box's zone
          audit('disk-attach', 'user:admin', `attached a ${sizeGiB} GiB ${sku} data disk (~$${diskCost(sizeGiB, sku)}/mo)`, { vmId: id });
          return noBody(201);
        }
        if (op === 'disks/grow' && method === 'POST') {
          const disk = disksFor(id).find((d) => d.id === b.diskId);
          if (!disk) return err(404, 'disk not found on this server');
          const n = b.newSizeGiB;
          if (typeof n !== 'number' || !Number.isInteger(n) || n <= disk.sizeGiB || n > 32767) return err(400, `a disk can only grow — pick more than ${disk.sizeGiB} GiB`);
          { const off = spendOff('Growing a disk'); if (off) return off; }
          const from = disk.sizeGiB; disk.sizeGiB = n; disk.monthlyCost = diskCost(n, disk.sku);
          audit('disk-grow', 'user:admin', `${disk.name} ${from} → ${n} GiB`, { vmId: id });
          return noBody();
        }
        if (op === 'disks/detach' && method === 'POST') {
          const list = disksFor(id);
          const disk = list.find((d) => d.id === b.diskId);
          if (!disk) return err(404, 'disk not found on this server');
          if (typeof b.deleteDisk !== 'boolean') return err(400, 'deleteDisk must be true or false');
          if (disk.role === 'os') return err(400, 'the OS disk cannot be detached');
          vmDisks.set(id, list.filter((d) => d.id !== disk.id));
          // the real API answers {deleted, reason?} (LIFE-1 Part P): a disk the app did not create is detached and kept
          const deleted = b.deleteDisk === true && disk.createdByApp !== false;
          // an app-created disk left unattached IS a kept disk (the real kept list's own rule) — no recorded origin
          if (!deleted) keepDetachedDisk(vm, disk);
          audit('disk-detach', 'user:admin', `detached ${disk.name}${deleted ? ' and deleted it' : ' (kept — it still bills)'}`, { vmId: id });
          return ok(b.deleteDisk === true && !deleted
            ? { deleted: false, reason: NOT_CREATED_BY_APP }
            : { deleted });
        }
        if (op === 'snapshots' && method === 'POST') {
          if (b.source !== 'os' && b.source !== 'data') return err(400, 'source must be os or data');
          if (b.label !== undefined && (typeof b.label !== 'string' || !/^[a-zA-Z0-9._-]{1,24}$/.test(b.label))) return err(400, 'label: up to 24 letters, digits, dot, dash or underscore'); // the DTO's NAME + MaxLength(24)
          { const off = spendOff('Taking a snapshot'); if (off) return off; }
          const giB = b.source === 'data' ? 256 : 128;
          const list = snapsFor(id);
          list.unshift({ id: `snap-${id}-${list.length + 1}`, name: (b.label as string | undefined) ?? `${vm.name}-${b.source}-${list.length + 1}`, createdAt: new Date().toISOString(), sizeGiB: giB, source: b.source, billingModel: 'incremental', monthlyCost: Math.round(giB * 0.05 * 100) / 100, currency: 'USD', state: 'ready', consistency: 'crash' });
          audit('snapshot', 'user:admin', `${b.source} disk snapshot`, { vmId: id });
          return noBody(201);
        }
        if (op === 'snapshots/restore' && method === 'POST') {
          const snap = snapsFor(id).find((x) => x.id === b.snapshotId);
          if (!snap) return err(404, 'snapshot not found on this server');
          { const off = spendOff('Restoring a snapshot'); if (off) return off; }
          audit('restore', 'user:admin', `new disk from ${snap.name}`, { vmId: id });
          return ok({ newDiskId: `disk-${id}-restored-${Date.now().toString(36)}` });
        }
        if (op === 'snapshots/delete' && method === 'POST') {
          const list = snapsFor(id);
          const i = list.findIndex((x) => x.id === b.snapshotId);
          if (i < 0) return err(404, 'snapshot not found on this server');
          const [gone] = list.splice(i, 1);
          audit('snapshot-delete', 'user:admin', `deleted ${gone.name}`, { vmId: id });
          return noBody();
        }
        if ((op === 'redeploy' || op === 'reimage') && method === 'POST') {
          vm.powerState = 'starting';
          audit(op, 'user:admin', op === 'redeploy' ? 'moved to a new host' : 'OS disk reset to its image (data disks kept)', { vmId: id });
          return noBody();
        }
        if (op === 'resize' && method === 'POST') {
          if (typeof b.size !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(b.size)) return err(400, 'size must be an Azure VM size name');
          { const off = spendOff('Resizing the box'); if (off) return off; }
          if (b.size !== vm.size) {
            const from = vm.size; vm.size = b.size;
            if (vm.powerState === 'running') vm.powerState = 'starting';
            audit('resize', 'user:admin', `${from} → ${b.size}`, { vmId: id });
          }
          return noBody();
        }
        if (op === 'max-price' && method === 'POST') {
          const mp = b.maxPrice;
          if (typeof mp !== 'number' || mp < -1 || mp > 1000 || mp === 0 || (mp > 0 && mp < 0.001)) return err(400, 'maxPrice 0 / sub-$0.001 guarantees eviction — use -1 or a realistic cap');
          if (!isSpot) return err(400, 'a max-price bid ceiling applies to spot servers only — this server is on-demand');
          if (mp !== vm.maxPrice) {
            const from = vm.maxPrice; vm.maxPrice = mp;
            if (vm.powerState === 'running') vm.powerState = 'stopping';
            audit('max-price', 'user:admin', `${from} → ${mp}`, { vmId: id });
          }
          return noBody();
        }
        if (op === 'run-command' && method === 'POST') {
          if (typeof b.script !== 'string' || b.script.length < 1 || b.script.length > 8000) return err(400, 'script must be 1–8000 characters');
          audit('run-command', 'user:admin', `ran a ${b.script.length}-character script`, { vmId: id });
          return ok({ output: `$ ${b.script.split('\n')[0]}\n(demo) ran on ${vm.name}\n`, exitCode: 0 });
        }
        if (op === 'network/nsg' && method === 'POST') {
          if (typeof b.ruleName !== 'string' || typeof b.source !== 'string' || OPEN_SOURCES.includes(b.source.toLowerCase())) return err(400, 'source must be a specific address range, not the whole internet');
          const net = netOf();
          const rule = net.nsgInbound.find((r) => r.name === b.ruleName);
          if (!rule) return err(404, 'no such inbound rule on this server');
          const from = rule.source; rule.source = b.source; net.posture = recomputePosture(net);
          audit('nsg-restrict', 'user:admin', `${rule.name} (:${rule.port}) ${from} → ${b.source}`, { vmId: id });
          return ok(net);
        }
        if (op === 'network/attach-ip' && method === 'POST') {
          const net = netOf();
          if (net.publicIp) return err(400, 'this server already has a public IP');
          { const off = spendOff('Adding a public IP'); if (off) return off; }
          net.publicIp = '192.0.2.42'; net.publicFqdn = null; net.sshEndpoint = `ssh azureuser@${net.publicIp}`; net.bastion = false; net.posture = recomputePosture(net);
          audit('attach-ip', 'user:admin', `added a Standard static public IP ${net.publicIp} (it bills)`, { vmId: id });
          return ok(net);
        }
        if (op === 'network/detach-ip' && method === 'POST') {
          const net = netOf();
          if (!net.publicIp) return err(400, 'this server has no public IP');
          net.publicIp = null; net.publicFqdn = null; net.sshEndpoint = null; net.bastion = true; net.posture = recomputePosture(net);
          audit('detach-ip', 'user:admin', 'removed the public IP (now private)', { vmId: id });
          return ok(net);
        }
        if (op === 'network/bastion' && method === 'POST') {
          // The API's first check (refuseOutsideBoundGroup): no switch or claim can change where the host would be written.
          const bound = expressBoxAccount(id)?.scopeRg;
          if (bound) return err(403, `outside-connection-scope: Azure Bastion would be created in the resource group of this machine's virtual network, which is not "${bound}" — the only resource group this connection may manage. Set it up for that network in the Azure portal.`);
          const net = netOf();
          if (net.bastionHostsAvailable && net.bastionHostsAvailable.length > 0) return err(409, 'a Bastion host already serves this network');
          { const off = spendOff('Provisioning Bastion'); if (off) return off; }
          const name = `${vm.name}-bastion`;
          net.bastionHostsAvailable = [name]; net.bastion = true;
          audit('provision-bastion', 'user:admin', `deployed Bastion ${name} (billable, about $140/month)`, { vmId: id });
          return { status: 201, body: { bastionId: `/x/bastion/${name}`, name } };
        }
        if (op === 'clone' && method === 'POST') {
          if (typeof b.name !== 'string' || !/^[a-z0-9-]{2,64}$/.test(b.name)) return err(400, 'name must be lowercase alphanumeric/hyphen');
          if (db.vms.some((v) => v.name === b.name)) return err(409, `a box named "${b.name}" already exists in this organization — pick another name`);
          const ent = planLimits(mockBilling.planTier);
          if (db.vms.length + 1 > ent.maxServers) return { status: 402, body: { code: 'PLAN_LIMIT', resource: 'servers', message: `servers limit reached (${ent.maxServers}); upgrade to add more`, limit: ent.maxServers, current: db.vms.length } };
          const cid = 'v' + Math.random().toString(16).slice(2, 10);
          // Lands `starting`, as the real clone does once its provisioning confirms (vms.repo markProvisioned).
          const clone = { ...vm, id: cid, azureId: `/subscriptions/mock/resourceGroups/spot-rg/providers/Microsoft.Compute/virtualMachines/${cid}`, name: b.name, powerState: 'starting', desiredState: 'running', manualOverride: 'run', lastSeenAt: new Date().toISOString() };
          db.vms.push(clone);
          audit('clone', 'user:admin', `cloned from ${vm.name} (snapshot)`, { vmId: cid });
          return { status: 201, body: toMt(clone) };
        }
        if (op === 'release' && method === 'POST') {
          // PARITY with `OwnershipOperationsService.begin` (§13.6.1): a box that holds a running / unconfirmed / other-kind
          // operation answers 409 with the operation id BEFORE anything changes.
          const held = ownershipConflict(id, 'release', sc);
          if (held) return { status: 409, body: held };
          db.vms.splice(db.vms.indexOf(vm), 1);
          audit('release', 'user:admin', `released ${vm.name} — no longer managed here, left as it is in Azure`, {});
          // ReleaseResponseV1: the operation it ran and how it ended (the body used to be empty)
          const receipt = finishRelease(id, sc);
          return ok({ operationId: receipt.operationId, outcome: receipt.outcome });
        }
        if (op === 'project' && method === 'POST') {
          const project = typeof b.project === 'string' ? b.project.trim() : '';
          if (project.length > 64 || (project && !/^[A-Za-z0-9_.-]{1,64}$/.test(project))) return err(400, 'project must be 1–64 chars (letters, digits, . _ -) or empty to clear');
          const from = vm.project ?? '(none)'; vm.project = project || null;
          audit('set-project', 'user:admin', `project ${from} → ${project || '(cleared)'}`, { vmId: id });
          return ok(toMt(vm));
        }
        if (op === 'quota-increase' && method === 'POST') {
          const n = b.newLimit;
          if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > 10000) return err(400, 'newLimit must be a whole number between 1 and 10000');
          // GRANT-1 AC3b: refused before any Azure call for an express account (its subscription access is read-only).
          if (expressBoxAccount(id)) return err(403, `capability-unavailable: asking Azure for more quota is not part of the permissions this subscription granted (express connection). ${EXPRESS_EXCLUDED_BUNDLES['quota-request']}`);
          if (!isSpot) return err(400, 'spot vCPU quota applies to spot servers only — this server is on-demand');
          const currentLimit = 8;
          const base = { region: vm.region, family: 'Standard Spot Family vCPUs', currentLimit, requestedLimit: n };
          if (n <= currentLimit) return ok({ ...base, status: 'invalid', message: `The new limit must exceed the current limit (${currentLimit}).` });
          audit('quota-increase', 'user:admin', `requested spot vCPU quota ${currentLimit} → ${n} (${vm.region})`, { vmId: id });
          return ok({ ...base, status: 'submitted', message: `Quota increase requested (${currentLimit} → ${n}); Azure reviews it separately.` });
        }
        return err(405, 'method not allowed');
      }
    }
    {
      // RE-ADOPT a quarantined box (POST /mt/vms/:id/re-adopt) — PARITY with MtVmsController.readopt →
      // MtGovernanceService.readoptQuarantined, in the server's order (codex 2026-10-21 F8): the org-admin role guard
      // (the route has no box-fence interceptor), then the box lookup (404), then a box that is not quarantined comes
      // back unchanged, then adoption's own delete fence (409), then the claim. The `error` scenario demos the server's
      // refusal of a VM another org now holds or that is gone. Success is 201 (Nest's POST default — the route sets no
      // code) and writes the same two audit rows as the server: `adopt` from the claim, then `re-adopt`. No cloud call.
      // Known limit (codex 2026-10-21 F8): the mock simulates the UNMANAGED-claim branch only; the server writes
      // `adopt-repair` instead when the VM is still this org's in Azure.
      const id = matchId(path, '/mt/vms', '/re-adopt');
      if (id && method === 'POST') {
        if (role !== 'admin') return err(403, 'requires org role: org-admin');
        const operationId = (body as { operationId?: unknown } | undefined)?.operationId;
        if (operationId !== undefined) {
          if (typeof operationId !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(operationId)) return err(400, 'invalid operationId');
          const receipt = ownershipReceiptFor(id, operationId, 'readopt', sc);
          if (receipt) return { status: 201, body: receipt };
          const active = ownershipViewFor(id, sc);
          if (active?.operationId !== operationId || active.request !== 'readopt') return err(404, 'ownership operation not found');
        }
        const vm = db.vms.find((v) => v.id === id);
        if (!vm) return err(404, 'vm not found');
        if (!vm.quarantined && operationId === undefined) return { status: 201, body: toMt(vm) };
        if (boxDeleting(id)) return err(409, 'this box is being deleted — it cannot be adopted or repaired now (see Operations in progress and finished)');
        // The dispatch of §13.6.1 comes before anything about Azure is read: a held running / unconfirmed / other-kind
        // operation answers 409 with its id; an UNFINISHED re-adopt is resumed (falls through).
        const held = ownershipConflict(id, 'readopt', sc);
        if (held) return { status: 409, body: held };
        // The server still raises this 404 when the machine is gone or recorded elsewhere (mt-governance.service.ts, the two
        // `not an unmanaged VM` sites) — it is NOT replaced by the 409 shapes below, which are the proof's own refusals.
        if (sc === 'error') return err(404, 'not an unmanaged VM in this subscription (already managed by another org, or gone)');
        // TAG-DRIFT RECOVERY (design §14): the proof's refusals (409 `readopt-refused` / `ownership-ambiguous`), the unknown write,
        // and the two recoveries. A refusal changes nothing in Azure and writes only the `re-adopt-refused` row.
        const refusedFor = refusalReasonOf(sc);
        const refusedWhy = sc === 'drift-ambiguous' ? 'ambiguous' as const : refusedFor;
        if (refusedWhy) {
          audit('re-adopt-refused', 'user:admin', `re-adopt of ${vm.name} was refused — nothing was changed in Azure (${REFUSAL_WORDS[refusedWhy]} [condition ${CONDITION_OF[refusedWhy]}: ${refusedWhy}])`, { vmId: id });
          return { status: 409, body: refusedWhy === 'ambiguous' ? AMBIGUOUS_BODY : refusalBody(refusedWhy) };
        }
        const left = 'its workspace tag changed outside the app'; // the api's quarantineReasonWords for the mock's one reason ('tag-drift')
        if (sc === 'drift-unknown-write') {
          // the tag write has no answer (§13.4): the app does NOT guess — the box stays quarantined and the operation stays held
          const resolvableAt = unconfirmedUntil();
          const op = holdOwnershipOp(id, sc, { request: 'readopt', state: 'change-unconfirmed', phase: 'tag-issued', resolvableAt });
          audit('ownership-write-unconfirmed', 'user:admin', `the tag write for the re-adopt of ${vm.name} has no answer yet — nothing is assumed (it had left: ${left})`, { vmId: id });
          return { status: 409, body: unconfirmedBody(op, resolvableAt) };
        }
        if (sc === 'drift-a' || sc === 'drift-b') {
          // §14.4: A merges spotOrg; B merges managedBy and spotOrg. The recovery writes ONE row (the real phaseChildren), saying which.
          vm.quarantined = false;
          const receipt = finishReadopt(id, sc);
          const restored = sc === 'drift-a' ? 'the missing spotOrg tag was written back' : 'the missing managedBy and spotOrg tags were written back';
          audit('re-adopt', 'user:admin', `re-adopted ${vm.name} back into management — ${restored} (it had left: ${left})`, { vmId: id });
          return { status: 201, body: operationId === undefined ? toMt(vm) : receipt };
        }
        const receipt = finishReadopt(id, sc);
        vm.quarantined = false;
        audit('adopt', 'user:admin', `adopted ${vm.name} (${vm.size}) — managedBy + spotOrg stamped (VM + children)`, { vmId: id });
        audit('re-adopt', 'user:admin', `re-adopted ${vm.name} back into management (it had left: its workspace tag changed outside the app)`, { vmId: id });
        return { status: 201, body: operationId === undefined ? toMt(vm) : receipt };
      }
    }
    for (const op of ['start', 'stop', 'clear-override'] as const) {
      const id = matchId(path, '/mt/vms', `/${op}`);
      if (id && method === 'POST') {
        if (!can('vm.power', role)) return err(403, 'forbidden'); // RBAC enforced at the mock too
        const fenced = fencedRefusal(id); // LIFE-1: refused while a delete fences the box — before the lookup (W6-R6-J1)
        if (fenced) return fenced;
        const vm = db.vms.find((v) => v.id === id);
        if (!vm) return err(404, 'not_found');
        if (sc === 'error' && (op === 'start' || op === 'stop')) return err(503, 'azure_unavailable'); // → UI rolls back
        if (op === 'start') { vm.powerState = 'starting'; vm.manualOverride = 'run'; vm.capacityBlocked = false; }
        else if (op === 'stop') { vm.powerState = 'deallocating'; vm.manualOverride = 'stop'; }
        else { vm.manualOverride = 'none'; }
        // PARITY with the real applyOverride (mt-vmops): a manual start/stop/clear writes manualOverrideUntil '' (sticky; null
        // here), so it REPLACES the bounded birth override rather than inheriting its old expiry (OVERRIDE=NONE, review P-7).
        vm.manualOverrideUntil = null;
        audit(op, 'user:admin', `mt ${op}`, { vmId: id });
        return ok(toMt(vm));
      }
    }
    {
      // PARITY with the real per-box audit slice (GET /mt/vms/:id/audit, MtVmsService.audit): any member, this box's
      // rows only, newest first, at most 50, and 404 for a box that is not in the org.
      const id = matchId(path, '/mt/vms', '/audit');
      if (id && method === 'GET') {
        if (!db.vms.some((v) => v.id === id)) return err(404, 'vm not found');
        const rows = db.audit.filter((a) => a.vmId === id).sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 50);
        /**
         * `actorName` mirrors the real slice (2026-09-19): the display name where the id names a user, null where
         * it does not. The mock stores users as `user:<name>`, so the name IS the suffix; a `system:` actor has no
         * user and stays null, which is what makes the screen show the recorded id instead of inventing someone.
         * Without this field the timeline would render every row with a name in mock mode and none against the
         * real server — the exact mock-flatters-the-app drift §4.0 exists to stop.
         */
        return ok(rows.map((a) => ({
          id: a.id,
          actorUserId: a.actor,
          actorName: a.actor.startsWith('user:') ? a.actor.slice('user:'.length) : null,
          action: a.action,
          detail: a.detail ?? null,
          createdAt: a.createdAt,
          ...(['evicted', 'recovered', 'stop-cause-corrected'].includes(a.action) ? { stopCause: a.stopCause ?? { status: 'legacy' } } : {}),
        })));
      }
    }
    {
      /**
       * PARITY with the real dry-run (GET /mt/vms/:id/plan, MtVmsService.getPlan → the pure `explainPlan`): what the
       * worker would do for this box next tick, from the mirror, with no cloud call. Any member; 404 off-org.
       *
       * The mock reproduces the REAL decision order rather than a pretty answer: intent (override beats schedule
       * beats the scale-to-zero default) → is the box already there? → is a start currently blocked? A blocked box
       * still has `action: 'start'` with `willAct: false`, because in the real engine capacity and quota are the
       * OUTCOME of a past attempt and not a gate on the next one — a mock that showed "nothing to do" there would
       * teach the operator the opposite of how the product behaves.
       */
      const id = matchId(path, '/mt/vms', '/plan');
      if (id && method === 'GET') {
        const stored = db.vms.find((v) => v.id === id);
        if (!stored) return err(404, 'vm not found');
        const vm = scenarioVm(stored); // the dry-run explains the same box the list and the box page show
        // Boxes the worker never visits — the server's dry-run says so before anything else (F3/F8): a reservation
        // still being created, and a quarantined box, are promised nothing.
        const asOfMirror = new Date(Date.now() - 42_000).toISOString();
        if (vm.azureId.startsWith('pending:')) {
          return ok({ desired: null, actual: vm.powerState, action: 'none', willAct: false, reason: 'being created — the worker takes it over once Azure has created it', asOf: asOfMirror });
        }
        if (vm.quarantined) {
          return ok({ desired: vm.desiredState, actual: vm.powerState, action: 'none', willAct: false, reason: 'not managed — this box left management (tag removed or deleted outside), so the worker neither starts nor stops it', asOf: asOfMirror });
        }
        // The schedule the Schedule card shows, evaluated against its WINDOW — not "enabled means running at any
        // hour", which is what this read until T10 (the real engine uses the window: `scheduledDesired`).
        const sched = scheduleFor(id);
        const onSchedule = sched.enabled;
        const heldBy = overrideInEffect(vm); // an expired bounded override no longer holds the box (OVERRIDE=NONE)
        const desired: 'running' | 'stopped' =
          heldBy === 'run' ? 'running' : heldBy === 'stop' ? 'stopped' : onSchedule ? (scheduleOpenNow(sched) ? 'running' : 'stopped') : 'stopped';
        const why =
          heldBy === 'run' ? 'manual override: run'
            : heldBy === 'stop' ? 'manual override: stop'
              : onSchedule ? 'schedule' : 'scale-to-zero default';
        const running = vm.powerState === 'running';
        const action = desired === 'running' && !running ? 'start' : desired === 'stopped' && running ? 'stop' : 'none';
        // The mock's VM carries the raw block CLASS (`lastStartError`); the list route turns it into the operator
        // sentence with `startBlockReasonMock`. Reuse that one function rather than writing a second wording here.
        const blocked = startBlockReasonMock(deriveStartError(vm)); // the class exactly as the list derives it
        const willAct = action !== 'none' && !(action === 'start' && blocked !== null);
        /**
         * The SENTENCES are the real engine's, not invented here (reconcile-plan.ts `explainPlan`). An earlier
         * draft of this handler wrote `${why} — holding: ${blocked}`, a shape the server never produces — the
         * mock would have taught the screen a wording the real build contradicts, which is precisely the
         * mock-flatters-the-app drift §4.0 exists to stop. Caught by reading the real function, not by a test.
         */
        const reason =
          action === 'none' ? `steady — ${why}`
            : action === 'stop' ? `will STOP — ${why}`
              : startPending(vm) ? 'the last accepted start never brought the box up — the worker records it as a failed start next, then spaces the retries out'
              : blocked ? `backing off after ${vm.spotStartFailures ?? 1} failed start(s) — ${blocked}`
                : `will START — ${why}`;
        return ok({
          desired,
          actual: vm.powerState,
          action,
          willAct,
          reason,
          asOf: new Date(Date.now() - 42_000).toISOString(),
        });
      }
    }
    {
      const id = matchId(path, '/mt/vms', '/network');
      if (id && method === 'GET') {
        const vm = db.vms.find((v) => v.id === id);
        if (!vm) return err(404, 'not_found');
        if (!vmNet.has(id)) vmNet.set(id, defaultNet(db.vms.indexOf(vm)));
        const net = vmNet.get(id)!;
        // GRANT-1: the search covers the bound group only for an express account bound to one; the hub Bastion in another
        // group is then invisible (an empty list that means "none in rg-legacy", never "none exists").
        const bound = expressBoxAccount(id)?.scopeRg;
        const bastionHostsAvailable = net.publicIp ? undefined : bound ? [] : db.vms.indexOf(vm) === 2 ? ['hub-bastion'] : [];
        const bastionSearch = net.publicIp ? undefined : bound ? { kind: 'resource-group' as const, resourceGroup: bound } : { kind: 'subscription' as const };
        return ok({ ...net, bastionHostsAvailable, ...(bastionSearch ? { bastionSearch } : {}) });
      }
    }
    for (const kind of ['disks', 'snapshots'] as const) {
      const id = matchId(path, '/mt/vms', `/${kind}`);
      if (id && method === 'GET') {
        const vm = db.vms.find((v) => v.id === id);
        return vm ? ok([]) : err(404, 'not_found'); // empty mock set until a migrated page drives richer data
      }
    }

    // ── M9 idle status + policy (GET /mt/idle/vms/:vmId · PUT .../policy · PUT .../workload · POST .../keep-awake) ──
    // FAITHFUL to the real MtIdleController routes. Reads = any member; policy/workload writes = org-admin;
    // keep-awake = operator+. All POLICY/FACT writes to our store — no cloud mutation, no money (SAFE).
    {
      const id = matchId(path, '/mt/idle/vms');
      if (id && method === 'GET') {
        const vm = db.vms.find((v) => v.id === id) as ((typeof db.vms)[number] & { lastStartError?: string | null }) | undefined;
        if (!vm) return err(404, 'not_found');
        // The same shared scenario projection as the box list and the box page, so a capacity/quota scenario shows
        // the DISTINCT spot-block class on the idle card too (never collapsed to plain "not running").
        const view = scenarioVm(vm);
        return ok(computeIdleStatus(id, view.powerState, {
          evictedAt: view.evictedAt,
          capacityBlocked: view.capacityBlocked,
          quotaBlocked: view.quotaBlocked,
          lastStartError: view.lastStartError,
          startAcceptedAt: (view as { startAcceptedAt?: string | null }).startAcceptedAt,
          desiredState: view.desiredState,
        }, {
          // PARITY with mt-idle.service `intentOf`: the manual-override tag wins; otherwise the mirrored desired state.
          desired: overrideInEffect(view) === 'run' ? 'running' : overrideInEffect(view) === 'stop' ? 'stopped' : view.desiredState === 'running' ? 'running' : 'stopped',
          overrideActive: overrideInEffect(view) !== 'none',
        }, idleScenarioFacts(sc, id)));
      }
    }
    {
      const id = matchId(path, '/mt/idle/vms', '/policy');
      if (id && (method === 'PUT' || method === 'DELETE')) {
        if (role !== 'admin') return err(403, 'org-admin required to change the idle policy'); // matches @OrgRoles('org-admin')
        const vm = db.vms.find((v) => v.id === id);
        if (!vm) return err(404, 'not_found');
        const m = idleFor(id);
        if (method === 'DELETE') { m.policy = defaultPolicy(); }
        else {
          const b = (body ?? {}) as { enabled?: boolean; idleThresholdMin?: number; graceMin?: number; bootGraceMin?: number; idleOverridesSticky?: boolean; allowCoarse?: boolean };
          // Validate to the contract bounds (PutVmIdlePolicy: threshold 5..1440, grace 0..120, boot 0..60).
          if (b.idleThresholdMin != null && (b.idleThresholdMin < 5 || b.idleThresholdMin > 1440)) return err(400, 'idleThresholdMin must be 5..1440');
          if (b.graceMin != null && (b.graceMin < 0 || b.graceMin > 120)) return err(400, 'graceMin must be 0..120');
          if (b.bootGraceMin != null && (b.bootGraceMin < 0 || b.bootGraceMin > 60)) return err(400, 'bootGraceMin must be 0..60');
          applyMockVmIdlePolicy(m, b);
        }
        audit('idle-policy-changed', 'user:admin', method === 'DELETE' ? 'revert to org default' : `policy ${m.policy.enabled ? 'on' : 'off'}`, { vmId: id });
        window.dispatchEvent(new CustomEvent('mock:notify', { detail: { action: 'idle policy updated', detail: `${vm.name} · sleep-when-idle ${m.policy.enabled ? 'on' : 'off'}` } }));
        return method === 'DELETE' ? { status: 204, body: m.policy } : ok(m.policy);
      }
    }
    {
      const id = matchId(path, '/mt/idle/vms', '/workload');
      if (id && method === 'PUT') {
        if (role !== 'admin') return err(403, 'org-admin required to set the workload type'); // @OrgRoles('org-admin')
        const vm = db.vms.find((v) => v.id === id);
        if (!vm) return err(404, 'not_found');
        const w = (body as { workload?: string })?.workload;
        if (!w || !ALL_WORKLOADS.includes(w as WorkloadType)) return err(400, 'workload must be interactive | serving | k8s');
        setMockWorkload(id, w as WorkloadType);
        audit('idle-workload-changed', 'user:admin', `workload → ${w}`, { vmId: id });
        window.dispatchEvent(new CustomEvent('mock:notify', { detail: { action: 'workload type set', detail: `${vm.name} · ${w}` } }));
        return ok({}); // controller returns void (200)
      }
    }
    {
      const id = matchId(path, '/mt/idle/vms', '/keep-awake');
      if (id && method === 'POST') {
        if (!can('vm.power', role)) return err(403, 'forbidden'); // operator+ (matches @OrgRoles('org-admin','operator'))
        const vm = db.vms.find((v) => v.id === id);
        if (!vm) return err(404, 'not_found');
        const minutes = (body as { minutes?: number })?.minutes;
        if (typeof minutes !== 'number' || minutes < 15 || minutes > 1440) return err(400, 'minutes must be 15..1440');
        const suppressedUntil = new Date(Date.now() + minutes * 60_000).toISOString();
        vmKeepAwake.set(id, { suppressedUntil });
        audit('idle-kept-awake', 'user:admin', `keep awake ${minutes}m`, { vmId: id });
        window.dispatchEvent(new CustomEvent('mock:notify', { detail: { action: 'kept awake', detail: `${vm.name} · ${minutes}m` } }));
        return ok({ suppressedUntil, idleStateVersion: 1 });
      }
    }

    // ── M10 access mode (GET /v1/mt/vms/:id/access · PUT /v1/mt/vms/:id/access-mode) — the REAL routes live under
    // /v1; the narrow client uses those paths. Reads = any member; set-mode = operator+. The LIVE NSG lockdown a
    // mode flip implies is GATE-D owner-run (the card discloses this) — here it is a SIMULATED policy write. ──
    {
      const id = matchId(path, '/v1/mt/vms', '/access');
      if (id && method === 'GET') {
        const vm = db.vms.find((v) => v.id === id);
        if (!vm) return err(404, 'not_found');
        return ok(accessView(id));
      }
    }
    {
      const id = matchId(path, '/v1/mt/vms', '/access-mode');
      if (id && method === 'PUT') {
        if (!can('vm.power', role)) return err(403, 'forbidden'); // operator+ (matches @OrgRoles('org-admin','operator'))
        const vm = db.vms.find((v) => v.id === id);
        if (!vm) return err(404, 'not_found');
        const mode = (body as { mode?: string })?.mode;
        if (mode !== 'public' && mode !== 'private') return err(400, 'mode must be public | private');
        if (sc === 'error') return err(503, 'access_apply_unavailable'); // → UI rolls back the optimistic switch
        const a = accessFor(id);
        a.mode = mode;
        a.mgmtAccess = mode === 'private' ? 'bastion' : 'ssh-key'; // private → reach via Bastion; public → SSH key-auth
        a.setBy = 'user:admin';
        a.setAt = new Date().toISOString();
        audit('access-mode-set', 'user:admin', `mode → ${mode}`, { vmId: id });
        window.dispatchEvent(new CustomEvent('mock:notify', { detail: { action: 'access mode set', detail: `${vm.name} · ${mode}` } }));
        return ok(accessView(id)); // returns the refreshed AccessViewV1 (matches the real setAccessMode)
      }
    }

    // ── Per-box schedule (GET/PUT /mt/vms/:id/schedule) — the power-window the worker reads. Editing here is a
    // POLICY write (a tag the worker reads); the live power transition it drives is the worker's GATE-D action. ──
    {
      const id = matchId(path, '/mt/vms', '/schedule');
      if (id && method === 'GET') {
        const vm = db.vms.find((v) => v.id === id);
        if (!vm) return err(404, 'not_found');
        return ok(withNextTransition(scheduleFor(id)));
      }
      if (id && method === 'PUT') {
        if (!can('vm.power', role)) return err(403, 'forbidden'); // schedule = operator+ (power capability)
        // LIFE-1: PUT schedule is a box mutation — refused while a delete fences the box, before the lookup (W6-R6-J1)
        const fenced = fencedRefusal(id);
        if (fenced) return fenced;
        const vm = db.vms.find((v) => v.id === id);
        if (!vm) return err(404, 'not_found');
        const b = (body ?? {}) as { enabled?: boolean; openUk?: string; closeUk?: string; days?: number[]; tz?: string };
        if (b.enabled) {
          if (!b.openUk || !SCHED_TIME.test(b.openUk)) return err(400, 'openUk must be HH:MM');
          if (!b.closeUk || !SCHED_TIME.test(b.closeUk)) return err(400, 'closeUk must be HH:MM');
          if (invalidScheduleDays(b.days)) return err(400, 'days must be a non-empty list of 1..7 (max 7)');
        }
        const s = scheduleFor(id);
        s.enabled = !!b.enabled;
        s.openUk = b.enabled ? b.openUk! : null;
        s.closeUk = b.enabled ? b.closeUk! : null;
        s.days = b.enabled ? b.days! : [];
        if (b.enabled && typeof b.tz === 'string' && b.tz) s.tz = b.tz; // the window's timezone (default = the browser's)
        // Written back to the box's own field, so the two copies cannot drift apart again (T10 — one value).
        vm.schedule = s.enabled ? { enabled: true, openUk: s.openUk, closeUk: s.closeUk, days: [...s.days] } : null;
        // The server's code is 'schedule-change' (mt-vmops.service) — the mock wrote 'schedule-set', a code the real
        // Timeline never shows (found while mapping codes to plain words, 2026-09-22).
        audit('schedule-change', 'user:admin', b.enabled ? `${b.openUk}–${b.closeUk} ${s.tz}` : 'schedule off', { vmId: id });
        window.dispatchEvent(new CustomEvent('mock:notify', { detail: { action: 'schedule updated', detail: `${vm.name}` } }));
        return ok(withNextTransition(s));
      }
    }

    // GET /v1/mt/connector — the connector trust panel (MtActivatorController → MtConnectorHealthV1): one row per
    // component, honest about what is not deployed. auditor/finops get the coarse status label as detail (§7.2), as the
    // real controller does.
    if (path === '/v1/mt/connector' && method === 'GET') {
      const components: MtConnectorHealthV1['components'] = sc === 'error'
        ? [
          { kind: 'connector', status: 'down', detail: 'no heartbeat from the connector' },
          { kind: 'activator', status: 'down', detail: '0/2 replicas up' },
          { kind: 'agent', status: 'not-deployed', detail: 'no in-VM agent reporting (advisory; fail-open — never auto-stops)' },
          { kind: 'event-pipeline', status: 'down', detail: 'no event for 999s' },
          { kind: 'role', status: 'healthy', detail: '1 account(s) · secret-less / no expiry' },
          { kind: 'worker', status: 'degraded', detail: 'reconcile worker last run had errors' },
        ]
        : [
          { kind: 'connector', status: 'healthy', detail: 'v2.3.1 · upgrade 2.4.0 available — customer-scheduled' },
          { kind: 'activator', status: 'healthy', detail: '2/2 replicas up' },
          { kind: 'agent', status: 'degraded', detail: '6/8 reporting (advisory; fail-open — never auto-stops)' },
          { kind: 'event-pipeline', status: 'healthy', detail: 'last event 12s ago' },
          { kind: 'role', status: 'healthy', detail: '1 account(s) · secret-less / no expiry' },
          { kind: 'worker', status: 'healthy', detail: 'reconcile worker converging · 1m ago' },
        ];
      const summaryOnly = role === 'auditor' || role === 'finops';
      const view: MtConnectorHealthV1 = {
        asOf: new Date().toISOString(),
        components: summaryOnly ? components.map((c) => ({ ...c, detail: c.status === 'not-deployed' ? 'not deployed' : c.status })) : components,
      };
      return ok(view);
    }
    if (path.startsWith('/mt/stop-causes/vm/') && method === 'GET') {
      const id = decodeURIComponent(path.slice('/mt/stop-causes/vm/'.length));
      const vm = db.vms.find(v => v.id === id); if (!vm) return err(404, 'VM not found');
      const causes = db.audit.filter(a => a.vmId === id && a.stopCause?.status === 'durable');
      const active = causes.filter(a => a.stopCause?.status === 'durable' && !a.stopCause.retired);
      const to = new Date(), from = new Date(to.getTime() - 30 * 86400000);
      const limited = active.filter(a => a.stopCause?.status === 'durable' && a.stopCause.coverage?.status === 'limited').length;
      return ok({ from: from.toISOString(), to: to.toISOString(), provenance: 'durable', coverage: limited ? 'partial' : causes.length ? 'retained' : 'none',
        confirmed: active.filter(a => a.stopCause?.status === 'durable' && a.stopCause.classification === 'evicted' && a.stopCause.state === 'final' && a.stopCause.coverage?.status !== 'limited').length,
        provisional: active.filter(a => a.stopCause?.status === 'durable' && a.stopCause.classification === 'evicted-provisional').length,
        limited, groups: causes.length, pendingGroups: 0 });
    }
    if (path === '/mt/eviction' && method === 'GET') {
      // The audit fixture models one latest correction per simulated episode; legacy reports never confirm it.
      const latest = db.audit.filter(a => a.action === 'stop-cause-corrected' && a.stopCause?.status === 'durable');
      const active = latest.filter(a => a.stopCause?.status === 'durable' && !a.stopCause.retired);
      const confirmed = active.filter(a => a.stopCause?.status === 'durable' && a.stopCause.state === 'final' &&
        a.stopCause.classification === 'evicted' && a.stopCause.coverage?.status !== 'limited').length;
      const now = new Date(), from = new Date(now.getTime() - 30 * 86400000);
      return ok({ evictions30d: confirmed,
        causeCoverage: { from: from.toISOString(), to: now.toISOString(), provenance: 'durable',
          coverage: active.some(a => a.stopCause?.status === 'durable' && a.stopCause.coverage?.status === 'limited') ? 'partial' : latest.length ? 'retained' : 'none', confirmed, provisional: active.filter(a => a.stopCause?.status === 'durable' && a.stopCause.classification === 'evicted-provisional').length,
          limited: active.filter(a => a.stopCause?.status === 'durable' && a.stopCause.coverage?.status === 'limited').length,
          groups: latest.length, pendingGroups: 0 },
        capacityBlockedNow: sc === 'capacity' ? 2 : 0, quotaBlockedNow: sc === 'quota' ? 1 : 0,
        perSku: confirmed ? [{ sku: '(unrecorded)', region: '—', evictions: confirmed,
          advisory: 'SKU and region at the occurrence were not recorded; no placement recommendation is inferred.' }] : [],
      });
    }
    // PARITY with the real `GET /mt/eviction-history` (mt-saas-feed.module.ts): the org's most recent 200
    // evicted/recovered/capacity-blocked audit rows, newest-first, each carrying the box's AZURE id as `vmId` (the real
    // row's `vmAzureId`), plus the per-SKU/region aggregation. Derived from the live mock state, so the box-detail
    // Spot health card reads real rows instead of the numbers it used to make up (2026-09-19).
    if (path === '/mt/eviction-history' && method === 'GET') {
      const byId = new Map(db.vms.map((v) => [v.id, v]));
      const events = db.audit
        .filter((a) => a.action === 'evicted' || a.action === 'recovered' || a.action === 'capacity-blocked' || a.action === 'stop-cause-corrected')
        .slice()
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .slice(0, 200)
        .map((a) => ({ id: a.id, actor: a.actor, action: a.action, detail: a.detail ?? null, createdAt: a.createdAt, vmId: (a.vmId && byId.get(a.vmId)?.azureId) || null,
          ...(['evicted', 'recovered', 'stop-cause-corrected'].includes(a.action) ? { stopCause: a.stopCause ?? { status: 'legacy' } } : {}) }));
      const bySkuMap = new Map<string, { sku: string; region: string; evictions: number; capacityBlocked: number; maxPrice: number | null }>();
      for (const v of db.vms) {
        const key = `${v.size}|${v.region}`;
        const row = bySkuMap.get(key) ?? { sku: v.size, region: v.region, evictions: 0, capacityBlocked: 0, maxPrice: v.maxPrice ?? null };
        if (v.evictedAt && db.audit.some(a => a.vmId === v.id && a.stopCause?.status === 'durable' &&
          a.stopCause.classification === 'evicted' && a.stopCause.state === 'final' && !a.stopCause.retired && a.stopCause.coverage?.status !== 'limited')) row.evictions += 1;
        if (v.priority === 'spot' && deriveStartError(v) === 'capacity') row.capacityBlocked += 1;
        if (row.maxPrice !== (v.maxPrice ?? null)) row.maxPrice = null;
        bySkuMap.set(key, row);
      }
      return ok({ events, bySku: [...bySkuMap.values()] });
    }
    if (path === '/mt/notifications' && method === 'GET') {
      if (sc === 'empty') return ok([]);
      // `at` is an ISO instant, as the real feed sends it — these rows used to carry "14m ago", which the real server
      // never sends and which hid that the screen printed the raw instant (2026-09-19).
      const minsAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
      // A machine event carries the machine it is about (UI-F-010, as the real feed does): `vmId` + `vmName` while the
      // machine is listed, only `vmName` for one that is not (n1 below — its title must not read "Organisation").
      const corrected = db.audit.filter(a => a.action === 'stop-cause-corrected' && a.stopCause?.status === 'durable').map(a => {
        const cause = a.stopCause!;
        if (cause.status !== 'durable') throw Error('Invalid simulated correction');
        const machine = db.vms.find(v => v.id === a.vmId);
        const view = stopCauseNotice({ action: a.action, stopRevisionId: cause.revisionId, stopGroupId: cause.groupId,
          stopDigest: 'c'.repeat(64), stopClass: cause.classification, stopState: cause.state, stopRetired: cause.retired,
          stopCoverage: cause.coverage,
          stopRecoveredAt: cause.recoveredAt }, machine?.name ?? 'sample machine');
        return { id: a.id, ...view, at: a.createdAt, ...(machine ? { vmId: machine.id, vmName: machine.name } : {}) };
      });
      return ok([
        ...corrected,
        { id: 'n1', kind: 'eviction', text: 'ci-runner: legacy eviction report; cause unverified', at: minsAgo(14), stopCause: { status: 'legacy' }, vmName: 'ci-runner' },
        { id: 'n2', kind: 'idle', text: 'ml-train will sleep in 5 min (idle) — keep awake?', at: minsAgo(0), vmName: 'ml-train' },
        // budget crossings are the PROACTIVE push (MtBudgetAlertService → audit → notifications); text mirrors the
        // real backend shape ("Budget exceeded/nearing — <currency-aware detail>") so the mock reflects production.
        { id: 'n5', kind: 'budget', text: 'Budget exceeded — spend is 1,240 of the 1,000 USD target.', at: minsAgo(20) },
        // cost-spike push (MtCostAnomalyService → audit → notifications) — a DISTINCT kind from budget-threshold.
        { id: 'n6', kind: 'cost', text: 'Cost spike — 2026-07-09: daily spend spiked vs the trailing baseline (est 42 USD)', at: minsAgo(35) },
        { id: 'n3', kind: 'budget', text: 'Budget nearing its limit — team-eng: spend is 860 of the 1,000 USD target.', at: minsAgo(60) },
        { id: 'n4', kind: 'health', text: 'acme-eu: Cost Management Reader missing — cost degraded', at: minsAgo(62) },
        // The access watch (D2 = SELF): a CHANGE in what our identity may do — the real text is `describeAccessChanges`.
        { id: 'n7', kind: 'health', text: 'acme-prod: Azure access changed — no longer permitted: starting and stopping machines', at: minsAgo(180) },
      ]);
    }
    if (path === '/mt/activity' && method === 'GET') {
      if (!can('audit.view', role)) return err(403, 'forbidden'); // oversight-only (admin/auditor) — matches MtSaasFeedModule
      if (sc === 'empty') return ok([]);
      /**
       * DERIVED from the mock's own audit log, as the real feed is from the org's (MtSaasFeedService.activity): the 50
       * newest rows, `at` an ISO instant, `actor` the user's NAME where the row names a user, `target` the box.
       * It used to be four fixed rows with `at: '12s ago'` — pre-formatted text the real server never sends, which hid
       * that the screen printed the raw instant (2026-09-19) — and no action taken in the mock ever appeared in it.
       */
      const nameOf = (vmId: unknown) => (typeof vmId === 'string' ? (db.vms.find((v) => v.id === vmId)?.name ?? vmId) : '—');
      const rows = [...db.audit].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 50);
      return ok(rows.map((a) => ({
        id: a.id, at: a.createdAt,
        actor: a.actor.startsWith('user:') ? a.actor.slice('user:'.length) : a.actor, // the mock stores `user:<name>`
        action: a.action, target: nameOf(a.vmId),
      })));
    }
    // Express management shares current account endpoints, with name-only updates and explicit removal.
    {
      const found=/^\/mt\/accounts\/([^/]+)(\/recheck)?$/.exec(path);
      const row=found&&expressRows().find(item=>item.id===found[1]);
      if(row&&method!=='GET') {
        if(!can('accounts.manage',role))return err(403,'org-admin required');
        if(method==='POST'&&found?.[2]){
          const now=new Date().toISOString();row.lastTokenOkAt=now;row.lastRoleOkAt=now;
          // Match the real recheck boundary: cost waiting does not stop token/role
          // checks, and elapsed time alone is never a successful cost observation.
          const waiting=Date.parse(row.lastCostRetryAt??'')>Date.now();
          if(!waiting){row.lastCostOkAt=sc==='error'?row.lastCostOkAt:now;row.lastCostError=sc==='error'?'Cost access was refused in the simulation':null;
            row.lastCostErrorCategory=sc==='error'?'forbidden':null;row.lastCostRetryAt=null;}
          row.healthStatus=row.lastCostErrorCategory==='forbidden'?'cost-blocked':'ok';row.health=row.healthStatus==='cost-blocked'?'degraded':'healthy';row.healthDetail='Simulated current access check';return ok(expressView(row));
        }
        if(method==='PATCH'&&!found?.[2]){
          const input=(body??{}) as Record<string,unknown>;
          if(Object.keys(input).some(key=>key!=='name')||typeof input.name!=='string'||!input.name.trim()||input.name.trim().length>80||[...input.name].some(character=>character.charCodeAt(0)<32))return err(400,'Only a valid display name can be changed');
          row.name=input.name.trim();return ok(expressView(row));
        }
        if(method==='DELETE'&&!found?.[2]){
          if(db.vms.some(vm=>vm.accountId===row.id&&['creating','create-timeout'].includes(String(vm.powerState))))return err(409,'A machine is still being created; wait for it to finish');
          for(const list of [mockExpressAccounts,expressFixtureAccounts]){const at=list.indexOf(row);if(at>=0)list.splice(at,1);}
          db.vms=db.vms.filter(vm=>vm.accountId!==row.id);return{status:204,body:null};
        }
      }
    }
    if (path === '/mt/accounts' && method === 'GET') return ok(mockAccountRows(sc));

    // ── Per-account CAPABILITIES (design/CAPABILITY-MANAGEMENT-DESIGN.md) — the intent∧grant status + the org-admin
    // toggle. Faithful to CapabilityStatusV1: observe/events non-toggleable; the toggleables carry a session-scoped
    // intent override (default recommended-on); grantStates vary by account so every state is demoable (§4.0). ──
    {
      const expressAcct = (id: string) => expressRows().find((a) => a.id === id);
      const knownAcct = (id: string) => spAccounts.some((a) => a.id === id) || ['ac1', 'ac2'].includes(id) || onboardedAccounts.some((a) => a.id === id) || !!expressAcct(id);
      const capId = matchId(path, '/mt/accounts', '/capabilities');
      if (capId && method === 'GET') {
        if (!knownAcct(capId)) return err(404, 'account not found');
        return ok(mockCapabilities(capId, expressAcct(capId)));
      }
      // PATCH /mt/accounts/:id/capabilities/:key  { intent }
      const capPatch = path.match(/^\/mt\/accounts\/([^/]+)\/capabilities\/([^/]+)$/);
      if (capPatch && method === 'PATCH') {
        const [, accId, key] = capPatch;
        if (!knownAcct(accId)) return err(404, 'account not found');
        if (!can('accounts.manage', role)) return err(403, 'org-admin required to change a capability');
        if (!(TOGGLEABLE_CAPABILITIES as readonly string[]).includes(key)) return err(400, `"${key}" is not a toggleable capability`);
        (mockCapIntent[accId] ??= {})[key as ToggleableCapabilityKey] = Boolean((body as { intent?: unknown })?.intent);
        return ok(mockCapabilities(accId, expressAcct(accId)));
      }
    }

    // ── SP credential model (Vault-backed, R3.4) — the "Service Principal" branch of the reshaped Connect wizard.
    // POST /mt/accounts registers an existing SP (secret OR cert); recheck = live auth probe (simulated healthy in the
    // mock); DELETE removes it (+ the real backend destroys its Vault secret). The server INFERS source from the
    // credential field — the mock REJECTS a `source` field to match the real DTO (which has none). ──
    if (path === '/mt/accounts' && method === 'POST') {
      if (!can('accounts.manage', role)) return err(403, 'org-admin required to connect an account');
      const b = (body ?? {}) as Record<string, unknown>;
      if ('source' in b) return err(400, 'source is inferred from the credential field — do not send it');
      const name = String(b.name ?? '').trim();
      const subscriptionId = String(b.subscriptionId ?? '').trim();
      const azureTenantId = String(b.azureTenantId ?? '').trim();
      const clientId = String(b.clientId ?? '').trim();
      const clientSecret = b.clientSecret === undefined ? undefined : String(b.clientSecret);
      const clientCertificatePem = b.clientCertificatePem === undefined ? undefined : String(b.clientCertificatePem);
      const secretExpiresAt = b.secretExpiresAt === undefined ? undefined : String(b.secretExpiresAt);
      if (name.length < 1 || name.length > 80) return err(400, 'name must be 1–80 chars');
      if (!AZURE_GUID.test(subscriptionId)) return err(400, 'subscriptionId must be a GUID');
      if (!AZURE_GUID.test(azureTenantId)) return err(400, 'azureTenantId must be a GUID');
      if (!AZURE_GUID.test(clientId)) return err(400, 'clientId must be a GUID');
      const hasSecret = !!clientSecret;
      const hasCert = !!clientCertificatePem;
      if (hasSecret === hasCert) return err(400, 'provide exactly one of clientSecret or clientCertificatePem');
      if (hasSecret) {
        if (clientSecret!.length > 500) return err(400, 'clientSecret must be ≤500 chars');
        if (!secretExpiresAt) return err(400, 'secretExpiresAt is required with a clientSecret'); // false-healthy guard (F4)
        // Parity with the real DTO's @IsISO8601({ strict: true }): FORMAT (ISO-8601 date/date-time — not mere Date.parse,
        // which accepts `01/01/2027` + RFC strings) AND a real CALENDAR date (the date part must round-trip, so an
        // overflow like `2027-02-31` — which bare Date.parse normalizes to March — is rejected here as the real API does).
        const isoDate = /^(\d{4}-\d{2}-\d{2})(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})?)?$/.exec(secretExpiresAt);
        let roundTrips = false;
        if (isoDate) {
          const d = new Date(`${isoDate[1]}T00:00:00.000Z`); // an invalid month/day (2027-13-01) → NaN; an overflow (2027-02-31) → normalized
          roundTrips = !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === isoDate[1];
        }
        if (!roundTrips) return err(400, 'secretExpiresAt must be a valid ISO-8601 date');
        // Parity with the backend future-date guard: an already-expired secret can never authenticate, so it must not
        // be storable (a false-"registered" row that fails at first use). The wizard mirrors this client-side.
        if (new Date(secretExpiresAt).getTime() <= Date.now()) return err(400, 'secretExpiresAt must be in the future');
      }
      if (hasCert) {
        // STRUCTURAL parity with validateSpCertPem's regex. The real API ALSO parses the X.509 (certNotAfter must be
        // readable) — that authoritative PARSE is server-side (no in-browser X509), so a structurally-valid but
        // unparseable cert passes here and is rejected by the real 400 (client/mock looser than server at the boundary).
        if (clientCertificatePem!.length > 20000) return err(400, 'clientCertificatePem must be ≤20000 chars');
        if (!/-----BEGIN CERTIFICATE-----/.test(clientCertificatePem!)) return err(400, 'clientCertificatePem must contain a CERTIFICATE block');
        if (/-----BEGIN ENCRYPTED PRIVATE KEY-----/.test(clientCertificatePem!)) return err(400, 'private key must NOT be passphrase-encrypted');
        if (!/-----BEGIN (?:RSA |EC )?PRIVATE KEY-----/.test(clientCertificatePem!)) return err(400, 'must include an unencrypted PRIVATE KEY block');
      }
      // The Step-5 scope choice (wizard-v2 Round-3): optional; validated with the real DTO's RG grammar.
      const scopeRgRaw = b.scopeRg === undefined ? undefined : String(b.scopeRg).trim();
      if (scopeRgRaw !== undefined && scopeRgRaw !== '' && rgNameInvalid(scopeRgRaw)) {
        return err(400, 'scopeRg must be a valid Azure resource-group name');
      }
      const source: MockSpSource = hasCert ? 'sp-cert' : 'sp-secret';
      const id = nextId('acct');
      // DISCARD the secret/cert value (no secret in the browser store, §5.3). Keep only source + metadata.
      const acct: MockSpAccount = {
        id, name, subscriptionId, source, verified: false, secretExpiresAt: hasSecret ? secretExpiresAt! : null,
        scopeRg: scopeRgRaw || null, roleState: 'unknown', roleProbes: 0, roleOkAt: null, clientId,
      };
      spAccounts.push(acct);
      audit('account-connected', 'user:admin', `${source} · ${name}`, {});
      return { status: 201, body: spRow(acct) };
    }
    {
      // D5R/D6R: operator-declared grants (NetC/MonReader — not live-provable; honest "declared").
      const m = path.match(/^\/mt\/accounts\/([^/]+)\/declared-grant\/(network-contributor|monitoring-reader)$/);
      if (m && (method === 'POST' || method === 'DELETE')) {
        if (!can('accounts.manage', role)) return err(403, 'org-admin required');
        const acct = spAccounts.find((x) => x.id === m[1]);
        if (!acct) return err(404, 'account not found');
        const field = m[2] === 'network-contributor' ? 'declaredNetcAt' : 'declaredMonAt';
        acct[field] = method === 'POST' ? new Date().toISOString() : null;
        audit(method === 'POST' ? 'account-grant-declared' : 'account-grant-declared:cleared', 'user:admin', `${acct.name}: ${m[2]}`, {});
        return ok(spRow(acct));
      }
    }
    {
      // PERMISSIONS-AT-CONNECT §4: acknowledge/clear the unauthorized cost state (org-admin; unauthorized-only).
      const id = matchId(path, '/mt/accounts', '/cost-ack');
      if (id && (method === 'POST' || method === 'DELETE')) {
        if (!can('accounts.manage', role)) return err(403, 'org-admin required');
        const acct = spAccounts.find((a) => a.id === id);
        if (!acct) return err(404, 'account not found');
        if (method === 'POST' && acct.costState !== 'unauthorized') return err(400, 'only an unauthorized (subscription-type) cost state is acknowledgeable');
        acct.costAckAt = method === 'POST' ? new Date().toISOString() : null;
        audit(method === 'POST' ? 'account-cost-ack:set' : 'account-cost-ack:clear', 'user:admin', acct.name, {});
        return ok(spRow(acct));
      }
    }
    {
      const id = matchId(path, '/mt/accounts', '/recheck');
      if (id && method === 'POST') {
        if (!can('accounts.manage', role)) return err(403, 'org-admin required');
        // WIF rows (static demo ac1/ac2 + session-onboarded) are secret-less: a re-check just re-affirms the
        // row (the real API's recheck covers every account — the list's Verify button must not 404 on them).
        if (id === 'ac1') return ok({ id: 'ac1', cloud: 'azure', name: 'acme-prod', identity: identityForSource('wif'), health: 'healthy', healthDetail: 'Healthy', tier: 'power + wake', currentTier: 'activator', source: 'wif' });
        if (id === 'ac2') return ok({ id: 'ac2', cloud: 'azure', name: 'acme-eu', identity: identityForSource('wif'), health: 'degraded', healthDetail: 'Cost-reader missing', tier: 'read-only', currentTier: 'readonly', source: 'wif' });
        const onboarded = onboardedAccounts.find((a) => a.id === id);
        if (onboarded) return ok({ id: onboarded.id, cloud: onboarded.cloud, name: onboarded.name, identity: onboarded.identity, health: onboarded.health, healthDetail: onboarded.healthDetail, tier: onboarded.tier, currentTier: onboarded.grantedTier, source: 'wif' });
        const acct = spAccounts.find((a) => a.id === id);
        if (!acct) return err(404, 'account not found');
        // parity with the real sign-in gate: an EXPIRED secret cannot acquire a token — the probe fails
        // honestly and role/cost markers are NOT stamped (real: res.ok=false → fields absent from the $set).
        const secretExpired = acct.secretExpiresAt != null && new Date(acct.secretExpiresAt).getTime() <= Date.now();
        if (secretExpired) {
          acct.verified = false;
          audit('account-recheck:failed', 'user:admin', acct.name, {});
          return ok(spRow(acct));
        }
        acct.verified = true; // MOCK simulates a successful live ARM token probe (real env with no `az` fails honestly)
        // Role-usable probe simulation (wizard-v2 Round-3): the FIRST probe after a connect/scope-change is blocked
        // (RBAC lag / grant not made yet — demos the amber auto-retry), the SECOND flips ok (the retry turns it green).
        if (acct.roleState !== 'ok') {
          acct.roleProbes += 1;
          if (acct.roleProbes >= 2) { acct.roleState = 'ok'; acct.roleOkAt = new Date().toISOString(); }
          else acct.roleState = 'blocked';
        }
        // parity with the real recheck (fresh probe): a TRANSIENT failure resolves on retry (the demo teaches
        // that retry works there); forbidden/unauthorized are STICKY — a retry can never grant a role or make
        // Cost Management accept a rejected subscription.
        if (acct.costState === 'ok' || acct.costState == null || acct.costState === 'unavailable') {
          acct.costState = 'ok';
          acct.costOkAt = new Date().toISOString();
        }
        // A5 parity: the monitoring probe runs on every live recheck — a never-probed or ok account proves the
        // Activity-Log read live (declared→proven upgrade); 'forbidden' stays sticky (a retry grants nothing).
        if (acct.monitoringState !== 'forbidden') {
          acct.monitoringState = 'ok';
          acct.monitoringOkAt = new Date().toISOString();
        }
        audit(`account-recheck:${acct.roleState === 'ok' ? 'ok' : 'role-blocked'}`, 'user:admin', acct.name, {});
        return ok(spRow(acct));
      }
    }
    {
      // GET /mt/accounts/:id/resource-groups — the Manage-screen RG picker's auto-populated source. POST-grant, the
      // vaulted SP lists its managed boxes → distinct RGs (+ counts). A NOT-yet-verified account simulates the SP still
      // lacking the role → a safe `forbidden` reason (matches the real safeAzureMessage category), NEVER a fake empty.
      const id = matchId(path, '/mt/accounts', '/resource-groups');
      if (id && method === 'GET') {
        if (!can('accounts.manage', role)) return err(403, 'org-admin required');
        const acct = spAccounts.find((a) => a.id === id);
        if (!acct) return err(404, 'account not found');
        if (!acct.verified) return ok({ resourceGroups: [], reason: 'The account lacks permission for this operation' });
        return ok({ resourceGroups: [
          { resourceGroup: 'fabrikam-nonprod', boxCount: 3 },
          { resourceGroup: 'spot-dev-boxes', boxCount: 5 },
        ], reason: null });
      }
    }
    {
      // PATCH /mt/accounts/:id — in-place EDIT / credential ROTATION (mirrors the real UpdateMtAccountDto + service
      // guards). Only the provided fields change; a credential/identity change resets `verified` (health → "run a
      // check"), exactly like the real backend resets the probe markers to `unchecked`. Secrets are DISCARDED (§5.3).
      const id = method === 'PATCH' ? matchId(path, '/mt/accounts') : null;
      if (id) {
        if (!can('accounts.manage', role)) return err(403, 'org-admin required');
        const acct = spAccounts.find((a) => a.id === id);
        if (!acct) return err(404, 'account not found'); // ac1/ac2 are static WIF rows; SP rows (incl. seeded ac3) are stateful
        const b = (body ?? {}) as Record<string, unknown>;
        if ('source' in b) return err(400, 'source is inferred from the credential field — do not send it');
        const provided = Object.keys(b).filter((k) => b[k] !== undefined);
        if (provided.length === 0) return err(400, 'nothing to update — provide at least one field');
        const name = b.name === undefined ? undefined : String(b.name).trim();
        const subscriptionId = b.subscriptionId === undefined ? undefined : String(b.subscriptionId).trim();
        const azureTenantId = b.azureTenantId === undefined ? undefined : String(b.azureTenantId).trim();
        const clientId = b.clientId === undefined ? undefined : String(b.clientId).trim();
        const clientSecret = b.clientSecret === undefined ? undefined : String(b.clientSecret);
        const clientCertificatePem = b.clientCertificatePem === undefined ? undefined : String(b.clientCertificatePem);
        const secretExpiresAt = b.secretExpiresAt === undefined ? undefined : String(b.secretExpiresAt);
        if (name !== undefined && (name.length < 1 || name.length > 80)) return err(400, 'name must be 1–80 chars');
        if (subscriptionId !== undefined && !AZURE_GUID.test(subscriptionId)) return err(400, 'subscriptionId must be a GUID');
        if (azureTenantId !== undefined && !AZURE_GUID.test(azureTenantId)) return err(400, 'azureTenantId must be a GUID');
        if (clientId !== undefined && !AZURE_GUID.test(clientId)) return err(400, 'clientId must be a GUID');
        const hasSecret = !!clientSecret;
        const hasCert = !!clientCertificatePem;
        if (hasSecret && hasCert) return err(400, 'provide at most one of clientSecret or clientCertificatePem');
        if (hasCert && secretExpiresAt !== undefined) return err(400, 'secretExpiresAt is not accepted with a certificate — its expiry is read from the PEM');
        if (hasSecret && !secretExpiresAt) return err(400, 'secretExpiresAt is required with a clientSecret'); // false-healthy guard
        if (!hasSecret && !hasCert && secretExpiresAt !== undefined && acct.source !== 'sp-secret') {
          return err(400, 'secretExpiresAt alone only corrects an sp-secret account');
        }
        if (secretExpiresAt !== undefined) {
          // Same ISO-strict + calendar round-trip + future-date parity as the POST handler (the real DTO/service guards).
          const isoDate = /^(\d{4}-\d{2}-\d{2})(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})?)?$/.exec(secretExpiresAt);
          let roundTrips = false;
          if (isoDate) {
            const d = new Date(`${isoDate[1]}T00:00:00.000Z`);
            roundTrips = !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === isoDate[1];
          }
          if (!roundTrips) return err(400, 'secretExpiresAt must be a valid ISO-8601 date');
          if (new Date(secretExpiresAt).getTime() <= Date.now()) return err(400, 'secretExpiresAt must be in the future');
        }
        if (hasCert) {
          if (clientCertificatePem!.length > 20000) return err(400, 'clientCertificatePem must be ≤20000 chars');
          if (!/-----BEGIN CERTIFICATE-----/.test(clientCertificatePem!)) return err(400, 'clientCertificatePem must contain a CERTIFICATE block');
          if (/-----BEGIN ENCRYPTED PRIVATE KEY-----/.test(clientCertificatePem!)) return err(400, 'private key must NOT be passphrase-encrypted');
          if (!/-----BEGIN (?:RSA |EC )?PRIVATE KEY-----/.test(clientCertificatePem!)) return err(400, 'must include an unencrypted PRIVATE KEY block');
        }
        // The Step-5 scope edit (string sets · null/'' clears back to subscription-wide) — real-DTO grammar parity.
        const scopeProvided = 'scopeRg' in b && b.scopeRg !== undefined;
        const scopeNext = scopeProvided ? (b.scopeRg === null ? null : String(b.scopeRg).trim() || null) : undefined;
        if (scopeNext !== undefined && scopeNext !== null && rgNameInvalid(scopeNext)) {
          return err(400, 'scopeRg must be a valid Azure resource-group name');
        }
        // apply — the mock stores only non-secret metadata (the secret/cert VALUE is discarded, §5.3)
        if (name !== undefined) acct.name = name;
        if (subscriptionId !== undefined) acct.subscriptionId = subscriptionId;
        if (hasSecret) { acct.source = 'sp-secret'; acct.secretExpiresAt = secretExpiresAt!; }
        if (hasCert) { acct.source = 'sp-cert'; acct.secretExpiresAt = null; } // the real reads it from the PEM; the mock has no parser
        if (!hasSecret && !hasCert && secretExpiresAt !== undefined) acct.secretExpiresAt = secretExpiresAt;
        if (scopeNext !== undefined) acct.scopeRg = scopeNext;
        if (clientId !== undefined) acct.clientId = clientId;
        const authChanged = hasSecret || hasCert || subscriptionId !== undefined || azureTenantId !== undefined || clientId !== undefined;
        if (authChanged) acct.verified = false; // honest reset — re-verify sign-in after fixing (real: health → unchecked)
        // A5 parity: a NEW principal voids the monitoring proof too (real: lastMonitoring* nulled on authChanged)
        if (authChanged) { acct.monitoringState = null; acct.monitoringOkAt = null; }
        // parity with the real update(): ONLY an auth-identity change invalidates the COST markers
        // (scope-only edits keep them — billed-cost access is subscription-level; name edits keep everything)
        if (authChanged) { acct.costState = null; acct.costOkAt = null; }
        // A scope or identity change resets the ROLE markers too (real: lastRole* → null) — the old probe proved the OLD scope.
        if (authChanged || scopeNext !== undefined) { acct.roleState = 'unknown'; acct.roleProbes = 0; acct.roleOkAt = null; }
        // field NAMES only, never values — a rotation is called out with the new method (parity with the real audit row)
        const changed = provided.map((k) => (k === 'clientSecret' || k === 'clientCertificatePem' ? `credential(${acct.source})` : k)).join(' · ');
        audit('account-updated', 'user:admin', `${acct.name}: ${changed}`, {});
        return ok(spRow(acct));
      }
    }
    {
      const id = method === 'DELETE' ? matchId(path, '/mt/accounts') : null;
      if (id) {
        if (!can('accounts.manage', role)) return err(403, 'org-admin required');
        const i = spAccounts.findIndex((a) => a.id === id);
        if (i < 0) return err(404, 'account not found');
        /**
         * PARITY with the real removal (2026-09-19): the account's box records go WITH it, and a box still being
         * created refuses the removal. Without this the mock would demo the opposite of the product — boxes that
         * outlive their account and keep counting toward the plan limit, which is exactly the defect fixed there.
         */
        const inFlight = db.vms.filter((v) => v.accountId === id && ['creating', 'create-timeout'].includes(String(v.powerState))).length;
        if (inFlight > 0) return err(409, `a box on this account is still being created (${inFlight}) — wait for it to finish, then remove the account`);
        const [removed] = spAccounts.splice(i, 1);
        const before = db.vms.length;
        // UI-F-013 parity: the removed boxes' wake addresses are released too, as the real removal does after commit
        const gone = new Set(db.vms.filter((v) => v.accountId === id).map((v) => String(v.azureId ?? v.id)));
        for (const list of [mockDomainBoxes, createdDomainBoxes]) for (let k = list.length - 1; k >= 0; k--) if (gone.has(list[k].boxAzureId)) list.splice(k, 1);
        db.vms = db.vms.filter((v) => v.accountId !== id);
        audit('account-removed', 'user:admin',
          `${removed.name} · ${before - db.vms.length} box record(s) removed (the VMs themselves are untouched in Azure)`, {});
        return { status: 204, body: null };
      }
    }

    // ── Proactive org alerts (GET /mt/alerts) — DERIVED live from the mock db.vms + the active scenario, mirroring
    // the REAL AlertsService/evaluateAlerts EXACTLY (§4.0 — the full feature surface, every category + severity
    // reachable, not a thin subset). Ordering + verdicts match the pure rules: budget:breach (critical) → worker:stalled
    // (critical) → per-VM DISTINCT spot signals, exactly ONE per VM, most-actionable first (quota > capacity > eviction).
    // The banner ranks by severity for display; here we emit in the rule engine's order so the mock reflects the API.
    // Any member may read (the org's OWN operational health — no role gate, like the real controller). ──
    if (path === '/mt/alerts' && method === 'GET') {
      const alerts: Array<Record<string, unknown>> = [];
      // Budget — only a COMPARABLE breach alerts (the real service alerts on BudgetService.over, never on an
      // estimate/cross-currency total). It reads the SAME org budget GET /mt/budget serves (`orgBudgetView`), so the
      // banner and the Cost page never disagree: `over-budget` is the comparable breach, `near-budget` the near limit.
      const ob = orgBudgetView(sc);
      const share = ob.target > 0 ? Math.round((ob.spent / ob.target) * 100) : 0;
      if (ob.comparable && ob.over) {
        alerts.push({ id: 'budget:breach', severity: 'critical', category: 'budget', title: 'Budget exceeded', detail: `Spend is ${share}% of the ${ob.target} ${ob.currency} target.` });
      } else if (ob.comparable && ob.nearLimit) {
        // Comparable spend OVER the warning threshold but not yet breached → budget:warn (the real evaluateAlerts'
        // nearLimit branch). Same warning severity/category the banner renders orange.
        alerts.push({ id: 'budget:warn', severity: 'warning', category: 'budget', title: 'Budget nearly spent', detail: `Spend is ${share}% of the ${ob.target} ${ob.currency} target.` });
      }
      // Worker stalled — fleet-wide critical (nothing is reconciling). The `error` scenario is the stalled loop.
      if (sc === 'error') {
        alerts.push({ id: 'worker:stalled', severity: 'critical', category: 'worker-stalled', title: 'Reconcile worker stalled', detail: 'The control loop is not progressing — power state may be drifting from intent.' });
      }
      // Per-VM spot signals — project the active scenario onto the fleet the SAME way /mt/vms does. `healthy` is
      // QUIET by design (the base data's recovering box is treated as recovered → no open eviction), so a healthy
      // fleet shows NO banner. capacity/quota force every spot box into that DISTINCT block; `error` (an incident)
      // keeps the base open eviction (vm2) so the info-severity eviction category is demoable during a stall.
      // Mirror the REAL MtAlertsService fleet derivation faithfully: (a) EXCLUDE quarantined VMs — a quarantined box
      // has left the org's live managed set, so the real filters !quarantinedAt and never alerts on it; (b) NEVER force
      // capacity/quota onto a VM already in a DISTINCT non-capacity block (spot_price_too_low / sku_region_unavailable) —
      // the real derives the verdict from lastStartError, so a price-too-low box (vm3) yields NO capacity/quota alert
      // (price ≠ capacity ≠ quota ≠ sku, DOMAIN §4). Budget-only scenarios keep the fleet quiet.
      const DISTINCT_NON_CAPACITY = new Set(['spot_price_too_low', 'sku_region_unavailable']);
      const live = db.vms.filter((v) => !v.quarantined);
      const forceable = (v: (typeof live)[number]): boolean => v.priority === 'spot' && !DISTINCT_NON_CAPACITY.has(v.lastStartError ?? '');
      const fleet =
        sc === 'empty' || sc === 'healthy' || sc === 'over-budget' || sc === 'near-budget' || sc === 'create-in-flight'
          ? []
          : sc === 'capacity'
            ? live.map((v) => (forceable(v) ? { ...v, capacityBlocked: true, quotaBlocked: false, evictedAt: null } : v))
            : sc === 'quota'
              ? live.map((v) => (forceable(v) ? { ...v, quotaBlocked: true, capacityBlocked: false, evictedAt: null } : v))
              : live; // `error` → base non-quarantined data (vm2 open eviction → info eviction alert alongside worker:stalled)
      for (const v of fleet) {
        // DISTINCT categories, exactly ONE per VM, most-actionable first (quota > capacity > eviction) — DOMAIN §4:
        // never collapse eviction ≠ capacity ≠ quota. Mirrors evaluateAlerts' per-VM branch verbatim.
        if (v.quotaBlocked) {
          alerts.push({ id: `quota:${v.id}`, severity: 'warning', category: 'quota', title: 'vCPU quota reached', detail: `${v.name} cannot start — the regional spot vCPU quota is exhausted. Request a quota increase or free capacity.`, vmId: v.id, vmName: v.name });
        } else if (v.capacityBlocked) {
          alerts.push({ id: `capacity:${v.id}`, severity: 'warning', category: 'capacity', title: 'Spot capacity unavailable', detail: `${v.name} cannot start — no spot capacity in its region/size. The worker keeps retrying; start it manually elsewhere if urgent.`, vmId: v.id, vmName: v.name });
        } else if (v.evictedAt) {
          alerts.push({ id: `eviction:${v.id}`, severity: 'info', category: 'eviction', title: 'Recently preempted', detail: `${v.name} was evicted by Azure (spot preemption); the worker is bringing it back.`, vmId: v.id, vmName: v.name });
        }
      }
      // notCovered — mirrors the REAL AlertsService disclosures verbatim (honest scope: no stored history, in-app only).
      return ok({
        asOf: new Date().toISOString(),
        alerts,
        notCovered: [
          'Alerts are derived live from current state — there is no stored alert history.',
          'External delivery (email/webhook) is not wired — these are in-app only.',
        ],
      });
    }

    // Shared UI contract fixtures. The mock toolbar labels all results as simulations.
    // 'aws-accounts' (scenarios.ts) lists two saved AWS connections for the merged Cloud accounts list (UI wave 7).
    // 'aws-machines' (UI wave 3) lists the same two connections and serves the reads below.
    if (path === '/mt/cloud-connections' && method === 'GET') return ok(getScenario() === 'aws-accounts' || getScenario() === 'aws-machines' ? mockAwsAccounts() : []);
    // 'aws-machines': the per-connection reads of the merged Machines list and of an AWS VM detail. Every other scenario
    // leaves these routes to the default answer, as before. Same audience as the AWS machines (finops has none).
    const awsRead = /^\/mt\/cloud-connections\/([^/]+)\/(inventory|vm|power-pending|schedule)$/.exec(path);
    if (awsRead && method === 'GET' && getScenario() === 'aws-machines') {
      if (role === 'finops') return err(403, 'forbidden');
      const conn = mockAwsAccounts().find((c) => c.id === awsRead[1]);
      if (!conn) return err(404, 'cloud connection not found');
      return mockAwsMachineRead(conn, awsRead[2], query.get('resourceId'));
    }
    if (path === '/mt/cloud-connections/readiness' && method === 'GET') return ok({ aws:{configured:false,reason:'vendor-unconfigured'},gcp:{configured:false,reason:'issuer-unconfigured'} });
    if (path.startsWith('/mt/express')) {
      if (!can('accounts.manage',role)) return err(403,'org-admin required');
      if (path === '/mt/express/availability' && method === 'GET') return ok({ready:true,reason:'ready'});
      if (path === '/mt/express/directories' && method === 'GET') return ok([]);
      if (path === '/mt/express' && method === 'GET') return ok(Object.values(mockExpressAttempts).map(expressAttemptView));
      if (path === '/mt/express/start' && method === 'POST') {
        // R10W-B2: the request check first (StartDto), then the controller's own rules, then the service — the API's order.
        { const invalid = validateDto(body, EXPRESS_DTO.start); if (invalid) return invalid; }
        const input = (body ?? {}) as {accountId?:string;name?:string;interactiveConnection?:string;tenantId?:string|null};
        if ([input.accountId, input.name, input.interactiveConnection].filter((v) => v !== undefined).length !== 1) return err(400,'Select exactly one existing account, name, or Microsoft connection');
        if (input.interactiveConnection && input.tenantId !== undefined) return err(400,'A Microsoft connection already identifies its Azure directory');
        // R11W-1: the controller's last check (express-connect.controller.ts start): the one field given must name
        // something — a null or empty value passes the request check (@IsOptional skips null) and stops here.
        if (!input.interactiveConnection && !input.accountId && !input.name) return err(400,'give either an accountId, or a name for the new account');
        // R12W-1 — the service's own checks (express-connect.service.ts start), in its order: the Microsoft connection,
        // the saved account, the directory, and only then the name preflight.
        const source = input.interactiveConnection ? interactiveConnections().find(item=>item.id===input.interactiveConnection) : undefined;
        if (input.interactiveConnection && !source) return {status:403,body:{code:'azure-connection-unavailable',message:'Reconnect Microsoft for this session and workspace'}};
        if (source && (!source.name || !source.scope)) return err(400,'Choose and save the connection name and Azure resource scope first');
        const existing = input.accountId ? expressRows().find(item=>item.id===input.accountId) : undefined;
        // An account of another route exists but has no express identity to re-authorize (the API's bind check, 409).
        if (input.accountId && !existing && mockAccountRows(sc).some((row) => row.id === input.accountId)) return err(409,'Only the saved Express application identity can be reauthorized. Open the matching connection or create a separate connection.');
        if (input.accountId && !existing) return err(404,'no such account');
        const directory = mockStartDirectory(input.tenantId, existing?.azureTenantId ?? source?.tenantId);
        if (typeof directory !== 'string') return directory;
        const name = existing?.name ?? source?.name ?? input.name ?? '';
        const selectedScope = existing ? `/subscriptions/${existing.subscriptionId}${existing.scopeRg?`/resourceGroups/${existing.scopeRg}`:''}`
          : source?.scope ? `/subscriptions/${source.scope.subscriptionId}${source.scope.resourceGroup?`/resourceGroups/${source.scope.resourceGroup}`:''}` : undefined;
        // The API's start-time preflight (R7W-B1): a named connection is checked by name; one bridged from a Microsoft
        // session by name and then by its saved scope. A re-authorization (accountId) is not checked here.
        if (!existing) { const refused = newConnectionConflict(name, source?.scope ? { tenantId: directory, scope: selectedScope } : null); if (refused) return refused; }
        const id = nextId('ea'), now = new Date().toISOString();
        // The fixture starts AFTER simulated authorization; it never invents a real provider login/link.
        const attempt: ExpressConnectAttemptV1 = {v:2,attemptId:id,orgId:'org-mock',accountId:existing?.id??'',pendingAccount:existing?null:{name},
          state:'granting',pendingExchange:null,failureReason:null,handoffId:null,evidence:null,
          consentedTenantId:directory,
          startedAt:now,updatedAt:now,...(selectedScope?{suggestedScope:selectedScope}:{})};
        // The fixture starts AFTER simulated authorization: it holds its Microsoft authorization. 201: the API's
        // @HttpCode(CREATED) on start.
        mockExpressAttempts[id]=attempt;setMockAttemptFacts(id,{azureToken:true});return { status: 201, body: expressAttemptView(attempt) };
      }
      const found = /^\/mt\/express\/([^/]+)(?:\/(discover|scope|grant|handoff|abandon|resume-setup|reauthorize))?$/.exec(path);
      if (found) {
        const attempt = mockExpressAttempts[found[1]], action=found[2];
        if (method==='POST') {
          const dto = action==='discover' ? EXPRESS_DTO.discover : action==='scope' ? EXPRESS_DTO.chooseScope : action==='grant' ? EXPRESS_DTO.grant : action==='abandon' ? EXPRESS_DTO.abandon : null;
          const invalid = dto ? validateDto(body, dto) : null; if (invalid) return invalid;
        }
        if (!attempt) return err(404,'no such attempt');
        if (!action && method==='GET') return ok(expressAttemptView(attempt));
        if (method!=='POST') return err(405,'method not supported');
        const input=(body??{}) as {subscriptionId?:string;scope?:string;previewDigest?:string};
        // GRANT-1: the same refusals, status codes and preview shape as the API (express-connect.service.ts).
        const original=attempt.accountId?expressRows().find(item=>item.id===attempt.accountId):undefined;
        // "An earlier role still grants …" is shown only when this target already holds the older (v1) roles.
        const previewFor=(subscriptionId:string,scope:string)=>mockPreviewV3({tenantId:attempt.consentedTenantId!,clientId:mockExpressClient,subscriptionId,scope,
          connectedBefore:!!original&&(original.expressManifestVersion??1)<2});
        if (action==='resume-setup') return resumeMockExpressSetup(mockExpressAttempts,attempt.attemptId,nextId('ea'));
        if (action==='reauthorize') return reauthorizeMockExpressSetup(attempt);
        if (action==='handoff') return handoffMockExpressSetup(attempt);
        if (action==='discover') {
          // R8W-B1: the API's checks come BEFORE the snapshot is replaced (a refused discovery leaves the review as it was).
          { const refused=discoverRefusal(attempt,input.subscriptionId); if(refused)return refused; }
          if (attempt.handoffId) return err(400,DISCOVERY_REFUSED); // the administrator on the private link is working
          { const refused=discoverSubscriptionRefusal(input.subscriptionId,[mockAzureSubscription,...(original?[original.subscriptionId]:[])]); if(refused)return refused; }
          const subscriptionId=input.subscriptionId||original?.subscriptionId||mockAzureSubscription;
          // The groups listed are the ones in THIS subscription: the saved account's own group only on its own subscription.
          const groups=[...new Set(['rg-dev','rg-test',...(original?.scopeRg&&original.subscriptionId===subscriptionId?[original.scopeRg]:[])])];
          mockExpressDiscovery[attempt.attemptId]={subscriptionId,groups};attempt.preview=null;attempt.scope=null;
          return ok({v:1,subscriptionId,subscriptions:[{subscriptionId,displayName:'Pay-as-you-go (mock)'}],visibleResourceGroups:groups,...mockProviderAdvisory(sc),observedAt:new Date().toISOString()});
        }
        // A re-authorization keeps the saved account's exact scope (the API's requireBoundAccount, 409) — checked on the
        // scope choice and again at grant time, so an account can never be granted a scope it is not bound to.
        const boundRefusal=(scope:string|null|undefined)=>attempt.accountId&&scope!=null&&(!original||boundScopeOf(original).toLowerCase()!==scope.toLowerCase())?err(409,BOUND_REFUSAL):null;
        if(action==='scope') {
          { const refused=boundRefusal(input.scope); if(refused)return refused; }
          const snapshot=mockExpressDiscovery[attempt.attemptId];
          if(attempt.state!=='granting'||attempt.operation||attempt.handoffId||!snapshot||!input.scope)return err(400,CHOOSE_FRESH_SCOPE);
          const subscriptionId=snapshot.subscriptionId;
          const parsed=/^\/subscriptions\/([^/]+)(?:\/resourceGroups\/([^/]+))?$/.exec(input.scope);
          // Only a group the CURRENT snapshot listed (the API's doc.discovery.visibleResourceGroups).
          if(!parsed||parsed[1]!==subscriptionId||(parsed[2]&&!snapshot.groups.includes(parsed[2])))return err(400,CHOOSE_FRESH_SCOPE);
          // Owner answer SCOPE=RG: refused before any preview exists, exactly as the API refuses it.
          if(!parsed[2])return err(400,SCOPE_REFUSED);
          attempt.scope=input.scope;attempt.preview=previewFor(subscriptionId,input.scope);
        } else if(action==='grant') {
          if(attempt.state==='granted')return ok(expressAttemptView(attempt)); // the API answers a repeated grant with the saved result
          const refusal=previewRefusal(attempt.preview,input.previewDigest,attempt.scope,scope=>previewFor(scope.split('/')[2],scope));
          if(refusal)return err(400,refusal);
          { const refused=boundRefusal(attempt.scope??'')??grantConflict(attempt); if(refused)return refused; }
          if(!mockGrantClaimable(attempt))return err(400,GRANT_NOT_READY);
          runMockExpressGrant(attempt);
        } else if(action==='abandon') return ok(expressAttemptView(cancelMockExpressSetup(attempt)));
        attempt.updatedAt=new Date().toISOString();return ok(expressAttemptView(attempt));
      }
      return err(404,'Express operation is not simulated');
    }

    // ── M7 onboarding wizard routes (org-admin; the cloud APPLY is ⛔ GATE-D — `complete` SIMULATES only) ──
    if (path === '/mt/onboarding/binds' && method === 'POST') {
      if (!can('accounts.manage', role)) return err(403, 'org-admin required to connect an account');
      const b = (body ?? {}) as { provider?: string; requestedTier?: string; expectedAccount?: Record<string, string> };
      const provider = b.provider as MockProvider;
      const tier = b.requestedTier as MockTier;
      if (!['azure', 'aws', 'gcp'].includes(provider)) return err(400, 'invalid provider');
      if (!TIER_ORDER.includes(tier)) return err(400, 'invalid tier');
      // Azure REQUIRES a GUID tenant id pinned into the bind (the A4 consent-callback tenant check — design §3.1/A4;
      // parity with the real service isAzureGuid guard). A missing/malformed tenant → 400, no bind. (AZURE_GUID is the
      // shared module-level grammar.)
      if (provider === 'azure' && !AZURE_GUID.test(b.expectedAccount?.azureTenantId ?? '')) return err(400, 'azureTenantId is required + must be a GUID for an Azure bind');
      const bindId = nextId('bind');
      const bind: MockBind = { bindId, provider, requestedTier: tier, expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(), expectedAccount: b.expectedAccount ?? {}, state: 'pending', createdAt: new Date().toISOString() };
      onboardingBinds.set(bindId, bind);
      audit('onboarding-bind-created', 'user:admin', `${provider} · ${tier}`, {});
      const material =
        provider === 'aws' ? { provider, externalId: `xid-${bindId}-${Math.random().toString(36).slice(2, 10)}` }
          : provider === 'gcp' ? { provider, stsAudience: `//iam.googleapis.com/projects/_/locations/global/workloadIdentityPools/spot/providers/${bindId}`, oidcAudience: `spot:org:${bindId}` }
            : { provider, entraConsentUrl: `https://login.microsoftonline.com/${b.expectedAccount?.azureTenantId}/adminconsent?client_id=spot&state=${bindId}`, stateNonce: bindId };
      return { status: 201, body: { v: 1, bindId, provider, requestedTier: tier, state: 'pending', expiresAt: bind.expiresAt, bind: material } };
    }
    {
      const bindId = matchId(path, '/mt/onboarding/binds', '/plan');
      if (bindId && method === 'GET') {
        const bind = onboardingBinds.get(bindId);
        if (!bind) return err(404, 'bind_not_found');
        return ok(dryRunPlan(bind.provider, bind.requestedTier));
      }
    }
    {
      const bindId = matchId(path, '/mt/onboarding/binds', '/complete');
      if (bindId && method === 'POST') {
        if (!can('accounts.manage', role)) return err(403, 'org-admin required');
        const bind = onboardingBinds.get(bindId);
        if (!bind) return err(404, 'bind_not_found');
        if (bind.state === 'verified') return err(409, 'bind already completed');
        if (new Date(bind.expiresAt).getTime() < Date.now()) return err(409, 'bind expired');
        // Provider-mix guard (A13): EXACTLY ONE arm, matching bind.provider, else 422 before any registration.
        const cb = (body ?? {}) as { aws?: { assumeRoleArn?: string }; gcp?: { wifProvider?: string; serviceAccountEmail?: string }; azure?: unknown };
        const arms = (['aws', 'gcp', 'azure'] as const).filter((k) => cb[k] !== undefined);
        if (arms.length !== 1 || arms[0] !== bind.provider) return err(422, 'the completion body must carry exactly one arm matching the bind provider');
        // Azure has NO completion body — it completes via the Entra admin-consent callback (a live SP provision =
        // GATE-D, owner-run). Accepting `{azure:{}}` here would bypass every A4 consent check (parity with the real
        // mt-onboarding.service, which throws consent_state_invalid). The wizard never reaches here for Azure.
        if (bind.provider === 'azure') return err(422, 'azure completes via the admin-consent callback (GATE-D), not the complete body');
        // A3 account-match: the completed identity MUST belong to the account the bind was created for (cross-account
        // confused-deputy guard — mirrors the real service ARN/SA project check).
        // GRAMMAR PARITY with the real id-grammar.ts (isAwsRoleArn / isGcpWifProvider / isGcpSaEmail) — the mock must
        // REJECT exactly what the real `complete` rejects, else a malformed value passes the mock but breaks the real
        // API on the seam swap (codex F1/F6: the GCP wifProvider grammar was previously NOT checked here at all).
        const AWS_ROLE_ARN = /^arn:aws:iam::\d{12}:role\/[A-Za-z0-9+=,.@_/-]{1,128}$/;
        const GCP_WIF_PROVIDER = /^\/\/iam\.googleapis\.com\/projects\/\d{1,20}\/locations\/global\/workloadIdentityPools\/[a-z0-9-]{1,64}\/providers\/[a-z0-9-]{1,64}$/;
        const GCP_SA_EMAIL = /^[a-z0-9-]{1,64}@[a-z0-9.-]{1,128}\.(iam\.)?gserviceaccount\.com$/;
        if (bind.provider === 'aws') {
          const arn = cb.aws?.assumeRoleArn ?? '';
          if (!AWS_ROLE_ARN.test(arn)) return err(422, 'bad assumeRoleArn');
          const m = /^arn:aws:iam::(\d{12}):role\//.exec(arn);
          if (m && bind.expectedAccount.awsAccountId && bind.expectedAccount.awsAccountId !== m[1]) return err(422, 'completed role account ≠ bound expected account');
        }
        if (bind.provider === 'gcp') {
          const wif = cb.gcp?.wifProvider ?? '';
          const sa = cb.gcp?.serviceAccountEmail ?? '';
          if (!GCP_WIF_PROVIDER.test(wif)) return err(422, 'bad gcp wifProvider');
          if (!GCP_SA_EMAIL.test(sa)) return err(422, 'bad gcp serviceAccountEmail');
          const saProject = /@([^.]+)\.iam\.gserviceaccount\.com$/.exec(sa)?.[1];
          if (bind.expectedAccount.gcpProjectId && saProject && bind.expectedAccount.gcpProjectId !== saProject) return err(422, 'completed SA project ≠ bound expected project');
        }
        // SIMULATED apply: the customer applied the IaC out-of-band; we register the resulting secret-less identity.
        // The cloud probe is a MOCKED seam (the real backend's CloudProbePort is GATE-D, mocked) — NO live cloud call.
        // `error` scenario → a PARTIAL install: registers `needs-attention` AT THE REQUESTED TIER, capability flags
        // for the ungranted tier stay FALSE (NO silent downgrade — design §6 / real mt-onboarding.service complete).
        const partial = sc === 'error';
        const grantedTier: MockTier = bind.requestedTier; // never downgraded — the requested tier is what's registered
        const accountState: 'verified' | 'needs-attention' = partial ? 'needs-attention' : 'verified';
        const flags = effectiveCapFlags(grantedTier, accountState); // ungranted-tier flags FALSE until verified/accepted
        const acctId = nextId('ac');
        const name = bind.expectedAccount.subscriptionId || bind.expectedAccount.awsAccountId || bind.expectedAccount.gcpProjectId || `${bind.provider}-acct`;
        const row: MockOnboarded = {
          id: acctId, cloud: bind.provider, name: String(name), identity: IDENTITY_FOR[bind.provider],
          health: partial ? 'degraded' : 'healthy', healthDetail: partial ? 'Partial install — re-apply or accept the granted tier' : 'Healthy',
          tier: tierLabel(grantedTier), grantedTier, capabilityFlags: flags, accountState,
        };
        onboardedAccounts.push(row);
        bind.state = partial ? 'needs-attention' : 'verified';
        audit('onboarding-installed', 'user:admin', `${bind.provider} ${row.name}`, { accountId: acctId });
        audit(`onboarding-permission-check:${partial ? 'insufficient' : 'ok'}`, 'user:admin', acctId, { accountId: acctId });
        if (!partial) audit('onboarding-verified', 'user:admin', `granted ${grantedTier}`, { accountId: acctId });
        else audit('onboarding-needs-attention', 'user:admin', acctId, { accountId: acctId });
        // push a notification (the side-effect engine: notify center reacts to the stream)
        window.dispatchEvent(new CustomEvent('mock:notify', { detail: { action: 'connect account', detail: `${row.name} · ${tierLabel(grantedTier)}` } }));
        return ok({
          v: 1, accountId: acctId, provider: bind.provider, source: 'wif', grantedTier, accountState,
          capabilityFlags: flags,
          permissionCheck: partial
            ? { status: 'insufficient', missing: tierIncludes(bind.requestedTier, 'power') ? ['StartInstances/start-action'] : ['CostManagement/query/read'], excess: [] }
            : { status: 'ok', missing: [], excess: [] },
          warnings: [],
        });
      }
    }
    {
      const id = matchId(path, '/mt/onboarding/accounts', '/permission-check');
      if (id && method === 'POST') {
        if (!can('accounts.manage', role) && role !== 'operator') return err(403, 'forbidden'); // admin OR operator (matches controller @OrgRoles)
        const acct = onboardedAccounts.find((a) => a.id === id);
        if (!acct) return err(404, 'not_found');
        return ok(acct.accountState === 'needs-attention'
          ? { status: 'insufficient', missing: ['StartInstances/start-action'], excess: [] }
          : { status: 'ok', missing: [], excess: [] });
      }
    }
    {
      const id = matchId(path, '/mt/onboarding/accounts', '/grant');
      if (id && method === 'POST') {
        if (!can('accounts.manage', role)) return err(403, 'org-admin required to change the tier');
        const acct = onboardedAccounts.find((a) => a.id === id);
        if (!acct) return err(404, 'not_found');
        const toTier = (body as { tier?: string })?.tier as MockTier;
        if (!TIER_ORDER.includes(toTier)) return err(422, 'invalid tier');
        const fromTier = acct.grantedTier;
        // Re-probe semantics (real mt-onboarding.service.grant §6): the granted tier does NOT advance until the perms
        // are confirmed. In the `error` scenario the probe stays insufficient → an ADVANCING grant lands
        // needs-attention (no false promotion); a same-tier accept of an already-granted tier confirms it (ok).
        const verified = sc !== 'error' || !tierIncludes(toTier, 'power');
        const effectiveTier = verified ? toTier : fromTier;
        const advanced = effectiveTier !== fromTier;
        const accountState: 'verified' | 'needs-attention' = verified ? 'verified' : advanced ? 'needs-attention' : acct.accountState;
        acct.grantedTier = effectiveTier;
        acct.capabilityFlags = effectiveCapFlags(effectiveTier, accountState);
        acct.tier = tierLabel(effectiveTier);
        acct.accountState = accountState;
        acct.health = accountState === 'verified' ? 'healthy' : 'degraded';
        acct.healthDetail = accountState === 'verified' ? 'Healthy' : 'Partial install — re-apply or accept the granted tier';
        audit(`onboarding-grant-changed:${effectiveTier}`, 'user:admin', `${fromTier} → ${effectiveTier}`, { accountId: id });
        return ok({ v: 1, accountId: id, provider: acct.cloud, source: 'wif', grantedTier: effectiveTier, accountState, capabilityFlags: effectiveCapFlags(effectiveTier, accountState), permissionCheck: verified ? { status: 'ok', missing: [], excess: [] } : { status: 'insufficient', missing: ['StartInstances/start-action'], excess: [] }, warnings: [] });
      }
    }
    {
      const id = matchId(path, '/mt/onboarding/accounts', '/offboard');
      if (id && method === 'POST') {
        if (!can('accounts.manage', role)) return err(403, 'org-admin required');
        const i = onboardedAccounts.findIndex((a) => a.id === id);
        if (i < 0) return err(404, 'not_found');
        const [removed] = onboardedAccounts.splice(i, 1);
        audit('onboarding-revoked', 'user:admin', `${removed.name} — vendor use stopped; customer deletes the role to fully revoke`, { accountId: id });
        return ok({ v: 1, uninstallTemplateRef: `signed://iac/${removed.cloud}/uninstall/v1`, state: 'revoked' });
      }
    }
    // POST /mt/cost/estimate — pre-create monthly estimate for a box still being configured (no vmId). Mirrors the
    // real cost-honesty: running (compute+disk+IP, 730h) vs the idle floor (disk+IP, 24/7 — asleep is NOT free). The
    // 'error' scenario degrades to status 'partial' (both null) — a box we KNOW bills but can't price this pass, so the
    // honest "—, never $0" state is demoable. RBAC = finance.view. Illustrative rates — the real server reads live Azure.
    if (path === '/mt/cost/estimate' && method === 'POST') {
      if (!can('finance.view', role)) return err(403, 'forbidden');
      const b = (body ?? {}) as Partial<CostEstimateRequestV1>;
      // whitelist/bounds/integer parity with the real CostEstimateDto — a malformed config is a 400, never a silent quote
      if (!CREATE_BOX_REGIONS.includes(b.region as never)) return err(400, 'region must be one of the spot whitelist');
      if (!CREATE_BOX_SIZES.includes(b.size as never)) return err(400, 'size must be one of the spot-capable whitelist');
      if (typeof b.osDiskGb !== 'number' || !Number.isInteger(b.osDiskGb) || b.osDiskGb < OS_DISK_GB.min || b.osDiskGb > OS_DISK_GB.max) return err(400, `osDiskGb must be an integer ${OS_DISK_GB.min}–${OS_DISK_GB.max}`);
      const dGb = b.dataDiskGb;
      if (typeof dGb !== 'number' || !Number.isInteger(dGb) || !(dGb === DATA_DISK_GB.none || (dGb >= DATA_DISK_GB.min && dGb <= DATA_DISK_GB.max))) return err(400, `dataDiskGb must be an integer 0 or ${DATA_DISK_GB.min}–${DATA_DISK_GB.max}`);
      if (typeof b.publicIp !== 'boolean') return err(400, 'publicIp must be a boolean');
      if (sc === 'error') {
        // parity with the REAL pre-create path: a box we KNOW bills disk+IP but can't price is 'partial' (both null),
        // NEVER 'unknown' (that would imply we don't even know it bills). Both figures null, never a fabricated $0.
        return ok({ runningMonthly: null, idleMonthly: null, currency: 'USD', status: 'partial', asOf: new Date().toISOString() });
      }
      const spec = (CREATE_BOX_SIZE_SPECS as Record<string, { vCpus: number }>)[b.size ?? ''];
      const vCpus = spec?.vCpus ?? 2;
      const osGb = b.osDiskGb;
      const dataGb = dGb;
      // The SAME illustrative rate GET /mt/cost/sizes quotes (~$0.043/vCPU-hr on-demand, spot ~0.21×), so the create
      // screen's size cards and its monthly summary never show two different hourly rates for one size.
      const r3 = (n: number) => Math.round(n * 1000) / 1000;
      const onDemandPerHr = r3(vCpus * 0.043);
      const computePerHr = b.priority === 'on-demand' ? onDemandPerHr : r3(onDemandPerHr * 0.21);
      const diskPerHr = ((osGb + dataGb) * 0.135) / 730; // Premium SSD ~ $0.135/GiB-month, prorated to $/hr
      const ipPerHr = b.publicIp === false ? 0 : 0.005; // a static public IP bills 24/7
      const idlePerHr = diskPerHr + ipPerHr;
      const round2 = (n: number) => Math.round(n * 100) / 100;
      return ok({
        runningMonthly: round2((computePerHr + idlePerHr) * 730),
        idleMonthly: round2(idlePerHr * 730),
        currency: 'USD', status: 'ok', asOf: new Date().toISOString(),
      });
    }
    /**
     * POST /v1/mt/observability/export — PARITY with the real audited cost egress (D13 group D, 2026-09-19).
     *
     * Two behaviours are reproduced ON PURPOSE rather than simplified away, because they are the ones the screen
     * has to handle and a mock that always succeeds would hide both:
     *  · the ROLE gate — money-viewers only, the same set the real `@OrgRoles` enforces;
     *  · the MONTH-TO-DATE refusal — a cost export whose range is not the current MTD window is refused, because
     *    the figures behind it are month-to-date and honouring another range would mislabel them (DOMAIN §3).
     * The CSV is produced by the same shape the real serializer emits, including the leading apostrophe that
     * defuses a formula-injection cell — a mock without it would make the hardening look unnecessary.
     */
    if (path === '/v1/mt/observability/export' && method === 'POST') {
      if (!can('finance.view', role)) return err(403, 'forbidden');
      const b = (body ?? {}) as { kind?: string; format?: string; from?: string; to?: string };
      if (b.kind !== 'cost') return err(400, 'only the cost export is mocked');
      const now = new Date();
      const monthStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
      const todayStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
      const nextMonth = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);
      const from = Date.parse(b.from ?? '');
      const to = Date.parse(b.to ?? '');
      if (!(from === monthStart && to >= todayStart && to < nextMonth)) {
        return err(400, 'cost export is month-to-date only — the requested range is not the current MTD window');
      }
      const rows = db.vms.map((v) => ({ orgId: 'o1', boxAzureId: v.azureId, name: v.name, project: v.project ?? '', monthToDateUsd: 42.5 }));
      if (b.format === 'json') {
        return ok({ v: 1, rows, generatedAt: now.toISOString(), range: { from: b.from, to: b.to }, nextCursor: null }, { 'X-Row-Count': String(rows.length) });
      }
      const esc = (x: string) => (/^[=+\-@]/.test(x) ? `'${x}` : x); // the real serializer's formula-injection guard
      const csv = ['orgId,boxAzureId,name,project,monthToDateUsd']
        .concat(rows.map((r) => [r.orgId, r.boxAzureId, esc(r.name), esc(r.project), String(r.monthToDateUsd)].join(',')))
        .join('\n');
      return { status: 200, body: csv, headers: { 'Content-Type': 'text/csv', 'X-Row-Count': String(rows.length) } };
    }

    /**
     * GET /mt/cost/forecast — PARITY with MtCostService.forecast (D13 group A, 2026-09-19; corrected 2026-09-22).
     *
     * This mock used to insist the scheduled projection come out BELOW the naive one, "because that contrast is the whole
     * point". That was the real service's error encoded as a demo requirement: spend so far already reflects the hours
     * boxes ran, so discounting compute by the schedule again counted it twice (domain adversarial pass DA1). Now the
     * same model as the server: compute counted FORWARD from each box's schedule (in its zone) or override, the rest at
     * this month's pace — and the projection may come out above OR below the pace. The assumptions carry the real
     * disclosure: on an estimate basis the figure omits network egress and snapshots (DOMAIN §3).
     */
    if (path === '/mt/cost/forecast' && method === 'GET') {
      if (!can('finance.view', role)) return err(403, 'forbidden');
      const spent = sc === 'over-budget' ? 2890 : 198; // the same month-to-date figure GET /mt/cost serves
      const now = new Date();
      const monthStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
      const monthEnd = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);
      const daysInMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0)).getUTCDate();
      // The server's basis rule: billed only once it covers a week (it lags ~2 days, unevenly — DA7); the mock's
      // headline says "MTD billed", so from then on the projection must say "from billed" too, never an estimate of it.
      const elapsedAll = Math.max(1 / 24, (now.getTime() - monthStart) / 86_400_000);
      const billedBasis = elapsedAll - 2 >= 7;
      const elapsed = billedBasis ? elapsedAll - 2 : elapsedAll;
      const remaining = Math.max(0, daysInMonth - elapsed);
      const naive = Math.round((spent + (spent / elapsed) * remaining) * 100) / 100;
      const computeShare = 0.6;
      // From where the basis stops (the server's cut-off — F8: this counted from "now" and dropped two days of compute
      // on the billed basis). A box with no known rate is NOT priced at $0 silently: it is left out and said.
      const cut = monthStart + elapsed * 86_400_000;
      let computeAhead = 0;
      let unpriced = 0;
      for (const v of db.vms) {
        if (v.quarantined) continue;
        const rate = computeRateFor(v);
        const sched = scheduleFor(v.id);
        let hours = 0;
        for (let t = cut; t < monthEnd; t += 3_600_000) {
          const held = overrideInEffect(v, t); // a bounded birth override stops counting at its first close (OVERRIDE=NONE)
          const on = held === 'run' || (held !== 'stop' && scheduleOpenNow(sched, new Date(t)));
          if (on) hours += Math.min(1, (monthEnd - t) / 3_600_000);
        }
        if (rate == null) { if (hours > 0) unpriced++; continue; }
        computeAhead += rate * hours;
      }
      const projected = Math.round((spent + (spent / elapsed) * (1 - computeShare) * remaining + computeAhead) * 100) / 100;
      return ok({
        spentSoFar: spent, projectedTotal: projected, naiveProjection: naive, currency: 'USD',
        basis: billedBasis ? 'billed' : 'estimate', scheduleAware: true, asOf: now.toISOString(),
        assumptions: [
          'boxes whose power this product controls run exactly when their schedule or override says — the figure can be off EITHER way: capacity, eviction and idle sleep keep a box down for less; a start made outside this product runs for more',
          'no rate change',
          `compute ≈ ${Math.round(computeShare * 100)}% of spend so far; disk and public IP continue at each box's own pace since it was created${billedBasis ? "; what the estimate does not measure or attribute to a box continues at this month's pace" : ''}`,
          billedBasis
            ? `from MTD billed, which lags ~2 days — so over the ${elapsed.toFixed(1)} of ${daysInMonth} days it covers`
            : `from MTD estimate over ${elapsed.toFixed(1)} of ${daysInMonth} days`,
          billedBasis
            ? 'billed covers only the resources this product manages, not the whole subscription invoice'
            : 'the estimate covers compute + disk + public IP — network egress and snapshots are NOT measured',
          ...(unpriced > 0 ? [`${unpriced} box${unpriced === 1 ? ' has' : 'es have'} no known rate — their remaining running hours are not in the projection`] : []),
        ],
      });
    }

    if (path === '/mt/cost' && method === 'GET') {
      if (!can('finance.view', role)) return err(403, 'forbidden'); // admin/finops/auditor (matches nav)
      return ok({
        // The default figures tell the approved Overview mock's story (UI redesign wave 2): ~$198 billed so far, ~$95 saved.
        mtdBilledUsd: sc === 'over-budget' ? 2890 : 198, mtdBilledIsEstimate: false, savedUsd: sc === 'over-budget' ? 612 : 95, idlePerMonthUsd: 43, currency: 'USD',
        note: 'Billed lags ~2d — recent days show a gap, never $0. Idle = disk + public IP (compute off), not free.',
      });
    }
    // GET /mt/cost/detail — the per-box month-to-date breakdown (CostSummary), the SAME shape and rules as the real
    // mt-cost.service computeForVm: compute = rate × running hours (null when the size has no known rate — never $0);
    // disk + public IP prorated by the elapsed month from the SAME monthly figures as `IDLE_RATE_PER_HR` ($3.40 disk +
    // $0.62 IP), so the box screen's hourly rate and its month-to-date figure agree; liveEstimate = the KNOWN parts only.
    // A box that left management is counted until it was last seen. Billed = the /mt/cost figure ($198), so the two agree.
    // ONE per-box figure, shared by GET /mt/cost/detail and GET /mt/cost/:vmId, so the two can never disagree.
    const r2 = (n: number) => Math.round(n * 100) / 100;
    const costRowFor = (v: (typeof db.vms)[number], now: number) => {
      const start = new Date(now);
      const monthStart = Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), 1);
      const monthMs = Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1) - monthStart;
      const until = v.quarantined ? Math.max(monthStart, Math.min(now, Date.parse(v.lastSeenAt))) : now;
      const elapsedMs = Math.max(0, until - monthStart);
      const elapsedH = elapsedMs / 3_600_000;
      // demo running share of the month so far: a running box about half of it, a sleeping one a fifth
      const runningHours = r2(elapsedH * (v.powerState === 'running' ? 0.5 : 0.2));
      const rate = computeRateFor(v);
      const compute = rate === null ? null : r2(rate * runningHours);
      const disk = r2(3.4 * (elapsedMs / monthMs));
      const ip = r2(0.62 * (elapsedMs / monthMs));
      const known = ([['compute', compute], ['disk', disk], ['ip', ip]] as const).filter(([, n]) => n !== null);
      return {
        vmId: v.id, name: v.name, runningHours, ratePerHour: rate,
        computeEstimate: compute, diskEstimate: disk, ipEstimate: ip,
        liveEstimate: known.length ? r2(known.reduce((a, [, n]) => a + (n as number), 0)) : null,
        currency: 'USD', basis: known.map(([k]) => k).join('+') || 'none', storageSynced: true, storageIncomplete: false,
        ...(v.quarantined ? { leftManagementAt: new Date(until).toISOString() } : {}),
      };
    };
    if (path === '/mt/cost/detail' && method === 'GET') {
      if (!can('finance.view', role)) return err(403, 'forbidden'); // admin/finops/auditor (matches nav and the real route)
      const now = Date.now();
      const rows = db.vms.map(scenarioVm).map((v) => costRowFor(v, now));
      return ok({
        total: r2(rows.reduce((a, r) => a + (r.liveEstimate ?? 0), 0)), currency: 'USD', asOf: new Date(now).toISOString(),
        partial: rows.some((r) => r.computeEstimate === null), vms: rows,
        billed: sc === 'over-budget' ? 2890 : 198, billedCurrency: 'USD', billedPartial: false, billedReason: null,
        excludesIdleStorage: false, leftManagementCount: rows.filter((r) => r.leftManagementAt).length,
      });
    }
    // GET /mt/cost/sizes — C3 per-size SPOT + ON-DEMAND rate + 24/7 monthly (PAYG list, compute-only). Derived from the
    // SIZE_CATALOG so the mock never drifts from the real size set. Non-spot-capable sizes (B-series) return spot=null
    // (a `—`, never $0). A couple of sizes return spot=null too, to demo the honesty state the real Retail feed can hit.
    if (path === '/mt/cost/sizes' && method === 'GET') {
      if (!can('finance.view', role)) return err(403, 'forbidden');
      const region = query.get('region') ?? 'eastus';
      const r3 = (n: number) => Math.round(n * 1000) / 1000;
      const sizes = SIZE_CATALOG.map((c) => {
        const onDemandHourly = r3(c.vCpus * 0.043); // ~$0.043/vCPU-hr (D2as_v5 → $0.086, matches the real feed)
        // spot ~0.21× on-demand; unavailable for non-spot-capable AND (demo) the F-series → `—`, never $0
        const spotHourly = c.spotCapable && !c.size.startsWith('Standard_F') ? r3(onDemandHourly * 0.21) : null;
        return { size: c.size, region, currency: 'USD', spotHourly, onDemandHourly, onDemandMonthly247: Math.round(onDemandHourly * 730), basis: 'payg-list-compute-only' as const };
      });
      return ok({ v: 1, region, disclosure: 'PAYG list price, compute only — excludes disk, IP, reservations. An unknown rate shows —, never $0.', sizes });
    }
    // M16 — the LIVE VM-size catalog (Azure Resource SKUs, cached 1 day). Mock returns a REALISTIC cross-category set
    // (general/compute/memory/storage/GPU/HPC + a restricted example) so the explorer's grouping + filters demo fully.
    if (path === '/mt/cost/vm-sizes' && method === 'GET') {
      if (!can('finance.view', role)) return err(403, 'forbidden');
      const region = query.get('region') ?? 'eastus';
      // [name, vCpus, ramGiB, gpus, maxDataDisks, spotCapable, restricted]
      const raw: [string, number, number, number, number, boolean, boolean][] = [
        ['Standard_B2s', 2, 4, 0, 4, false, false], ['Standard_B4ms', 4, 16, 0, 8, false, false],
        ['Standard_D2as_v5', 2, 8, 0, 4, true, false], ['Standard_D4as_v5', 4, 16, 0, 8, true, false], ['Standard_D8as_v5', 8, 32, 0, 16, true, false],
        ['Standard_F2s_v2', 2, 4, 0, 4, true, false], ['Standard_F4s_v2', 4, 8, 0, 8, true, false], ['Standard_F8s_v2', 8, 16, 0, 16, true, false],
        ['Standard_E8s_v5', 8, 64, 0, 16, true, false], ['Standard_E16s_v5', 16, 128, 0, 32, true, false], ['Standard_M32ts', 32, 192, 0, 32, false, false],
        ['Standard_L8s_v3', 8, 64, 0, 16, true, false],
        ['Standard_NC4as_T4_v3', 4, 28, 1, 8, true, false], ['Standard_NC8as_T4_v3', 8, 56, 1, 16, true, false],
        ['Standard_ND96asr_v4', 96, 900, 8, 32, false, false], ['Standard_NV12ads_A10_v5', 12, 110, 1, 4, true, true],
        ['Standard_HB120rs_v3', 120, 456, 0, 8, false, false], ['Standard_DC2s_v3', 2, 8, 0, 4, false, false],
      ];
      const sizes = raw.map(([name, vCpus, ramGiB, gpus, maxDataDisks, spotCapable, restricted]) => ({
        name, category: vmSizeCategory(name), vCpus, ramGiB, gpus, maxDataDisks, spotCapable, restricted,
      }));
      return ok({ v: 1, region, source: 'azure-live', fetchedAt: new Date(Date.now() - 3 * 3600_000).toISOString(), note: '', sizes });
    }
    // M17 — the subscription's LIVE deployable regions (Azure has 60+; mock returns a realistic cross-geo subset).
    if (path === '/mt/cost/regions' && method === 'GET') {
      if (!can('finance.view', role)) return err(403, 'forbidden');
      const regions = [
        ['eastus', 'East US'], ['westeurope', 'West Europe'], ['eastus2', 'East US 2'], ['westus2', 'West US 2'], ['westus3', 'West US 3'],
        ['centralus', 'Central US'], ['southcentralus', 'South Central US'], ['canadacentral', 'Canada Central'],
        ['brazilsouth', 'Brazil South'], ['northeurope', 'North Europe'],
        ['uksouth', 'UK South'], ['francecentral', 'France Central'], ['germanywestcentral', 'Germany West Central'],
        ['swedencentral', 'Sweden Central'], ['switzerlandnorth', 'Switzerland North'], ['uaenorth', 'UAE North'],
        ['southafricanorth', 'South Africa North'], ['australiaeast', 'Australia East'], ['southeastasia', 'Southeast Asia'],
        ['eastasia', 'East Asia'], ['japaneast', 'Japan East'], ['koreacentral', 'Korea Central'], ['centralindia', 'Central India'],
      ].map(([name, displayName]) => ({
        name, displayName,
        // Synthetic metadata fixtures; the real API reads Azure metadata and never infers geography from a name.
        geographyGroup: ({ eastus: 'US', westeurope: 'Europe' } as Record<string, string>)[name] ?? null,
      }));
      return ok({ v: 1, source: 'azure-live', fetchedAt: new Date(Date.now() - 3 * 3600_000).toISOString(), note: '', regions });
    }
    // M16 — price for ONE selected size (mock actuals by category/vCPU). Non-spot sizes return spotHourly null.
    if (path === '/mt/cost/size-price' && method === 'GET') {
      if (!can('finance.view', role)) return err(403, 'forbidden');
      const q = query;
      const region = q.get('region') ?? 'eastus'; const size = q.get('size') ?? '';
      const cat = vmSizeCategory(size);
      const r3 = (n: number) => Math.round(n * 1000) / 1000;
      // a rough $/vCPU by category so GPU/memory read pricier than general — demoable, not real
      const perVcpu = cat === 'gpu' ? 0.55 : cat === 'memory-optimized' ? 0.07 : cat === 'hpc' ? 0.24 : 0.043;
      const vcpuGuess = Number(/(\d+)/.exec(size.replace(/_v\d+$/, ''))?.[1] ?? '2') || 2;
      const spotCapable = /Standard_(D|F|E|L|NC|NV)/.test(size);
      const onDemandHourly = r3(vcpuGuess * perVcpu);
      return ok({
        v: 1, size, region, currency: 'USD',
        spotHourly: spotCapable ? r3(onDemandHourly * 0.21) : null,
        onDemandHourly, onDemandMonthly247: Math.round(onDemandHourly * 730), spotCapable, basis: 'payg-list-compute-only',
      });
    }
    // GET /mt/cost/trend — the 90-day cost trend (mirrors the legacy /cost/trend shape, 90d not 14). DOMAIN §3
    // cost-honesty made visual: Cost Management billed actuals LAG ~2 days, so the most recent ~2 days have
    // `billed: null` (a GAP, NEVER $0). The estimate continues through the gap. `anomaly` is a FLAG to investigate
    // (a day > ~1.5× the trailing-3 baseline), never a verdict. RBAC = finance.view (admin/finops/auditor).
    if (path === '/mt/cost/trend' && method === 'GET') {
      if (!can('finance.view', role)) return err(403, 'forbidden');
      if (sc === 'empty') return ok({ currency: 'USD', points: [], anomalyNote: null });
      const N = 90;
      // The default scale matches the ~$198 month-to-date figure (~$30–50 a day, the Overview mock's story);
      // over-budget keeps its larger fleet.
      const over = sc === 'over-budget';
      const base = over ? 130 : 30;
      const step = over ? 5 : 1.5;
      const LAG_DAYS = 2; // Cost Management billed-actuals lag → the last 2 days have NO billed value yet
      const raw = Array.from({ length: N }, (_, i) => ({
        date: new Date(Date.now() - (N - 1 - i) * 86_400_000).toISOString().slice(0, 10),
        // last LAG_DAYS days → billed null (the lag GAP — NOT $0); earlier days have a billed actual.
        billed: i >= N - LAG_DAYS ? null : Math.round((base + (i % 14) * step + (i % 3) * (over ? 4 : 1)) * 100) / 100,
        estimate: Math.round((base + (i % 14) * step + (over ? 6 : 2)) * 100) / 100,
      }));
      // seed a spike day (e.g. eviction churn) so the anomaly flag is demoable; over-budget spikes harder.
      const spikeIdx = N - 12;
      raw[spikeIdx].estimate = Math.round(raw[spikeIdx].estimate * (sc === 'over-budget' ? 2.4 : 1.9) * 100) / 100;
      // flag a day whose estimate is > 1.5× the trailing-3 average (a FLAG to investigate, not a verdict).
      const points: { date: string; billed: number | null; estimate: number; anomaly?: boolean }[] = raw.map((p, i) => {
        if (i < 3) return p;
        const avg = (raw[i - 1].estimate + raw[i - 2].estimate + raw[i - 3].estimate) / 3;
        return avg > 0 && p.estimate > avg * 1.5 ? { ...p, anomaly: true } : p;
      });
      const flagged = points.filter((p) => p.anomaly).length;
      return ok({ currency: 'USD', points, anomalyNote: flagged > 0 ? `${flagged} day(s) spiked vs the trailing baseline — worth a look (eviction churn? a new VM?).` : null });
    }
    // GET /mt/cost/history — per-MONTH final spend (last 6 months, a retrospective). Mirrors the real cost-honesty:
    // the CURRENT month's billed is still null (Cost Management ~2d lag → a GAP, never $0); earlier months have a
    // billed actual. A month with no data is simply absent (not a fabricated $0). RBAC = finance.view.
    if (path === '/mt/cost/history' && method === 'GET') {
      if (!can('finance.view', role)) return err(403, 'forbidden');
      const HIST_NOTE = 'Billed is the last-recorded month-to-date — a closed month may under-report its final 1–2 lag days unless backfilled. Covers retained cost snapshots only.';
      if (sc === 'empty') return ok({ currency: 'USD', points: [], note: HIST_NOTE });
      const now = new Date();
      const MONTHS = 6;
      const over = sc === 'over-budget';
      const points = Array.from({ length: MONTHS }, (_, i) => {
        const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - (MONTHS - 1 - i), 1));
        const estimate = Math.round((over ? 2600 : 1200) + i * 80 + (i % 2) * 40);
        const isCurrent = i === MONTHS - 1;
        return { monthKey: d.toISOString().slice(0, 7), estimate, billed: isCurrent ? null : Math.round(estimate * 0.96) };
      });
      return ok({ currency: 'USD', points, note: HIST_NOTE }); // §4.0: mirror the real honesty note
    }
    // GET /mt/cost/:vmId — ONE box's month-to-date estimate (the real param route, declared after every literal
    // /mt/cost/* route as the controller does). The same figure as that box's row in /mt/cost/detail.
    {
      const m = /^\/mt\/cost\/([^/]+)$/.exec(path);
      // `snapshots` is a literal route of the real controller this mock does not serve: it must not read as a box id
      if (m && method === 'GET' && m[1] !== 'snapshots') {
        if (!can('finance.view', role)) return err(403, 'forbidden');
        const v = db.vms.map(scenarioVm).find((x) => x.id === decodeURIComponent(m[1]));
        if (!v) return err(404, 'vm not found');
        return ok(costRowFor(v, Date.now()));
      }
    }
    // GET /mt/budgets — the mt-dashboard presentation adapter: flattened MtBudgetRow[] (per-scope rows the UI consumes
    // directly). Includes an estimate row (comparable:false → no verdict) + the 'Unallocated (untagged)' row so untagged
    // spend never vanishes (cost gate) — exercises the component's cost-honesty rendering.
    if (path === '/mt/budgets' && method === 'GET') {
      if (!can('finance.view', role)) return err(403, 'forbidden'); // money data — admin/finops/auditor (matches the real @OrgRoles)
      const set = Object.entries(mockProjectBudgets);
      if (sc === 'empty' && set.length === 0) return ok([]);
      const seeded: { project: string; budgetUsd: number; spentUsd: number; thresholdPct: number }[] = sc === 'empty' ? [] : [
        { project: 'ml', budgetUsd: 800, spentUsd: sc === 'over-budget' ? 960 : 540, thresholdPct: 90 },
        { project: 'web', budgetUsd: 0, spentUsd: 210, thresholdPct: 80 },
      ];
      // A project budget set in this session (POST /mt/budget/projects) replaces the seeded target or adds a row.
      for (const [project, b] of set) {
        const known = seeded.find((r) => r.project === project);
        if (known) Object.assign(known, { budgetUsd: b.target, thresholdPct: b.thresholdPct });
        else seeded.push({ project, budgetUsd: b.target, spentUsd: 0, thresholdPct: b.thresholdPct });
      }
      return ok([
        ...seeded.map((r) => ({ scope: `Project: ${r.project}`, budgetUsd: r.budgetUsd, spentUsd: r.spentUsd, thresholdPct: r.thresholdPct, currency: 'USD', spentBasis: 'estimate', comparable: false, ...(r.budgetUsd > 0 ? {} : { unbudgeted: true }) })),
        ...(sc === 'empty' ? [] : [{ scope: 'Unallocated (untagged)', budgetUsd: 0, spentUsd: 96, thresholdPct: 0, currency: 'USD', spentBasis: 'estimate', comparable: false, unbudgeted: true }]),
      ]);
    }
    // GET /mt/budget — the ORG-WIDE budget (MtBudgetService.get's BudgetView). Spend is the same billed month-to-date
    // GET /mt/cost serves (198, or 2890 in over-budget): the default scenario reads 198 of 500 = 40%. `empty` has no org
    // budget (target 0) until one is set. Verdicts follow the server: comparable = billed + same currency.
    if (path === '/mt/budget' && method === 'GET') {
      if (!can('finance.view', role)) return err(403, 'forbidden'); // org-admin|finops|auditor (the real class gate)
      return ok(orgBudgetView(sc));
    }
    // PUT /mt/budget · POST /mt/budget/projects · POST /mt/budget/tag — the budget writes (org-admin|finops), validated
    // as the real DTOs do: target 0–1,000,000, an integer alert threshold 1–100.
    if ((path === '/mt/budget' && method === 'PUT') || (path === '/mt/budget/projects' && method === 'POST') || (path === '/mt/budget/tag' && method === 'POST')) {
      if (!can('budget.edit', role)) return err(403, 'forbidden');
      const b = (body ?? {}) as { target?: unknown; thresholdPct?: unknown; project?: unknown; tagKey?: unknown; tagValue?: unknown };
      if (typeof b.target !== 'number' || !Number.isFinite(b.target) || b.target < 0 || b.target > 1_000_000) return err(400, 'target must be a number between 0 and 1,000,000');
      if (b.thresholdPct !== undefined && (typeof b.thresholdPct !== 'number' || !Number.isInteger(b.thresholdPct) || b.thresholdPct < 1 || b.thresholdPct > 100)) return err(400, 'thresholdPct must be an integer between 1 and 100');
      const thresholdPct = (b.thresholdPct as number | undefined) ?? 80;
      if (path === '/mt/budget') {
        db.orgBudget = { target: b.target, thresholdPct };
        return ok(orgBudgetView(sc));
      }
      const scoped = (label: string, scope: 'project' | 'tag', tagKey: string | null) => ({
        id: `budget-${scope}-${tagKey ?? ''}-${label}`, scope, project: label, tagKey, label,
        target: b.target as number, spent: 0, currency: 'USD', spentCurrency: 'USD', thresholdPct, spentBasis: 'estimate', currencyMismatch: false, comparable: false, over: false, nearLimit: false,
      });
      if (path === '/mt/budget/projects') {
        const project = typeof b.project === 'string' ? b.project.trim() : '';
        if (!/^[A-Za-z0-9_.\- ]{1,120}$/.test(project)) return err(400, 'project must be 1–120 letters, digits, spaces or _.-');
        mockProjectBudgets[project] = { target: b.target, thresholdPct };
        return ok(scoped(project, 'project', null));
      }
      const tagKey = typeof b.tagKey === 'string' ? b.tagKey.trim() : '';
      const tagValue = typeof b.tagValue === 'string' ? b.tagValue.trim() : '';
      if (!/^[A-Za-z0-9_.-]{1,64}$/.test(tagKey)) return err(400, 'tag key must be a tag name (letters/digits/_.- , ≤64)');
      if (tagValue.length < 1 || tagValue.length > 120) return err(400, 'tag value must be 1–120 characters');
      (mockTagBudgets[tagKey] ??= {})[tagValue] = { target: b.target, thresholdPct };
      return ok(scoped(tagValue, 'tag', tagKey));
    }
    // GET /mt/budget/by-tag?key=<tag key> — the budgets on one tag key (MtBudgetService.getByTag → ProjectBudgets). The
    // key is REQUIRED (400 without one, as the real service). Fixture outside `empty`: project=portal (the approved
    // mock's "etiket proje=portal" row).
    if (path === '/mt/budget/by-tag' && method === 'GET') {
      if (!can('finance.view', role)) return err(403, 'forbidden'); // org-admin|finops|auditor (the real class gate)
      const key = (query.get('key') ?? '').trim();
      if (!key) return err(400, 'tag key is required');
      if (!/^[A-Za-z0-9_.-]{1,64}$/.test(key)) return err(400, 'tag key must be a tag name (letters/digits/_.- , ≤64)');
      return ok({ budgets: mockTagBudgetRows(sc, key), unallocated: null, asOf: new Date().toISOString() });
    }
    // GET /mt/budget/tags — every saved tag budget on EVERY key (MtBudgetService.listTagBudgets → ScopedBudget[]), sorted
    // by key then value. Same class gate as by-tag; takes no input.
    if (path === '/mt/budget/tags' && method === 'GET') {
      if (!can('finance.view', role)) return err(403, 'forbidden'); // org-admin|finops|auditor (the real class gate)
      const keys = new Set(Object.keys(mockTagBudgets));
      if (sc !== 'empty') keys.add('project');
      return ok([...keys].sort((a, b) => a.localeCompare(b)).flatMap((key) => mockTagBudgetRows(sc, key)));
    }
    // GET /mt/financials — mt-dashboard flattened MtFinanceRow[]. acme-eu: both reads forbidden; acme-partial: whole-sub
    // OK but managed slice blocked → access reflects the blocked read (not a false green "ok").
    if (path === '/mt/financials' && method === 'GET') {
      if (!can('finance.view', role)) return err(403, 'forbidden'); // admin/finops/auditor (matches nav)
      return ok([
        { account: 'acme-prod', cloud: 'azure', wholeSubMtdUsd: 4910, managedSliceUsd: 1284, currency: 'USD', access: 'ok' },
        { account: 'acme-eu', cloud: 'azure', wholeSubMtdUsd: null, managedSliceUsd: null, currency: 'USD', access: 'forbidden' },
        { account: 'acme-partial', cloud: 'azure', wholeSubMtdUsd: 2000, managedSliceUsd: null, currency: 'USD', access: 'unavailable' },
        { account: 'azure-sponsored', cloud: 'azure', wholeSubMtdUsd: null, managedSliceUsd: null, currency: 'USD', access: 'unauthorized' },
      ]);
    }
    if (path === '/mt/members' && method === 'GET') {
      if (role !== 'admin' && role !== 'auditor') return err(403, 'forbidden'); // members visibility = admin/auditor (matches nav)
      if (sc === 'empty') return ok([]);
      return ok([
        { id: 'm1', name: 'Ada Dev', scope: 'Engineering', role: 'Admin', status: 'active' },
        { id: 'm2', name: 'Sam Ops', scope: 'Eng / Platform', role: 'Operator', status: 'active' },
        { id: 'm3', name: 'fin@acme.com', scope: 'Engineering', role: 'FinOps', status: 'invited' },
      ]);
    }
    // PLATFORM-OPERATOR only. The platform admin is a GLOBAL role with its own mock switch (roles.ts) — an org admin,
    // whatever the org role, is refused and sees no host data (codex's original concern, kept). It used to be refused
    // for EVERY mock role while the shell showed the console anyway, so the console could be neither demoed nor
    // audited; the visual harness excluded it for that reason, and five contrast failures lived there unmeasured.
    if (path === '/mt/health/system' && method === 'GET') {
      if (!getPlatformAdmin()) return err(403, 'forbidden');
      const now = Date.now();
      return ok({
        reconcile: { lastRunAt: new Date(now - 40_000).toISOString(), ageSeconds: 40, stale: false, lastRunOk: true, runsLastHour: 59, expectedRunsPerHour: 60, errors: [] },
        fleet: { managedVms: 4, running: 2, evictions24h: 1, capacityBlocked: 0, quotaBlocked: 0 },
        deliveryIndexEnsure: { admitted: 12, denied: 1, succeeded: 12, failed: 0 },
        eventDrain: { verdict: 'running', intervalSeconds: 60, lastRunAt: new Date(now - 30_000).toISOString(), ageSeconds: 30, lastRunOk: true, running: false, drained: 3, parked: 0, awaitingCapability: 0, errors: [] },
        asOf: new Date(now).toISOString(),
      });
    }
    if (path === '/mt/platform/orgs' && method === 'GET') {
      if (!getPlatformAdmin()) return err(403, 'forbidden');
      // `spend: null` is the real server's disclosed "cost aggregation not wired" — rendered "—", never $0.
      return ok([
        { id: 'o-mock-left', name: 'Globex (mock)', boxes: 3, spend: null, currency: 'USD', state: 'active' },
        { id: 'o-mock-right', name: 'Initech (mock)', boxes: 0, spend: null, currency: 'USD', state: 'suspended' },
      ]);
    }
    {
      // UI-F-015: the domains the org holds in this scenario — 'empty' hides the seed, so only the ones added this session show
      const seeded = new Set(SEEDED_DOMAINS.map((d) => d.id));
      const orgDomains = () => MOCK_DOMAINS.filter((d) => sc !== 'empty' || !seeded.has(d.id));
      // UI-F-009 + UI-F-008: the seeded hosts still held and the wake addresses creates mapped this session
      const hostsOf = (domainId: string): DomainBoxHostV1[] => [...mockDomainBoxes, ...createdDomainBoxes]
        .filter((m) => m.domainId === domainId).map(({ host, boxAzureId, state }) => ({ host, boxAzureId, state }));
      const view = (d: MtDomainV1): MtDomainV1 => ({ ...d, boxes: hostsOf(d.id) });
      // The server's DomainError body (domain-errors.ts): a generic message + the category code, never an owner or a secret
      const domErr = (status: number, code: string, error: string): MockResult => ({ status, body: { error, code } });
      if (path === '/v1/mt/domains' && method === 'GET') {
        // Any org member reads the list, as on the real server (GET /v1/mt/domains has no @OrgRoles) — the box page reads it
        // for every role. The Domains SCREEN stays admin-only in the nav; every mutation is gated on the server.
        return ok(orgDomains().map(view));
      }
      // Any org member; the mock stands for an installation WITH the live check, so the whole flow is demoable.
      if (path === '/v1/mt/domains/capabilities' && method === 'GET') return ok({ liveDnsCheck: true });
      if (path === '/v1/mt/domains' && method === 'POST') {
        if (role !== 'admin') return err(403, 'forbidden');
        const b = (body ?? {}) as { domain?: unknown; accountId?: unknown };
        // The server's canonical form: lower-cased, no trailing dot, LDH labels of 1-63, at least two labels, ≤253 bytes
        const domain = String(b.domain ?? '').trim().toLowerCase().replace(/\.$/, '');
        const labels = domain.split('.');
        const ldh = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
        if (domain.length > 253 || labels.length < 2 || !labels.every((x) => ldh.test(x)) || /^[0-9]+$/.test(labels[labels.length - 1])) {
          return domErr(400, 'bad_domain', 'invalid domain');
        }
        const accountId = String(b.accountId ?? '');
        if (!mockAccountRows(sc).some((a) => a.id === accountId)) return domErr(404, 'cross_org', 'not found');
        const live = orgDomains().find((d) => d.domain === domain);
        if (live) return ok(view(live)); // idempotent against the org's live domain, as the real register is
        const apex = labels.length === 2;
        const d: MtDomainV1 = {
          id: `d-new-${++mockDomainSeq}`, domain, accountId, ownership: 'verifying', apexKind: apex ? 'apex' : 'subdomain',
          dns: { wildcardRecord: 'pending', recordType: apex ? 'ALIAS' : 'CNAME', target: 'activator.example.com' },
          tls: { status: 'none' }, reverifyMode: 'automated', binding: null,
        };
        MOCK_DOMAINS.push(d);
        return ok(view(d));
      }
      const chId = matchId(path, '/v1/mt/domains', '/challenge');
      if (chId && method === 'POST') {
        if (role !== 'admin') return err(403, 'forbidden');
        const d = orgDomains().find((x) => x.id === chId);
        if (!d) return domErr(404, 'cross_org', 'not found');
        // A fresh record replaces the earlier one (and its check count). A long nonce-like value, so narrow widths show the wrap.
        const n = (++mockDomainSeq).toString(36);
        const expiresAt = new Date(Date.now() + 24 * 3600_000).toISOString();
        mockDomainChallenges.set(d.id, { expiresAt, checks: 0 });
        return ok({ recordName: `${DOMAIN_SCREEN_NAMES[NEW_DOMAIN_GENERATION].verify}.${d.domain}`, recordValue: `${DOMAIN_SCREEN_NAMES[NEW_DOMAIN_GENERATION].value}${`m0ck${n}Xq7Lr2Vb9TzKp4Wd8Hs1Nc6Fy3Jg5Ue0RaQ2`.slice(0, 43)}`, expiresAt });
      }
      const vfId = matchId(path, '/v1/mt/domains', '/verify');
      if (vfId && method === 'POST') {
        if (role !== 'admin') return err(403, 'forbidden');
        const d = orgDomains().find((x) => x.id === vfId);
        if (!d) return domErr(404, 'cross_org', 'not found');
        if (d.ownership === 'verified') return ok(view(d)); // idempotent, as on the server
        const ch = mockDomainChallenges.get(d.id);
        if (!ch || Date.parse(ch.expiresAt) <= Date.now()) return domErr(422, 'verify_failed', 'verification failed');
        ch.checks += 1;
        if (ch.checks < 2) return ok(view(d)); // still verifying — "not found yet"
        mockDomainChallenges.delete(d.id);
        Object.assign(d, { ownership: 'verified', binding: d.accountId, lastVerifiedAt: new Date().toISOString() });
        return ok(view(d));
      }
      const rmId = matchId(path, '/v1/mt/domains');
      if (rmId && method === 'DELETE') {
        if (role !== 'admin') return err(403, 'forbidden');
        const d = orgDomains().find((x) => x.id === rmId);
        if (!d) return domErr(404, 'cross_org', 'not found');
        // The real release: the domain goes, and the wake addresses mapped under it (seeded and create-made) go with it
        MOCK_DOMAINS.splice(MOCK_DOMAINS.indexOf(d), 1);
        for (const list of [mockDomainBoxes, createdDomainBoxes]) for (let k = list.length - 1; k >= 0; k--) if (list[k].domainId === d.id) list.splice(k, 1);
        mockDomainChallenges.delete(d.id);
        return { status: 204, body: undefined }; // no body: a 204 Response may not carry one (JSON.stringify(undefined) is no body)
      }
    }
    // ---- M13 saved SSH keys (list open to every role — personal keys are every member's; org WRITES admin-only,
    // mirroring the real service's in-service gate) ----
    if (path === '/mt/ssh-keys' && method === 'GET') {
      return ok({
        v: 1,
        personal: sshKeysStore.filter((k) => k.scope === 'user'),
        org: sshKeysStore.filter((k) => k.scope === 'org'),
        canManageOrg: role === 'admin',
      });
    }
    if (path === '/mt/ssh-keys' && method === 'POST') {
      const b = (body ?? {}) as { scope?: string; label?: string; publicKey?: string };
      if (b.scope !== 'user' && b.scope !== 'org') return err(400, 'scope must be user or org');
      if (b.scope === 'org' && role !== 'admin') return err(403, 'only an org-admin may save a shared org key');
      const keyErr = sshPublicKeyError(String(b.publicKey ?? ''));
      if (keyErr) return err(400, keyErr);
      const labelErr = sshKeyLabelError(String(b.label ?? ''));
      if (labelErr) return err(400, labelErr);
      const publicKey = String(b.publicKey).trim();
      const fingerprint = mockSshFingerprint(publicKey);
      const existing = sshKeysStore.find((k) => k.scope === b.scope && k.fingerprint === fingerprint);
      if (existing) return ok(existing); // dedupe parity: re-saving the same key returns the existing row
      const doc: SavedSshKeyV1 = {
        v: 1, id: 'msk' + Math.random().toString(36).slice(2, 10), scope: b.scope,
        label: String(b.label).trim(), publicKey, fingerprint, createdAt: new Date().toISOString(),
      };
      sshKeysStore.push(doc);
      return { status: 201, body: doc };
    }
    // W2 possession verification (advisory badge). Mirrors the real RBAC: personal → owner; org → org-admin.
    {
      const m = /^\/mt\/ssh-keys\/([^/?]+)\/(verify-challenge|verify|verification)$/.exec(path);
      if (m) {
        const id = decodeURIComponent(m[1]);
        const scope = query.get('scope') === 'org' ? 'org' : 'user';
        if (scope === 'org' && role !== 'admin') return err(403, 'verifying a shared org key needs an org-admin');
        const key = sshKeysStore.find((k) => k.id === id && k.scope === scope);
        if (!key) return err(404, 'key not found');
        if (m[2] === 'verify-challenge' && method === 'POST') {
          const challengeId = 'mch' + Math.random().toString(36).slice(2, 10);
          sshChallenges.set(challengeId, { keyId: id, scope });
          const payloadToken = `idlezero-possession-v1.${challengeId}`;
          return { status: 201, body: {
            v: 1, challengeId, payloadToken,
            command: `printf %s '${payloadToken}' | ssh-keygen -Y sign -f ~/.ssh/id_ed25519 -n idlezero/key-possession/v1 -`,
            expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
          } };
        }
        if (m[2] === 'verify' && method === 'POST') {
          const b = (body ?? {}) as { challengeId?: string; signature?: string };
          const ch = b.challengeId ? sshChallenges.get(b.challengeId) : undefined;
          if (!ch || ch.keyId !== id || ch.scope !== scope) return err(400, 'expired-or-used-challenge');
          const sig = String(b.signature ?? '');
          if (!sig.includes('BEGIN SSH SIGNATURE') || !sig.includes('END SSH SIGNATURE')) {
            return err(400, 'signature-mismatch'); // NOT consumed — retry allowed (parity with the real service)
          }
          sshChallenges.delete(b.challengeId!);
          key.verification = {
            verifiedAt: new Date().toISOString(),
            verifiedBy: { userId: 'u-admin', displayNameSnapshot: 'admin' },
          };
          return { status: 201, body: key };
        }
        if (m[2] === 'verification' && method === 'DELETE') {
          delete key.verification;
          return ok(key);
        }
      }
    }
    if (path.startsWith('/mt/ssh-keys/') && method === 'DELETE') {
      const id = decodeURIComponent(path.slice('/mt/ssh-keys/'.length));
      const scope = query.get('scope') === 'org' ? 'org' : 'user';
      if (scope === 'org' && role !== 'admin') return err(403, 'only an org-admin may delete a shared org key');
      const idx = sshKeysStore.findIndex((k) => k.id === id && k.scope === scope);
      if (idx < 0) return err(404, 'key not found');
      sshKeysStore.splice(idx, 1);
      for (const [cid, c] of sshChallenges) if (c.keyId === id) sshChallenges.delete(cid); // cascade parity
      return ok({ ok: true });
    }
    if (path === '/mt/settings' && method === 'GET') {
      if (role !== 'admin') return err(403, 'forbidden'); // settings = admin
      return ok(mtSettingsStore);
    }
    if (path === '/mt/settings' && method === 'PUT') {
      if (role !== 'admin') return err(403, 'forbidden'); // editing = org-admin (mirrors @OrgRoles('org-admin'))
      const b = (body ?? {}) as Record<string, unknown>;
      // Mirror the real SettingsDto + global ValidationPipe({whitelist,forbidNonWhitelisted}) so mock/e2e exercise
      // the SAME 400 path (never spread arbitrary input into the store — an invalid value would corrupt later GETs).
      const KNOWN = new Set(['idleDev', 'idleServing', 'defaultSchedule', 'defaultAccess', 'resourceCap', 'retentionDays', 'theme', 'scheduleTzDefault', 'onDemandConfirmThresholdUsd', 'onDemandMonthlyCapUsd']);
      const isBool = (x: unknown) => typeof x === 'boolean';
      const isInt = (x: unknown, lo: number, hi: number) => typeof x === 'number' && Number.isInteger(x) && x >= lo && x <= hi;
      const isNum = (x: unknown, lo: number, hi: number) => typeof x === 'number' && x >= lo && x <= hi;
      const nullableUsd = (x: unknown) => x === null || x === undefined || isNum(x, 0, 1_000_000);
      const validTz = (x: unknown): boolean => { if (typeof x !== 'string' || x.length > 64) return false; try { new Intl.DateTimeFormat('en-US', { timeZone: x }); return true; } catch { return false; } };
      const unknownKey = Object.keys(b).some((k) => !KNOWN.has(k)); // forbidNonWhitelisted
      if (unknownKey || !isBool(b.idleDev) || !isBool(b.idleServing) || typeof b.defaultSchedule !== 'string' || b.defaultSchedule.length > 120
        || (b.defaultAccess !== 'public' && b.defaultAccess !== 'private') || !isInt(b.resourceCap, 0, 100000) || !isInt(b.retentionDays, 1, 3650)
        || (b.theme !== 'light' && b.theme !== 'dark') // @IsString @IsIn(['light','dark']) — required
        || (b.scheduleTzDefault != null && !validTz(b.scheduleTzDefault)) // @IsOptional: null/undefined ok; a value must be a ≤64-char IANA zone
        || !nullableUsd(b.onDemandConfirmThresholdUsd) || !nullableUsd(b.onDemandMonthlyCapUsd)) {
        return err(400, 'invalid settings');
      }
      // merge like the real MtSettingsRepo.set / controller: required fields replace; tz uses `?? current` (null OR
      // absent → keep current); guardrails accept explicit null (= off), absent → keep current. Unknown keys 400'd above.
      mtSettingsStore = {
        ...mtSettingsStore,
        idleDev: b.idleDev as boolean, idleServing: b.idleServing as boolean, defaultSchedule: b.defaultSchedule as string,
        defaultAccess: b.defaultAccess as 'public' | 'private', resourceCap: b.resourceCap as number, retentionDays: b.retentionDays as number,
        theme: b.theme as string,
        scheduleTzDefault: (b.scheduleTzDefault as string | null | undefined) ?? mtSettingsStore.scheduleTzDefault,
        onDemandConfirmThresholdUsd: b.onDemandConfirmThresholdUsd !== undefined ? (b.onDemandConfirmThresholdUsd as number | null) : mtSettingsStore.onDemandConfirmThresholdUsd,
        onDemandMonthlyCapUsd: b.onDemandMonthlyCapUsd !== undefined ? (b.onDemandMonthlyCapUsd as number | null) : mtSettingsStore.onDemandMonthlyCapUsd,
      };
      audit('settings-updated', 'user:admin', 'org settings & guardrails', {});
      return ok(mtSettingsStore);
    }
    if (path === '/mt/permissions' && method === 'GET') {
      if (role !== 'admin' && role !== 'auditor') return err(403, 'forbidden'); // permissions = admin/auditor (matches nav)
      // VERBATIM copy of the real AZURE_LEAST_PRIV (api/src/org/mt-permissions/mt-permissions.module.ts), comments included.
      // A web test (mock-express-grant.test.ts) evaluates the API array and fails on any difference.
      const rows = [
        { capability: 'VM / disk lifecycle (the managed boxes)', requiredRole: 'Virtual Machine Contributor — scoped to your chosen scope (RG recommended)', status: 'required', scope: 'user-choice', requestedAt: 'connect-step-6' },
        { capability: 'List & read managed VMs', requiredRole: '(included in Virtual Machine Contributor — no separate Reader needed)', status: 'covered', scope: 'user-choice', requestedAt: null },
        // COMPLETENESS FIX (2026-07-25): the earlier list HID two real, VM-Contributor-covered capabilities and one
        // install-time one — a security reviewer could not see that the app can start/stop the VM, WRITE tags, or run a
        // ROOT command inside it. Named explicitly now (a parity test pins them to the canonical bundle model).
        { capability: 'Start / deallocate + write override & schedule tags (the scale-to-zero core)', requiredRole: '(included in Virtual Machine Contributor — start/deallocate/action + Microsoft.Resources/tags/write on the managed scope)', status: 'covered', scope: 'user-choice', requestedAt: null },
        { capability: 'Run command inside a box — ROOT guest execution (org-admin only)', requiredRole: '(included in Virtual Machine Contributor — Microsoft.Compute/virtualMachines/runCommand/action; the route is org-admin-gated)', status: 'covered', scope: 'user-choice', requestedAt: null },
        { capability: 'Billed cost read (spend tracking)', requiredRole: 'Cost Management Reader — SUBSCRIPTION scope (an RG grant is not enough)', status: 'optional-default-on', scope: 'subscription', requestedAt: 'connect-step-6' },
        { capability: 'Networking manage (NSG restrict · public-IP attach/detach)', requiredRole: 'Network Contributor — scope follows your VM Contributor choice (RG; subscription-wide fallback)', status: 'optional-default-on', scope: 'rg', requestedAt: 'connect-step-6' },
        { capability: 'Adopt an existing VM — stamp org-ownership tags on the VM and its disks (governance)', requiredRole: '(included in Virtual Machine Contributor — Microsoft.Resources/tags/write for the VM plus Microsoft.Compute/disks/write for the disk stamps). The PUBLIC-IP stamp is NOT covered by VM Contributor (it grants public-IP read/join only) — that leg needs the Networking capability below.', status: 'optional-default-on', scope: 'rg', requestedAt: null },
        // CORRECTED (GRANT-1, 2026-10-08): usages are read at SUBSCRIPTION scope, so VM Contributor covers them only when it
        // is assigned at the subscription; an RG-scoped grant does not reach them. The earlier text said "rides VM
        // Contributor" unconditionally.
        { capability: 'Quota read', requiredRole: 'Microsoft.Compute/locations/usages/read — read at SUBSCRIPTION scope: covered by VM Contributor only when it is assigned at the subscription (an RG-scoped grant does not reach it); also part of the catalog row below', status: 'optional-contextual', scope: 'subscription', requestedAt: null },
        // GRANT-1 (2026-10-08): operations the app already performed that no row named. Coverage checked against the
        // built-in definitions that day (VM Contributor holds virtualMachines/* and Authorization/*/read, NOT snapshots).
        { capability: 'Maintain a box — redeploy, reimage, resize, max price', requiredRole: '(included in Virtual Machine Contributor — virtualMachines/redeploy/action, reimage/action, write)', status: 'covered', scope: 'user-choice', requestedAt: null },
        { capability: 'Disk snapshots — take, list, restore, delete', requiredRole: 'Disk Snapshot Contributor (or a custom role with Microsoft.Compute/snapshots/read, write, delete) — NOT included in Virtual Machine Contributor', status: 'optional-contextual', scope: 'rg', requestedAt: 'contextual' },
        { capability: 'Azure Bastion for a private box (billed hourly; money-gated)', requiredRole: 'Network Contributor — bastionHosts read/write plus the subnet and public-IP writes it needs', status: 'optional-contextual', scope: 'rg', requestedAt: 'contextual' },
        { capability: 'Size, region and spot-capacity catalog — machine sizes, regions, quota usage, spot placement score', requiredRole: 'Reader — SUBSCRIPTION scope (Microsoft.Compute/skus/read, locations/usages/read, subscriptions/locations/read) plus Microsoft.Compute/locations/placementScores/generate/action for the placement score', status: 'optional-contextual', scope: 'subscription', requestedAt: 'contextual' },
        { capability: 'Safety reads before a delete — management locks, deny assignments', requiredRole: '(included in Virtual Machine Contributor — Microsoft.Authorization/*/read covers locks/read and denyAssignments/read). Without the lock read a box delete stops before any Azure write.', status: 'covered', scope: 'user-choice', requestedAt: null },
        { capability: 'Provider registration status (read)', requiredRole: 'Reader — SUBSCRIPTION scope (Microsoft.Resources/subscriptions/providers/read)', status: 'optional-contextual', scope: 'subscription', requestedAt: 'contextual' },
        { capability: 'Recover accepted Azure operations after interruption', requiredRole: 'Separate regional read access: Microsoft.Compute/locations/operations/read; Microsoft.Network/locations/operations/read and operationResults/read. May require SUBSCRIPTION scope beyond a resource-group grant. Not granted automatically; unavailable reads keep the operation unresolved.', status: 'optional-contextual', scope: 'subscription', requestedAt: 'contextual' },
        { capability: 'Read a machine\'s boot log (boot diagnostics — READ only)', requiredRole: '(included in Virtual Machine Contributor — Microsoft.Compute/virtualMachines/retrieveBootDiagnosticsData/action). Not part of the Microsoft sign-in connection; without it the boot log says Azure refused the read.', status: 'optional-contextual', scope: 'rg', requestedAt: 'contextual' },
        { capability: 'Ask Azure for more quota (a subscription-wide WRITE)', requiredRole: 'Quota Request Operator — SUBSCRIPTION scope (Microsoft.Quota/quotas/write). Never part of the Microsoft sign-in connection, which keeps its subscription access read-only.', status: 'optional-contextual', scope: 'subscription', requestedAt: 'contextual' },
        // A5 (2026-07-19): now LIVE-PROBED by verify check 4 (a zero-VM-safe Activity-Log read) — no longer "requested ahead".
        { capability: 'Activity-Log read (monitoring health · event correlation)', requiredRole: 'Monitoring Reader — SUBSCRIPTION scope; live-verified by the activity-log probe (verify check 4)', status: 'optional-default-on', scope: 'subscription', requestedAt: 'connect-step-6' },
        { capability: 'Verify write grants (authorization checkAccess — READ only)', requiredRole: 'Reader — SUBSCRIPTION scope (Microsoft.Authorization/*/read): a READ that lets checkAccess self-verify start/stop/create/run-command against your real account WITHOUT a mutation. It NEVER grants write access; every Authorization write/escalation stays refused. A SEPARATE optional grant (not one of the connect tier roles).', status: 'optional-contextual', scope: 'subscription', requestedAt: 'contextual' },
        { capability: 'Spot eviction webhook install (Event Grid — one-time, install-only)', requiredRole: 'Event Grid systemTopics/eventSubscriptions write — the INSTALL identity only; the standing connection needs no Event Grid RBAC (webhook pushes authenticate at our edge)', status: 'optional-contextual', scope: 'rg', requestedAt: 'contextual' },
        { capability: 'Assign Azure RBAC / grant ourselves more access', requiredRole: '— VM Contributor cannot assign roles', status: 'denied' },
        { capability: 'Subscription Owner / User Access Administrator', requiredRole: '— never requested', status: 'denied' },
      ];
      const accountId = query.get('accountId');
      if (!accountId) return ok(rows);
      const acct = spAccounts.find((x) => x.id === accountId);
      if (!acct) return err(404, 'account not found');
      const roleEv = acct.roleState === 'blocked'
        ? { kind: 'live-probed', state: 'blocked' }
        : acct.roleOkAt ? { kind: 'live-probed', state: 'ok', at: acct.roleOkAt } : { kind: 'none' };
      const costEv = acct.costState === 'unauthorized'
        ? { kind: 'live-probed', state: 'unauthorized' }
        : acct.costState === 'forbidden' || acct.costState === 'unavailable'
          ? { kind: 'live-probed', state: 'blocked' }
          : acct.costOkAt ? { kind: 'live-probed', state: 'ok', at: acct.costOkAt } : { kind: 'none' };
      // A5 parity with the real service: Monitoring is LIVE-PROBED now; a declaration is only the pre-probe fallback.
      const monEv = acct.monitoringState === 'forbidden'
        ? { kind: 'live-probed', state: 'blocked' }
        : acct.monitoringOkAt ? { kind: 'live-probed', state: 'ok', at: acct.monitoringOkAt }
        : acct.declaredMonAt ? { kind: 'disclosed-not-provable' } : { kind: 'none' };
      return ok(rows.map((r) =>
        r.status === 'denied' ? { ...r, evidence: { kind: 'none' } }
        : r.capability.startsWith('Activity-Log read') ? { ...r, evidence: monEv }
        : r.capability.startsWith('Billed cost') ? { ...r, evidence: costEv }
        : r.capability.startsWith('Networking manage') ? { ...r, evidence: acct.declaredNetcAt ? { kind: 'disclosed-not-provable' } : { kind: 'none' } }
        // As the API (2026-09-25, one probe proves one thing): the inventory LIST proves only the read row; every write
        // right stays "not verified" rather than borrowing that evidence.
        : r.capability.startsWith('List & read managed VMs') ? { ...r, evidence: roleEv }
        : { ...r, evidence: { kind: 'none' } }));
    }
    if (path === '/mt/billing' && method === 'GET') {
      // finance + oversight read (matches nav); operator (pure ops) excluded. Mutations are admin-gated in-page.
      if (role !== 'admin' && role !== 'finops' && role !== 'auditor') return err(403, 'forbidden');
      applyPendingCheckout(); // the simulated webhook lands before the next read
      // Derives from the LIVE mock billing state (plan tier + members + boxes) — a checkout upgrade or a
      // box create/delete is reflected here immediately, matching the real /mt/billing projection.
      const spec = PLAN_CATALOG_V1[mockBilling.planTier];
      return ok({
        plan: spec.label,
        planTier: mockBilling.planTier,
        seatsUsed: mockBilling.members.length,
        seatsTotal: spec.maxUsers,
        managedBoxes: db.vms.length,
        boxesTotal: spec.maxServers,
        canGrow: true, // real semantics: SUBSCRIPTION growth state (past-due → false), not the cap; mock sub is active
        renews: spec.paid ? '2026-08-01' : null,
        pendingDowngradeTier: spec.paid ? (mockBilling.pendingDowngradeTier ?? null) : null,
        changeEffectiveAt: spec.paid && mockBilling.pendingDowngradeTier ? '2026-08-01T00:00:00.000Z' : null,
        billingInterval: spec.paid ? mockBilling.billingInterval : null,
      });
    }
    // ---- BEYOND-SPOT C2 observe-for-cost (read-only cost tracking of an existing VM) ----
    // cost is money data → org-admin/finops/auditor read; observe/release/scope → org-admin. Never mutates the VM.
    const canObserveRead = role === 'admin' || role === 'finops' || role === 'auditor';
    const nowIso = () => new Date().toISOString();
    if (path === '/mt/observe' && method === 'GET') {
      if (!canObserveRead) return err(403, 'forbidden');
      return ok({ v: 1, observed: observedVms, canManage: role === 'admin' });
    }
    if (path === '/mt/observe/discover' && method === 'GET') {
      if (!canObserveRead) return err(403, 'forbidden');
      const accountId = query.get('accountId') ?? '';
      if (observeScopes.get(accountId) !== 'exclusive') return err(403, 'this account is not marked exclusive — mark it exclusive to observe its VMs');
      const candidates = (discoverableByAccount[accountId] ?? []).filter((v) => !v.managedByThisOrg && !v.managedByOtherOrg).map((v) => ({ v: 1, ...v }));
      return ok({ candidates });
    }
    if (path === '/mt/observe/scope' && method === 'POST') {
      if (role !== 'admin') return err(403, 'forbidden');
      const b = body as { accountId?: string; scope?: string };
      if (b.scope !== 'exclusive' && b.scope !== 'shared') return err(400, 'scope must be exclusive or shared');
      observeScopes.set(b.accountId ?? '', b.scope);
      if (b.scope !== 'exclusive') { // finalize active rows for this account (codex C2-BLOCKER-3)
        for (const r of observedVms) if (r.accountId === b.accountId && !r.finalizedAt) { r.finalizedAt = nowIso(); r.state = 'released'; }
      }
      return ok({ ok: true, scope: b.scope });
    }
    if (path === '/mt/observe' && method === 'POST') {
      if (role !== 'admin') return err(403, 'forbidden');
      const b = body as { accountId?: string; azureVmId?: string };
      if (!b.azureVmId) return err(400, 'azureVmId is required');
      if (observeScopes.get(b.accountId ?? '') !== 'exclusive') return err(403, 'mark the account exclusive first');
      const cand = (discoverableByAccount[b.accountId ?? ''] ?? []).find((v) => v.azureVmId === b.azureVmId);
      if (!cand) return err(404, 'VM not found in this account’s exclusive scope');
      const existing = observedVms.find((r) => r.vmInstanceId === cand.vmInstanceId);
      if (existing) { if (existing.finalizedAt) { existing.finalizedAt = undefined; existing.state = 'observed-active'; existing.lastVerifiedMatchAt = nowIso(); } return ok(existing); }
      const now = nowIso();
      const row: MockObserved = {
        v: 1, id: nextId('obs'), accountId: b.accountId ?? '', canonicalResourceId: cand.azureVmId, vmInstanceId: cand.vmInstanceId,
        attachedResources: [{ resourceId: cand.azureVmId, kind: 'vm-compute', attachedFrom: now }, { resourceId: `${cand.azureVmId}/osdisk`, kind: 'os-disk', attachedFrom: now }],
        observeStartAt: now, lastVerifiedMatchAt: now, name: cand.name, size: cand.size, region: cand.region, priorityAsSeen: cand.priorityAsSeen, state: 'observed-active', lastSeenAt: now,
      };
      observedVms.push(row);
      audit('observe.start', 'user:admin', cand.name, {});
      return ok(row);
    }
    {
      const costId = matchId(path, '/mt/observe', '/cost');
      if (costId && method === 'GET') {
        if (!canObserveRead) return err(403, 'forbidden');
        const row = observedVms.find((r) => r.id === costId);
        if (!row) return err(404, 'observed VM not found');
        const DISC = 'Real Cost Management actuals (~2-day lag) for the VM COMPUTE meter + its attached OS/data disk(s) + public IP. Snapshot and standalone-NIC meters are excluded. A `—` component makes the total unavailable (never a silent short-sum).';
        if (row.state === 'observed-cost-unavailable') {
          return ok({ v: 1, observedVmId: costId, currency: null, components: [], totalMonthToDate: null, disclosure: DISC });
        }
        // priced by kind (mock actuals): compute dominant, disks/IP smaller — all known → real total
        const price: Record<string, number> = { 'vm-compute': 58.4, 'os-disk': 6.1, 'data-disk': 12.3, 'public-ip': 3.6 };
        const components = row.attachedResources.filter((r) => !r.attachedTo).map((r) => ({ resourceId: r.resourceId, kind: r.kind, monthToDateUsd: price[r.kind] ?? null }));
        const anyUnknown = components.some((c) => c.monthToDateUsd === null);
        const total = anyUnknown ? null : Math.round(components.reduce((s, c) => s + (c.monthToDateUsd ?? 0), 0) * 100) / 100;
        return ok({ v: 1, observedVmId: costId, currency: 'USD', components, totalMonthToDate: total, disclosure: DISC });
      }
    }
    {
      const relId = method === 'DELETE' ? matchId(path, '/mt/observe') : null;
      if (relId) {
        if (role !== 'admin') return err(403, 'forbidden');
        const row = observedVms.find((r) => r.id === relId);
        if (!row) return err(404, 'observed VM not found');
        row.state = 'released'; row.finalizedAt = row.finalizedAt ?? nowIso();
        audit('observe.release', 'user:admin', row.name, {});
        return ok({ ok: true });
      }
    }
  }

  // ---- cost ----
  if (path === '/provision/policy' && method === 'GET') {
    return ok({ namePrefix: 'spot-', holidays: ['2026-12-25', '2027-01-01'] }); // prefix gate + org holidays (closed)
  }
  // GAP-CONN A2 report: read = governance.read (admin/finops/auditor); every scenario exercises a distinct state —
  // healthy = partial failure (ac1 ok + ac2 forbidden) · empty = all-ok zero VMs · error = all accounts failing.
  if (path === '/mt/governance/unmanaged-report' && method === 'GET') {
    if (!can('governance.read', role)) return err(403, 'forbidden');
    if (sc === 'empty') {
      return ok({ vms: [], accounts: [
        { accountId: 'ac1', name: 'acme-prod', nameGeneration: 1, status: 'ok', vmCount: 0 },
        { accountId: 'ac2', name: 'acme-eu', nameGeneration: 1, status: 'ok', vmCount: 0 },
      ] });
    }
    if (sc === 'error') {
      return ok({ vms: [], accounts: [
        { accountId: 'ac1', name: 'acme-prod', nameGeneration: 1, status: 'token-error', reason: 'Azure credentials are invalid or expired — re-check the account credential', vmCount: 0 },
        { accountId: 'ac2', name: 'acme-eu', nameGeneration: 1, status: 'forbidden', reason: 'The account lacks permission for this operation', vmCount: 0 },
      ] });
    }
    return ok({ vms: unmanagedVms, accounts: [
      { accountId: 'ac1', name: 'acme-prod', nameGeneration: 1, status: 'ok', vmCount: unmanagedVms.filter((v) => v.accountId === 'ac1').length },
      { accountId: 'ac2', name: 'acme-eu', nameGeneration: 1, status: 'forbidden', reason: 'The account lacks permission for this operation', vmCount: 0 },
      { accountId: 'ac3', name: 'contoso-dev', nameGeneration: 2, status: 'ok', vmCount: unmanagedVms.filter((v) => v.accountId === 'ac3').length },
    ] });
  }
  if (path === '/mt/governance/adopt' && method === 'POST') {
    if (!can('vm.lifecycle', role)) return err(403, 'forbidden');
    const b = body as { accountId?: string; azureId?: string; operationId?: unknown };
    const key = `${b.accountId}|${b.azureId?.toLowerCase()}`;
    if (b.operationId !== undefined) {
      if (typeof b.operationId !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(b.operationId)) return err(400, 'invalid operationId');
      const receipt = ownershipReceiptFor(key, b.operationId, 'adopt', sc);
      return receipt ? ok(receipt) : err(404, 'ownership operation not found');
    }
    const vm = unmanagedVms.find((v) => v.azureId === b.azureId);
    if (!vm) return err(404, 'not_found');
    // account binding (A2): adoption must go through the SAME account that discovered the VM
    if (!b.accountId || vm.accountId !== b.accountId) return err(400, 'azureId subscription does not match the named account');
    if (!vm.isSpot) return err(400, 'spot-only — a non-spot (Regular) VM cannot be adopted'); // SPOT-ONLY by design
    rememberOwnershipReceipt(key, sc, { operationId: newMockOperationId(), request: 'adopt', outcome: 'adopted' });
    unmanagedVms = unmanagedVms.filter((v) => v.azureId !== b.azureId);
    audit('adopt', 'user:admin', `adopted ${vm.name} (${vm.size}) — managedBy tag added`, {});
    return ok({ ok: true });
  }

  // ---- accounts ----

  // ---- users / RBAC ----
  // Platform USER management is a PLATFORM-admin route on the real server (users.controller @Roles('admin') on the
  // platform role), so the mock gates it on the platform switch, never the org role (same-model falsification T11).
  if (path === '/users' && method === 'GET') {
    if (!getPlatformAdmin()) return err(403, 'forbidden');
    return ok(db.users);
  }
  {
    const id = matchId(path, '/users', '/role');
    if (id && method === 'PUT') {
      if (!getPlatformAdmin()) return err(403, 'forbidden');
      const u = db.users.find((x) => x.id === id);
      if (!u) return err(404, 'not_found');
      const newRole = (body as { role: string }).role;
      const admins = db.users.filter((x) => x.role === 'admin');
      if (u.role === 'admin' && newRole !== 'admin' && admins.length === 1) return err(409, 'cannot demote the last admin');
      u.role = newRole;
      audit('user-role', 'user:admin', `${u.username} → ${newRole}`, {});
      return ok(u);
    }
  }
  {
    const id = matchId(path, '/users');
    if (id && method === 'DELETE') {
      if (!getPlatformAdmin()) return err(403, 'forbidden');
      const u = db.users.find((x) => x.id === id);
      if (u?.role === 'admin' && db.users.filter((x) => x.role === 'admin').length === 1) return err(409, 'cannot remove the last admin');
      db.users = db.users.filter((x) => x.id !== id);
      audit('user-remove', 'user:admin', id, {});
      return ok({});
    }
  }

  // ---- eviction history ----

  // ---- finance: per-account REAL financial overview (privileged read) ----

  return err(404, `mock: no handler for ${method} ${path}`);
}

/**
 * Reset ALL mutable mock session state so a test run is order-independent (codex #5.4): re-seed `db` (vms /
 * accounts / audit / users / budgets) and clear every per-VM handler map + the onboarding/billing session state.
 * Intended for test `beforeEach`; the live mock app never calls this (it relies on session persistence).
 */
export function resetMockState(): void {
  resetDb(); // …which also returns the org budget (db.orgBudget) to the scenario's seed
  for (const k of Object.keys(mockProjectBudgets)) delete mockProjectBudgets[k];
  for (const k of Object.keys(mockTagBudgets)) delete mockTagBudgets[k];
  mockExpressAccounts.length=0;
  expressFixtureAccounts=seedExpressFixtures();
  for(const id of Object.keys(mockExpressAttempts))if(id!=='ea-handoff-demo')delete mockExpressAttempts[id];
  for(const id of Object.keys(mockExpressDiscovery))delete mockExpressDiscovery[id];
  attemptFacts.clear(); // the demo setups' facts are re-seeded by express-remediation.ts's reset, which runs after this
  mockInteractiveConnections = undefined;
  try { sessionStorage.removeItem(interactiveMockStorage); } catch { /* Mock-only storage policy. */ }
  for (const m of [vmNet, vmSnaps, vmSchedule, vmKeepAwake, vmIdle, vmAccess]) m.clear();
  createdDomainBoxes.length = 0; // UI-F-008: the wake addresses creates mapped
  MOCK_DOMAINS.splice(0, MOCK_DOMAINS.length, ...SEEDED_DOMAINS.map((d) => ({ ...d }))); // UI-F-015: added/proved/removed domains
  mockDomainBoxes.splice(0, mockDomainBoxes.length, ...SEEDED_DOMAIN_BOXES); // …and the seeded mappings a remove dropped
  mockDomainChallenges.clear();
  resetDisks(); // the per-box disk store (disks.ts)…
  resetBoxLifecycle(); // …then the box operations and kept disks, seeded against the re-seeded boxes
  resetBoxTemplates(); // …and the box templates + create attempts
  resetOwnershipMock(); // …and the unfinished ownership operations the registry holds per box
  onboardingBinds.clear();
  onboardedAccounts.splice(0, onboardedAccounts.length);
  spAccounts.splice(0, spAccounts.length, ...seedSpAccounts());
  unmanagedVms = seedUnmanaged();
  mockRefundHolds = withRefundReviews(); mockRefundPreviews.clear(); mockRefundPreviewCounter = 10;
  mockBilling.planTier = DEFAULT_PLAN_TIER; // same seed as module init — reset must not produce an impossible 4-boxes-on-Free state (codex R1-F4)
  mockBilling.billingInterval = 'month'; // same seed as module init (see the note there)
  scenarioBillingSeeded = null; // …so a reset that KEEPS the scenario re-seeds it, instead of leaving the mock
                                // monthly while the switcher still says yearly
  pendingCheckoutTier = null;
  mockBilling.members.splice(0, mockBilling.members.length, { userId: 'u-admin', role: 'org-admin' });
  mockOrgSecurity.cidrs = [];
  sshKeysStore = seedSshKeys();
  sshChallenges.clear();
  // The event-source list is session-mutable (create/disable cascade into it), so it re-seeds like everything
  // else here: a test that disables a source must not leave it disabled for the next one.
  mockEventSources.splice(0, mockEventSources.length, ...MOCK_EVENT_SOURCES);
  seedObserve();
}
