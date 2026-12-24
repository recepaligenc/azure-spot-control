/**
 * PURE (§3.6) — the ONE mapper from a stored `AccountDoc` to the capability-status input (design §4). Shared by the
 * accounts service (the Permissions API) AND the reconcile worker (power enforcement) so both derive `effective`
 * from exactly the same evidence — no second, drifting interpretation (§1.4). Type-only import of AccountDoc.
 */
import type { AccountDoc } from '../repos/accounts.repo';
import type { CapabilityEvidence } from './capability-status';
import { resolveCapabilityIntent } from './capability-migration';

/** Map a stored account doc to the pure capability-status input. `credentialFailing` = a currently failing sign-in
 *  (a transient — retained evidence stays effective within its age, never collapses to "no grant"). The intent is
 *  resolved LAST (needs the markers): the admin's stored choice, or the §7 fail-closed backfill for an un-migrated
 *  account, so existing accounts keep what they use and run-command stays off. */
export function capabilityEvidenceFromAccount(a: AccountDoc): CapabilityEvidence {
  const ev: CapabilityEvidence = {
    subscriptionId: a.subscriptionId,
    credentialGeneration: a.credentialGeneration ?? null,
    capabilityEvidence: a.capabilityEvidence,
    lastErrorCategory: a.lastErrorCategory,
    connectRoute: a.connectRoute,
    expressManifest: a.expressManifest ? { version: a.expressManifest.version, credentialGeneration: a.expressManifest.credentialGeneration } : null,
    scopeRg: a.scopeRg ?? null,
    lastRoleOkAt: a.lastRoleOkAt ?? null,
    lastRoleErrorCategory: a.lastRoleErrorCategory ?? null,
    lastCostOkAt: a.lastCostOkAt ?? null,
    lastCostErrorCategory: a.lastCostErrorCategory ?? null,
    lastMonitoringOkAt: a.lastMonitoringOkAt ?? null,
    lastMonitoringErrorCategory: a.lastMonitoringErrorCategory ?? null,
    declaredNetworkContributorAt: a.declaredNetworkContributorAt ?? null,
    declaredMonitoringReaderAt: a.declaredMonitoringReaderAt ?? null,
    credentialFailing: !!a.lastError,
    provenAt: a.provenAt,
    deniedAt: a.deniedAt,
    writeCheckAt: a.writeCheckAt,
    writeCheckDenied: a.writeCheckDenied,
    retryGrant: a.retryGrant,
  };
  ev.capabilityIntent = resolveCapabilityIntent(a.capabilityIntent, ev);
  return ev;
}
