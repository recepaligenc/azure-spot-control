// Mock dataset — ONE consistent source that every screen reads (PROTOTYPE-PLAN §1).
// Mutations update these in place so flows actually work on mock data.
import type { Account, AuditEntry, BoxEnvironmentV1, Vm } from '@idlezero/contracts';

const GUID = '11111111-1111-1111-1111-111111111111';
/** The seeded accounts' subscription — the one ARM ids of their boxes' disks name (disks.ts). */
export const MOCK_SUBSCRIPTION_ID = GUID;
const iso = (minsAgo: number) => new Date(Date.now() - minsAgo * 60_000).toISOString();
const stopCorrection = (): AuditEntry & { vmId: string } => ({
  id: 'stop-correction-sample', actor: 'system:stop-cause', action: 'stop-cause-corrected',
  detail: 'Recovered after interrupted.', createdAt: iso(2), vmId: 'vm5',
  stopCause: { status: 'durable', revisionId: 'a'.repeat(64), groupId: 'b'.repeat(64), classification: 'interrupted',
    state: 'final', retired: false, recoveredAt: iso(2) },
});
const expiredCorrection = (): AuditEntry & { vmId: string } => ({
  id: 'stop-expired-sample', actor: 'system:stop-cause', action: 'stop-cause-corrected',
  detail: 'Required evidence passed the retention horizon.', createdAt: iso(3), vmId: 'vm2',
  stopCause: { status: 'durable', revisionId: 'd'.repeat(64), groupId: 'e'.repeat(64), classification: 'unresolved',
    state: 'final', retired: false, coverage: { horizon: new Date(Date.now() - 90 * 86400000).toISOString(), status: 'limited', reason: 'retention-horizon' } },
});
const sched = { enabled: true, openUk: '08:00', closeUk: '20:00', days: [1, 2, 3, 4, 5] };

let auditSeq = 100;
export function nextId(prefix = 'a'): string {
  auditSeq += 1;
  return `${prefix}${auditSeq}`;
}

// Factories build FRESH seed collections so the mutable mock collections can be re-seeded between tests
// (resetDb) — a green test must not depend on a prior test's mutations (order-independence).
// `environment` (UI-P1-003 wave 6): the purpose chosen in the create wizard — every seeded box carries one so the list and
// detail screens can show it in mock mode (a box created through the plain form simply has none).
type MockVm = Vm & { lastStartError?: string | null; environment?: BoxEnvironmentV1 };
const seedVms = (): MockVm[] => ([
  { id: 'vm1', environment: 'dev', azureId: '/x/vm1', name: 'spot-devbox-orion', project: 'orion', accountId: 'acc1', accountName: 'orion-dev', region: 'eastus', size: 'Standard_F8s_v2', priority: 'spot', maxPrice: -1, evictionPolicy: 'Deallocate', powerState: 'running', desiredState: 'running', manualOverride: 'run', manualOverrideUntil: null, schedule: { ...sched }, spotStartFailures: 0, capacityBlocked: false, quotaBlocked: false, evictedAt: null, quarantined: false, lastSeenAt: iso(1) },
  { id: 'vm2', environment: 'dev', azureId: '/x/vm2', name: 'spot-recovering', project: 'orion', accountId: 'acc1', accountName: 'orion-dev', region: 'eastus', size: 'Standard_F8s_v2', priority: 'spot', maxPrice: -1, evictionPolicy: 'Deallocate', powerState: 'deallocated', desiredState: 'running', manualOverride: 'run', manualOverrideUntil: null, schedule: { ...sched }, spotStartFailures: 1, capacityBlocked: false, quotaBlocked: false, evictedAt: iso(4), quarantined: false, lastSeenAt: iso(1) },
  // vm3 demos the DISTINCT 'spot_price_too_low' block (a capped bid the spot market exceeded) — NOT capacity (DOMAIN
  // §4: price ≠ capacity ≠ quota ≠ sku). `lastStartError` is the SafeVm-projection class the real toSafe carries.
  { id: 'vm3', environment: 'staging', azureId: '/x/vm3', name: 'spot-blocked', project: 'adl', accountId: 'acc2', accountName: 'adl-sandbox', region: 'eastus', size: 'Standard_F16s_v2', priority: 'spot', maxPrice: 0.2, evictionPolicy: 'Deallocate', powerState: 'deallocated', desiredState: 'running', manualOverride: 'run', manualOverrideUntil: null, schedule: { ...sched }, spotStartFailures: 6, capacityBlocked: false, quotaBlocked: false, lastStartError: 'spot_price_too_low', evictedAt: null, quarantined: false, lastSeenAt: iso(2) },
  { id: 'vm4', environment: 'prod', azureId: '/x/vm4', name: 'spot-idle-web', project: 'adl', accountId: 'acc2', accountName: 'adl-sandbox', region: 'westeurope', size: 'Standard_F8s_v2', priority: 'spot', maxPrice: -1, evictionPolicy: 'Deallocate', powerState: 'deallocated', desiredState: 'stopped', manualOverride: 'none', manualOverrideUntil: null, schedule: null /* the "no schedule — always-on / manual" demo; the Schedule card reads this same field (T10) */, spotStartFailures: 0, capacityBlocked: false, quotaBlocked: false, evictedAt: null, quarantined: true, lastSeenAt: iso(3) },
  // vm5 is the ONLY on-demand box in the mock, and it exists because the API operates them (owner decision D10 =
  // `ISLET`, 2026-09-09) while every other fixture here is spot — a mock that shows only spot makes an
  // on-demand box look unsupported. It carries NO bid ceiling (`maxPrice: null`): a ceiling is meaningless
  // without bidding, which is why the create path refuses one and `setMaxPrice` now refuses this box. It also
  // carries no eviction history, because eviction is a spot-only concept — not because nothing has happened.
  { id: 'vm5', environment: 'ci', azureId: '/x/vm5', name: 'ondemand-build-agent', project: 'adl', accountId: 'acc2', accountName: 'adl-sandbox', region: 'eastus', size: 'Standard_B4ms', priority: 'on-demand', maxPrice: null, evictionPolicy: 'Deallocate', powerState: 'running', desiredState: 'running', manualOverride: 'none', manualOverrideUntil: null, schedule: { ...sched }, spotStartFailures: 0, capacityBlocked: false, quotaBlocked: false, evictedAt: null, quarantined: false, lastSeenAt: iso(1) },
  // `lastStartError` is the SafeVm-projection DISTINCT spot-block class (capacity|quota|spot_price_too_low|
  // sku_region_unavailable) the real toSafe carries; it is additive to the base Vm doc here (mock-only demo field).
] as MockVm[]);
const seedAccounts = (): Omit<Account, 'health'>[] => ([
  { id: 'acc1', name: 'orion-dev', subscriptionId: GUID, subscriptionName: 'Azure subscription 1', tenantId: GUID, source: 'sp', isDefault: true, lastTokenOkAt: iso(2), lastError: null, secretExpiresAt: null, createdAt: iso(60 * 24 * 30) },
  { id: 'acc2', name: 'adl-sandbox', subscriptionId: GUID, subscriptionName: 'Pay-As-You-Go', tenantId: GUID, source: 'sp', isDefault: false, lastTokenOkAt: iso(5), lastError: null, secretExpiresAt: iso(-60 * 24 * 12), createdAt: iso(60 * 24 * 60) },
  { id: 'acc3', name: 'personal', subscriptionId: GUID, subscriptionName: 'JD Cloud', tenantId: GUID, source: 'sp', isDefault: false, lastTokenOkAt: null, lastError: 'auth_failed', secretExpiresAt: iso(60 * 24 * 3), createdAt: iso(60 * 24 * 90) },
] as Omit<Account, 'health'>[]);
const seedAudit = (): (AuditEntry & { vmId?: string; accountId?: string })[] => ([
  stopCorrection(), expiredCorrection(),
  { id: 'ev1', actor: 'system:eviction', action: 'evicted', detail: 'Standard_F8s_v2@eastus', createdAt: iso(4), vmId: 'vm2' },
  // vm1's real spot history for the box-detail card: one eviction three days ago, back seven minutes later.
  { id: 'ev5', actor: 'system:event-ingest', action: 'evicted', detail: 'Standard_F8s_v2@eastus', createdAt: iso(60 * 24 * 3), vmId: 'vm1' },
  { id: 'ev6', actor: 'system:event-ingest', action: 'recovered', detail: 'back after eviction', createdAt: iso(60 * 24 * 3 - 7), vmId: 'vm1' },
  { id: 'ev2', actor: 'user:admin', action: 'start', detail: 'manual run', createdAt: iso(30) },
  { id: 'ev3', actor: 'system:reconcile', action: 'capacity-blocked', detail: '6 failed spot starts', createdAt: iso(20) },
  { id: 'ev4', actor: 'system:schedule', action: 'stop', detail: 'window closed', createdAt: iso(60 * 12) },
] as (AuditEntry & { vmId?: string; accountId?: string })[]);
const seedUsers = () => ([
  { id: 'u1', username: 'admin', role: 'admin', lastActive: iso(2) },
  { id: 'u2', username: 'deniz', role: 'operator', lastActive: iso(120) },
  { id: 'u3', username: 'aylin', role: 'finops', lastActive: iso(60 * 5) },
  { id: 'u4', username: 'audit-bot', role: 'auditor', lastActive: iso(60 * 24) },
] as { id: string; username: string; role: string; lastActive: string | null }[]);

export const db = {
  accounts: [
    { id: 'acc1', name: 'orion-dev', subscriptionId: GUID, subscriptionName: 'Azure subscription 1', tenantId: GUID, source: 'sp', isDefault: true, lastTokenOkAt: iso(2), lastError: null, secretExpiresAt: null, createdAt: iso(60 * 24 * 30) },
    { id: 'acc2', name: 'adl-sandbox', subscriptionId: GUID, subscriptionName: 'Pay-As-You-Go', tenantId: GUID, source: 'sp', isDefault: false, lastTokenOkAt: iso(5), lastError: null, secretExpiresAt: iso(-60 * 24 * 12), createdAt: iso(60 * 24 * 60) },
    { id: 'acc3', name: 'personal', subscriptionId: GUID, subscriptionName: 'JD Cloud', tenantId: GUID, source: 'sp', isDefault: false, lastTokenOkAt: null, lastError: 'auth_failed', secretExpiresAt: iso(60 * 24 * 3), createdAt: iso(60 * 24 * 90) },
  ] as Omit<Account, 'health'>[], // health is derived on read (withHealth in handlers)

  vms: [
    { id: 'vm1', environment: 'dev', azureId: '/x/vm1', name: 'spot-devbox-orion', project: 'orion', accountId: 'acc1', accountName: 'orion-dev', region: 'eastus', size: 'Standard_F8s_v2', priority: 'spot', maxPrice: -1, evictionPolicy: 'Deallocate', powerState: 'running', desiredState: 'running', manualOverride: 'run', manualOverrideUntil: null, schedule: sched, spotStartFailures: 0, capacityBlocked: false, quotaBlocked: false, evictedAt: null, quarantined: false, lastSeenAt: iso(1) },
    { id: 'vm2', environment: 'dev', azureId: '/x/vm2', name: 'spot-recovering', project: 'orion', accountId: 'acc1', accountName: 'orion-dev', region: 'eastus', size: 'Standard_F8s_v2', priority: 'spot', maxPrice: -1, evictionPolicy: 'Deallocate', powerState: 'deallocated', desiredState: 'running', manualOverride: 'run', manualOverrideUntil: null, schedule: sched, spotStartFailures: 1, capacityBlocked: false, quotaBlocked: false, evictedAt: iso(4), quarantined: false, lastSeenAt: iso(1) },
    // vm3 demos the DISTINCT 'spot_price_too_low' block (a capped bid the spot market exceeded) — NOT capacity (DOMAIN
    // §4: price ≠ capacity ≠ quota ≠ sku). `lastStartError` is the SafeVm-projection class the real toSafe carries.
    { id: 'vm3', environment: 'staging', azureId: '/x/vm3', name: 'spot-blocked', project: 'adl', accountId: 'acc2', accountName: 'adl-sandbox', region: 'eastus', size: 'Standard_F16s_v2', priority: 'spot', maxPrice: 0.2, evictionPolicy: 'Deallocate', powerState: 'deallocated', desiredState: 'running', manualOverride: 'run', manualOverrideUntil: null, schedule: sched, spotStartFailures: 6, capacityBlocked: false, quotaBlocked: false, lastStartError: 'spot_price_too_low', evictedAt: null, quarantined: false, lastSeenAt: iso(2) },
    { id: 'vm4', environment: 'prod', azureId: '/x/vm4', name: 'spot-idle-web', project: 'adl', accountId: 'acc2', accountName: 'adl-sandbox', region: 'westeurope', size: 'Standard_F8s_v2', priority: 'spot', maxPrice: -1, evictionPolicy: 'Deallocate', powerState: 'deallocated', desiredState: 'stopped', manualOverride: 'none', manualOverrideUntil: null, schedule: sched, spotStartFailures: 0, capacityBlocked: false, quotaBlocked: false, evictedAt: null, quarantined: true, lastSeenAt: iso(3) },
    // vm5 is the ONLY on-demand box in the mock, and it exists because the API operates them (owner decision D10 =
    // `ISLET`, 2026-09-09) while every other fixture here is spot — a mock that shows only spot makes an
    // on-demand box look unsupported. It carries NO bid ceiling (`maxPrice: null`): a ceiling is meaningless
    // without bidding, which is why the create path refuses one and `setMaxPrice` now refuses this box. It also
    // carries no eviction history, because eviction is a spot-only concept — not because nothing has happened.
    { id: 'vm5', environment: 'ci', azureId: '/x/vm5', name: 'ondemand-build-agent', project: 'adl', accountId: 'acc2', accountName: 'adl-sandbox', region: 'eastus', size: 'Standard_B4ms', priority: 'on-demand', maxPrice: null, evictionPolicy: 'Deallocate', powerState: 'running', desiredState: 'running', manualOverride: 'none', manualOverrideUntil: null, schedule: sched, spotStartFailures: 0, capacityBlocked: false, quotaBlocked: false, evictedAt: null, quarantined: false, lastSeenAt: iso(1) },
    // `lastStartError` is the SafeVm-projection DISTINCT spot-block class (capacity|quota|spot_price_too_low|
    // sku_region_unavailable) the real toSafe carries; it is additive to the base Vm doc here (mock-only demo field).
  ] as MockVm[],

  audit: [
    stopCorrection(), expiredCorrection(),
    { id: 'ev1', actor: 'system:eviction', action: 'evicted', detail: 'Standard_F8s_v2@eastus', createdAt: iso(4), vmId: 'vm2' },
    // vm1's real spot history for the box-detail card: one eviction three days ago, back seven minutes later.
    { id: 'ev5', actor: 'system:event-ingest', action: 'evicted', detail: 'Standard_F8s_v2@eastus', createdAt: iso(60 * 24 * 3), vmId: 'vm1' },
    { id: 'ev6', actor: 'system:event-ingest', action: 'recovered', detail: 'back after eviction', createdAt: iso(60 * 24 * 3 - 7), vmId: 'vm1' },
    { id: 'ev2', actor: 'user:admin', action: 'start', detail: 'manual run', createdAt: iso(30) },
    { id: 'ev3', actor: 'system:reconcile', action: 'capacity-blocked', detail: '6 failed spot starts', createdAt: iso(20) },
    { id: 'ev4', actor: 'system:schedule', action: 'stop', detail: 'window closed', createdAt: iso(60 * 12) },
  ] as (AuditEntry & { vmId?: string; accountId?: string })[],

  // The ORGANISATION-WIDE budget (the mock of MtBudgetService's 'all' row) — ONE source for GET /mt/budget, its PUT
  // and the derived budget alerts (GET /mt/alerts). `null` = the active scenario's seed (handlers.ts
  // `orgBudgetView`: $500 / 80% by default, none in `empty`); a PUT stores the org's own choice here.
  orgBudget: null as { target: number; thresholdPct: number } | null,

  users: [
    { id: 'u1', username: 'admin', role: 'admin', lastActive: iso(2) },
    { id: 'u2', username: 'deniz', role: 'operator', lastActive: iso(120) },
    { id: 'u3', username: 'aylin', role: 'finops', lastActive: iso(60 * 5) },
    { id: 'u4', username: 'audit-bot', role: 'auditor', lastActive: iso(60 * 24) },
  ] as { id: string; username: string; role: string; lastActive: string | null }[],
};

/**
 * Re-seed the mutable mock collections IN PLACE (same object references the handlers hold) so tests are
 * order-independent: a prior test that stopped a VM, deleted an account, or flipped a policy does not leak into
 * the next. The per-VM handler maps (idle/access/schedule/keep-awake) are cleared by the handlers' own
 * resetMockState (which calls this). The org budget returns to the scenario's seed.
 */
export function resetDb(): void {
  db.vms.splice(0, db.vms.length, ...seedVms());
  db.accounts.splice(0, db.accounts.length, ...seedAccounts());
  db.audit.splice(0, db.audit.length, ...seedAudit());
  db.users.splice(0, db.users.length, ...seedUsers());
  db.orgBudget = null;
}

/**
 * Append one activity-log row — the side-effect every mock mutation records (newest first). Shared by handlers.ts and
 * the route modules beside it, so every module writes the SAME row shape the activity log and the per-box slice read.
 */
export function audit(action: string, actor: string, detail: string | null, extra: Record<string, unknown> = {}): void {
  db.audit.unshift({ id: nextId('ev'), actor, action, detail, createdAt: new Date().toISOString(), ...extra });
}
