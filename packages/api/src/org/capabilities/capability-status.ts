/**
 * PURE domain (§3.6) — derive the per-account capability status from the EXISTING evidence markers + the admin
 * intent, per the converged design (design/CAPABILITY-MANAGEMENT-DESIGN.md §4). NO I/O: same inputs → same output,
 * so the whole intent∧grant model is unit-testable without standing infra. This is the ONE detection authority.
 *
 * *(Corrected 2026-09-25, round-7 review: this line used to say "there is no checkAccess and no new Azure
 * permission (round-1 F5)". That was true when written and stopped being true when `writeCheckAt` /
 * `writeCheckDenied` landed — they ARE checkAccess results, consumed below. The sentence described the design's
 * first round, not the code underneath it.)*
 *
 *   effective(cap) = intent ∧ grantState ∈ {granted, declared} ∧ within CAP_EVIDENCE_MAX_AGE
 *
 * `granted` is only ever produced by the MATCHING evidence: a READ bundle by its live probe marker; a WRITE bundle
 * by a recorded successful mutation (`provenAt`) OR a fresh `writeCheckAt` — a checkAccess result that confirmed the
 * bundle's write actions without performing one. A read probe never proves a write (round-2 F3).
 *
 * *(The `writeCheckAt` half was added to the code and not to this sentence; corrected 2026-09-25 after round-8
 * review. Two stale claims in one header is why a comment that states a guarantee is worth re-reading when the
 * guarantee moves.)*
 */
// VALUE imports use the RELATIVE path (like role-catalog.ts) — the `@idlezero/contracts` alias resolves for tsc/ts-jest
// TYPE imports but NOT for the runtime container (node cannot resolve the alias), so a value import via the alias
// crashes the built api at startup (`Cannot find module '@idlezero/contracts'`). Types may use either; keep it uniform.
import { requiredCapability, type AzureCapabilityBundleKey } from '../../../../contracts/src/azure-permission-model';
import { EXPRESS_V1_CANNOT, installedExpressManifest } from '../mt-onboarding/express-role-definition';
import {
  CAP_EVIDENCE_MAX_AGE_MS_DEFAULT,
  TOGGLEABLE_CAPABILITIES,
  type CapabilityGrantState,
  type CapabilityProbeHealth,
  type CapabilityStatusV1,
  type CapabilityIntentV1,
  type ToggleableCapabilityKey,
  type CapabilityEvidenceMapV1,
  type CapabilityVerificationV1,
  type CapabilityProofV1,
} from '../../../../contracts/src/capability-intent';

/** The minimal slice of an account this pure function reads (a subset of AccountDoc — keeps it infra-free). */
export interface CapabilityEvidence {
  subscriptionId?: string;
  credentialGeneration?: number | null;
  capabilityEvidence?: CapabilityEvidenceMapV1;
  lastErrorCategory?: 'auth_failed' | 'transient' | null;
  capabilityIntent?: CapabilityIntentV1;
  /**
   * WHICH onboarding route connected this account, where that changes what was granted.
   *
   * Only `'express'` is named, because it is the only route whose role WE author — and that role deliberately
   * contains no way to run code inside a machine (owner decision `RUNCOMMAND=HAYIR`, 2026-09-10). Every other
   * route attaches a role the customer chose, so what it covers is a question for the evidence markers below and
   * not for a field. Absent therefore means "read the evidence as usual", which is why this is a narrow named
   * exception rather than a general permissions oracle.
   */
  connectRoute?: 'express';
  /** GRANT-1 W4: the manifest the last express grant installed, bound to a credential generation. */
  expressManifest?: { version: number; credentialGeneration: number } | null;
  scopeRg?: string | null;
  // read-probe markers (a successful probe = the read grant is real)
  lastRoleOkAt?: Date | null; // VM Contributor: proves sign-in + LIST (a read) — NOT start/stop/create (a write)
  lastRoleErrorCategory?: 'forbidden' | 'unauthorized' | 'transient' | null;
  lastCostOkAt?: Date | null;
  lastCostErrorCategory?: 'forbidden' | 'unauthorized' | 'transient' | null;
  lastMonitoringOkAt?: Date | null;
  lastMonitoringErrorCategory?: 'forbidden' | 'unauthorized' | 'transient' | null;
  // declared-only grants (operator declaration for a write we cannot non-mutatingly probe)
  declaredNetworkContributorAt?: Date | null;
  declaredMonitoringReaderAt?: Date | null;
  // the parent credential health (a failing sign-in means we cannot re-verify — transient, not "no grant")
  credentialFailing?: boolean;
  // write-grant proof + denial + one-shot recovery (design §4/§5.2)
  provenAt?: Partial<Record<ToggleableCapabilityKey, Date>>;
  deniedAt?: Partial<Record<ToggleableCapabilityKey, Date>>;
  // checkAccess (authorization introspection) markers for WRITE bundles (design §15R). MUTUALLY EXCLUSIVE per bundle
  // by the write-time transitions. writeCheckAt = checkAccess confirmed all the bundle's write actions (a NON-mutating
  // proof → granted); writeCheckDenied = checkAccess returned NotAllowed (→ denied). A fresh denial (deniedAt OR
  // writeCheckDenied) precedes either positive proof; a fresh positive precedes a STALE denial.
  writeCheckAt?: Partial<Record<ToggleableCapabilityKey, Date>>;
  writeCheckDenied?: Partial<Record<ToggleableCapabilityKey, Date>>;
  retryGrant?: Partial<Record<ToggleableCapabilityKey, { nonce: string; at: Date }>>;
}

/** The role each bundle asks the operator to grant (the assigned-role canon label — display only). */
const ROLE_LABEL: Record<AzureCapabilityBundleKey, string | null> = {
  observe: 'Virtual Machine Contributor',
  power: 'Virtual Machine Contributor',
  'cost-billed': 'Cost Management Reader',
  monitoring: 'Monitoring Reader',
  create: 'VM + Network Contributor',
  network: 'Network Contributor',
  'run-command': 'Virtual Machine Contributor',
  // Tag writes are covered by VM Contributor at RG scope, same as `power` — the ROLE overlaps while the CAPABILITY
  // does not (§6b.1: the bundle is what an operator switches off as a unit, not what Azure role grants it).
  governance: 'Virtual Machine Contributor',
  events: null,
  introspect: 'Reader (Authorization read)', // non-user-facing support bundle (§15R); not in SURFACED, label for completeness
  // GRANT-1 (2026-10-08): bundles for operations the code already performed but no bundle declared. Labels follow
  // the built-in definitions as checked that day: VM Contributor holds virtualMachines/* and Authorization/*/read but
  // NOT snapshots; Network Contributor holds Microsoft.Network/*.
  maintain: 'Virtual Machine Contributor',
  snapshots: 'Disk Snapshot Contributor',
  bastion: 'Network Contributor',
  catalog: 'Reader (subscription)',
  'safety-reads': 'Virtual Machine Contributor',
  'provider-status': 'Reader (subscription)',
  'quota-request': 'Quota Request Operator',
  'operation-evidence': null, // separately declared regional read access; never infer an assigned role
  'boot-diagnostics': 'Virtual Machine Contributor', // virtualMachines/* includes retrieveBootDiagnosticsData/action
};

const READ_BUNDLES: AzureCapabilityBundleKey[] = ['observe', 'cost-billed', 'monitoring'];
const isFresh = (at: Date | null | undefined, now: number, maxAgeMs: number): boolean =>
  !!at && Number.isFinite(at.getTime()) && at.getTime() <= now && now - at.getTime() <= maxAgeMs;

function verificationFor(ev: CapabilityEvidence, key: AzureCapabilityBundleKey, now: number, maxAgeMs: number, g: DerivedGrant): CapabilityVerificationV1 {
  const cap = requiredCapability(key);
  const required = [...cap.actions, ...(key === 'create' ? requiredCapability('network').actions : [])];
  const subscription = ev.subscriptionId ? `/subscriptions/${ev.subscriptionId}` : null;
  const scope = subscription && (cap.scopeLevel === 'subscription' || !ev.scopeRg ? subscription : `${subscription}/resourceGroups/${ev.scopeRg}`);
  const generation = ev.credentialGeneration ?? null;
  const evidence = Object.values(ev.capabilityEvidence ?? {}).filter((p): p is CapabilityProofV1 => {
    if (!p || p.v !== 1 || p.credentialGeneration !== generation || !scope || typeof p.scope !== 'string'
      || !Array.isArray(p.actions) || !['allowed', 'denied'].includes(p.verdict)
      || !['authorization-check', 'operation', 'probe'].includes(p.source) || p.scope.toLowerCase() !== scope.toLowerCase()) return false;
    const at = Date.parse(p.checkedAt); const expires = Date.parse(p.expiresAt);
    return Number.isFinite(at) && at <= now && now - at <= maxAgeMs && Number.isFinite(expires) && expires >= now
      && expires >= at && p.actions.some((action) => required.includes(action));
  });
  const verifiedActions = required.filter((action) => evidence.some((p) => p.verdict === 'allowed' && p.actions.includes(action))
    && !evidence.some((p) => p.verdict === 'denied' && p.actions.includes(action)));
  const complete = required.length > 0 && verifiedActions.length === required.length;
  return { complete, requiredActions: required, verifiedActions, scope, credentialGeneration: generation, evidence,
    basis: evidence.length ? 'scoped-evidence' : g.lastSuccessAt ? (g.grantState === 'declared' ? 'declaration' : 'legacy-unscoped') : 'none',
    expiresAt: complete ? new Date(Math.min(...evidence.filter((p) => p.verdict === 'allowed').map((p) => Math.min(Date.parse(p.expiresAt), Date.parse(p.checkedAt) + maxAgeMs)))).toISOString() : null };
}

interface DerivedGrant {
  grantState: CapabilityGrantState;
  probeHealth: CapabilityProbeHealth;
  lastSuccessAt: Date | null;
  missing: string[];
  reason: string | null;
}

/** Derive one capability's grantState from the evidence (design §4 precedence: not-applicable → denied → age →
 *  matching-proof → declared → partial → missing). */
/**
 * NOTHING RAN, SO NOTHING IS MISSING (round-8 review, 2026-09-25 — the FOURTH place this class appeared).
 *
 * `missing` means "we asked Azure and the right is not there". When the account's CREDENTIAL is failing, nobody
 * asked: sign-in fails first and the capability probes never run, so there is no per-capability error category to
 * catch — and every earlier fix for this class keyed on one, which is exactly why none of them reached this path.
 * The row fell through to `missing`, and the screen told the customer to grant themselves a role that may well
 * already be there.
 *
 * An earlier closure of this class said it was fixed "as a CLASS in both branches". It was not: both branches that
 * HAD a category were fixed, and the branch where the probe never ran was never looked at. Written down rather than
 * quietly corrected, because the lesson is the sweep, not the line.
 */
const nothingRan = () => ({
  grantState: 'unknown' as const,
  probeHealth: 'failing' as const,
  lastSuccessAt: null,
  missing: [] as string[],
  reason: 'the account credential was rejected, so this was never checked — fix the credential first; it may already be granted.',
});

function deriveGrant(
  key: AzureCapabilityBundleKey,
  ev: CapabilityEvidence,
  now: number,
  maxAgeMs: number,
): DerivedGrant {
  // events is install-time — never a standing account grant (round-1 F12).
  if (key === 'events') return { grantState: 'not-applicable', probeHealth: 'unprobeable', lastSuccessAt: null, missing: [], reason: 'install-time only — not an account grant' };
  if (ev.lastErrorCategory === 'auth_failed') return nothingRan();

  /**
   * An express-connected subscription never granted run-command, so there is nothing here to probe, prove, deny or
   * re-verify — the action is absent from the role definition we author.
   *
   * `not-applicable` rather than `missing`, and the distinction is the whole point of the branch: `missing` tells
   * an operator to go and grant something, which on this route would send them looking for a role assignment that
   * is working exactly as designed. It sits FIRST, ahead of every evidence path, because a stale marker from
   * before a re-connection must not be able to report a capability we do not hold.
   */
  if (key === 'run-command' && ev.connectRoute === 'express') {
    return {
      grantState: 'not-applicable',
      probeHealth: 'unprobeable',
      lastSuccessAt: null,
      missing: [],
      reason: 'not part of the permissions an express connection grants',
    };
  }

  /**
   * GRANT-1 W4 — an express account still on manifest v1 CERTAINLY cannot use some bundles (`EXPRESS_V1_CANNOT`).
   * The installed manifest is a DECLARATION, so it yields to evidence: only a COMPLETE action-level proof — every
   * action the bundle requires today, at the bound scope, under the current credential generation, fresh — lets the
   * bundle through (e.g. an administrator added a role by hand). A bundle-level marker such as `provenAt` or
   * `writeCheckAt` from before the bundle grew does not count, and the result is `missing`, never the effective
   * `declared`. A v2 account skips this branch entirely, so a later denial still wins through the normal path.
   */
  let actionLevelProofAt: Date | null = null;
  if (ev.connectRoute === 'express' && installedExpressManifest(ev) < 2 && EXPRESS_V1_CANNOT[key]) {
    const proof = verificationFor(ev, key, now, maxAgeMs, { grantState: 'missing', probeHealth: 'ok', lastSuccessAt: null, missing: [], reason: null });
    if (!proof.complete) {
      return {
        grantState: 'missing',
        probeHealth: 'unprobeable',
        lastSuccessAt: null,
        missing: proof.requiredActions.filter((a) => !proof.verifiedActions.includes(a)),
        reason: expressV1Reason(EXPRESS_V1_CANNOT[key], ev.scopeRg),
      };
    }
    // The COMPLETE action-level proof counts as a positive proof of its own (AC7) — it does not also need the
    // bundle-level markers. It does NOT short-circuit: it joins the normal path below as one more positive, so every
    // prerequisite that path applies first — a rejected credential, a fresh denial, create's resource-group
    // requirement — still applies to it (build review round 2).
    actionLevelProofAt = new Date(Math.min(...proof.evidence.filter((p) => p.verdict === 'allowed').map((p) => Date.parse(p.checkedAt))));
  }

  const tkey = key as ToggleableCapabilityKey; // observe handled below; the rest are toggleable keys
  // deniedAt is a WRITE-bundle runtime denial (worker/route 403). It is handled inside the write precedence below
  // WITH FRESHNESS (impl review: a STALE runtime denial must not permanently outrank a fresh positive proof — §15R
  // F2). Read bundles never carry deniedAt.

  if (READ_BUNDLES.includes(key)) {
    // READ bundle: a successful live probe IS the grant.
    const okAt = key === 'observe' ? ev.lastRoleOkAt : key === 'cost-billed' ? ev.lastCostOkAt : ev.lastMonitoringOkAt;
    const cat = key === 'observe' ? ev.lastRoleErrorCategory : key === 'cost-billed' ? ev.lastCostErrorCategory : ev.lastMonitoringErrorCategory;
    const probeHealth: CapabilityProbeHealth = cat === 'transient' || ev.credentialFailing ? 'failing' : cat === 'forbidden' || cat === 'unauthorized' ? 'failing' : 'ok';
    // A CONFIRMED forbidden OR unauthorized is fail-closed (round-4 impl review): a fresh rejection must not leave
    // prior successful evidence effective. `transient` is NOT a rejection — it keeps the retained state (freshness).
    /**
     * COST `unauthorized` IS NOT A MISSING ROLE (2026-09-25, finding
     * `cost-unauthorized-prescribes-a-role-that-cannot-help`). `mt-accounts.service.ts` already says so in as many
     * words — "billed-cost access rejected by Azure Cost Management — not a role issue" — because the rejection
     * comes from the subscription's OFFER TYPE (sponsorship, student, classic CSP), which the connect wizard
     * itself warns can never use Cost Management. Folding it into `denied` made the Permissions screen print
     * "grant Cost Management Reader, then re-verify": work that cannot help, prescribed with confidence.
     *
     * `unknown` rather than `not-applicable`: the category alone does not PROVE an unsupported offer (a broken
     * authentication looks the same from here), and claiming "n/a" would be the opposite overreach. It stays
     * ineffective either way — a fresh rejection must not leave earlier success standing.
     */
    if (cat === 'unauthorized') {
      // EVERY probe derives `unauthorized` from `auth_failed` — the CREDENTIAL was rejected, not the role
      // (`probeRoleUsable`, the cost probe and the monitoring probe all say so in their own words). The first
      // version of this branch was keyed on `cost-billed` alone; the monitoring sibling still prescribed "grant
      // Monitoring Reader" for a broken credential, which round-5 review caught. Fixed as a CLASS this time.
      return { grantState: 'unknown', probeHealth, lastSuccessAt: okAt ?? null, missing: [],
        reason: key === 'cost-billed'
          ? 'Azure Cost Management rejected the request — not a role issue. Check the subscription offer type (sponsorship, student and classic CSP cannot use it) and the account credential.'
          : 'Azure rejected the credential — not a role issue. Re-check the account credential rather than granting a role.' };
    }
    // `unauthorized` is handled above and TypeScript now proves it: leaving it in this disjunct compiled to dead
    // code, which is how the monitoring sibling hid. `forbidden` is the one that really IS a missing role.
    if (cat === 'forbidden') return { grantState: 'denied', probeHealth, lastSuccessAt: okAt ?? null, missing: [], reason: 'access rejected by Azure (forbidden)' };
    if (!okAt) {
      // declared fallback for monitoring (the one read bundle with an operator declaration marker)
      if (key === 'monitoring' && ev.declaredMonitoringReaderAt) {
        const fresh = isFresh(ev.declaredMonitoringReaderAt, now, maxAgeMs);
        return { grantState: fresh ? 'declared' : 'unknown', probeHealth, lastSuccessAt: ev.declaredMonitoringReaderAt, missing: [], reason: fresh ? 'declared — not live-verified' : 'declaration is stale — re-verify' };
      }
      if (ev.credentialFailing) return nothingRan();
      return { grantState: 'missing', probeHealth, lastSuccessAt: null, missing: [ROLE_LABEL[key] ?? key], reason: 'not granted' };
    }
    if (!isFresh(okAt, now, maxAgeMs)) return { grantState: 'unknown', probeHealth, lastSuccessAt: okAt, missing: [], reason: 'last verification is stale — re-verify' };
    return { grantState: 'granted', probeHealth, lastSuccessAt: okAt, missing: [], reason: null };
  }

  /**
   * Inventory evidence is action-specific. Only credential rejection is shared across WRITE bundles;
   * a matching runtime/checkAccess write denial is handled separately below.
   *
   * BUT `unauthorized` IS NOT A ROLE REJECTION, here either (round-7 review — the THIRD place this class turned
   * up, after cost and monitoring). It comes from `auth_failed`: the credential was refused, so Azure never got
   * as far as evaluating RBAC. Reporting it as `denied` sent the operator to grant a role that is very possibly
   * already there. Both stay fail-closed — `unknown` is not effective — but only one of them tells the truth
   * about what to do next.
   */
  // Inventory 403 is evidence about VM read only. Independent write proofs/declarations survive it;
  // actual credential rejection below remains global, and a matching runtime/checkAccess denial still wins.
  if (ev.lastRoleErrorCategory === 'unauthorized') {
    return { grantState: 'unknown', probeHealth: 'failing', lastSuccessAt: null, missing: [],
      reason: 'Azure rejected the credential — not a role issue. Re-check the account credential rather than granting a role.' };
  }

  // FRESH DENIAL precedence (design §15R F2): a fresh runtime `deniedAt` (403) OR a fresh `writeCheckDenied`
  // (checkAccess NotAllowed) → denied, evaluated BEFORE the positive proofs (a coexisting FRESH denial always wins;
  // a fresh positive precedes a STALE denial, handled after the positives).
  const rtDenied = ev.deniedAt?.[tkey];
  const wcDenied = ev.writeCheckDenied?.[tkey];
  const rtDeniedFresh = !!rtDenied && isFresh(rtDenied, now, maxAgeMs);
  const wcDeniedFresh = !!wcDenied && isFresh(wcDenied, now, maxAgeMs);
  if (rtDeniedFresh) {
    const hasRetry = !!ev.retryGrant?.[tkey];
    return { grantState: 'denied', probeHealth: 'ok', lastSuccessAt: null, missing: [], reason: hasRetry ? 'access was denied — one retry authorized' : 'access denied by Azure (forbidden) — re-grant then retry' };
  }
  if (wcDeniedFresh) {
    return { grantState: 'denied', probeHealth: 'ok', lastSuccessAt: null, missing: [], reason: 'access denied by Azure (checkAccess NotAllowed) — re-grant then retry' };
  }

  // GRANTED via a NON-mutating checkAccess proof (writeCheckAt, §15R) OR a recorded successful mutation (provenAt).
  // For `create` the checkAccess proof is valid only with scopeRg set (F4 — checkAccess runs at the RG scope).
  const wcAt = ev.writeCheckAt?.[tkey];
  const checkGranted = !!wcAt && isFresh(wcAt, now, maxAgeMs) && (key !== 'create' || !!ev.scopeRg);
  const proven = ev.provenAt?.[tkey];
  const provenGranted = !!proven && isFresh(proven, now, maxAgeMs);
  // GRANT-1 W4: a complete action-level proof on an express v1 account, under the same create-scope rule as checkAccess.
  const actionProofGranted = !!actionLevelProofAt && (key !== 'create' || !!ev.scopeRg);
  if (checkGranted || provenGranted || actionProofGranted) {
    return { grantState: 'granted', probeHealth: ev.credentialFailing ? 'failing' : 'ok',
      lastSuccessAt: (checkGranted ? wcAt : provenGranted ? proven : actionLevelProofAt) as Date, missing: [], reason: null };
  }
  // a STALE denial (runtime deniedAt OR checkAccess writeCheckDenied), with no fresh positive above → unknown, never
  // a silent declared (§15R F2: a known denial that aged out is "re-verify").
  if ((rtDenied && !rtDeniedFresh) || (wcDenied && !wcDeniedFresh)) {
    return { grantState: 'unknown', probeHealth: 'ok', lastSuccessAt: null, missing: [], reason: 'a previous denial aged out — re-verify' };
  }

  if (key === 'create') {
    const hasScope = !!ev.scopeRg;
    const hasNet = !!ev.declaredNetworkContributorAt;
    if (hasScope && hasNet) {
      const fresh = isFresh(ev.declaredNetworkContributorAt, now, maxAgeMs);
      return { grantState: fresh ? 'declared' : 'unknown', probeHealth: ev.credentialFailing ? 'failing' : 'ok', lastSuccessAt: ev.declaredNetworkContributorAt ?? null, missing: [], reason: fresh ? 'declared — not live-verified' : 'declaration is stale — re-verify' };
    }
    const missing = [!hasScope ? 'scopeRg' : null, !hasNet ? 'Network Contributor' : null].filter(Boolean) as string[];
    return { grantState: hasScope || hasNet ? 'partial' : 'missing', probeHealth: 'ok', lastSuccessAt: null, missing, reason: `create needs ${missing.join(' + ')}` };
  }

  // power / run-command: declared iff VM Contributor is ASSIGNED (signalled by a current-generation lastRoleOkAt —
  // a weak signal that the role exists; the first successful mutation upgrades it to granted). Never granted by the read alone.
  if (ev.lastRoleOkAt && isFresh(ev.lastRoleOkAt, now, maxAgeMs)) {
    return { grantState: 'declared', probeHealth: ev.credentialFailing ? 'failing' : 'ok', lastSuccessAt: ev.lastRoleOkAt, missing: [], reason: 'declared — not live-verified' };
  }
  if (ev.lastRoleOkAt) return { grantState: 'unknown', probeHealth: 'failing', lastSuccessAt: ev.lastRoleOkAt, missing: [], reason: 'last verification is stale — re-verify' };
  if (ev.credentialFailing) return nothingRan();
  return { grantState: 'missing', probeHealth: 'ok', lastSuccessAt: null, missing: [ROLE_LABEL[key] ?? key], reason: 'not granted' };
}

/**
 * The single ENFORCEMENT predicate every capability-gated consumer (routes, the reconcile worker, background jobs)
 * calls at the service/Azure-port boundary BEFORE any Azure call (design §6). PURE. `effective` folds in intent ∧
 * grant ∧ freshness ∧ not-denied — so a disabled or ungranted capability is refused server-side, never by the UI.
 */
/**
 * GRANT-1 W4 reason for a bundle an older (v1) express connection certainly lacks. It states the CONFIRMED permissions,
 * never when the connection was made (the installed manifest also falls back to v1 for evidence from another
 * credential generation — review R5W2-N5), and names the remedy the connection can actually use: a whole-subscription
 * connection cannot be updated in place (owner answer SCOPE=RG), so it is told to connect again.
 */
export function expressV1Reason(cannot: string, scopeRg: string | null | undefined): string {
  return scopeRg
    ? `this connection's confirmed permissions do not include it (${cannot}) — update the permissions: an Azure administrator signs in again and approves the current set`
    : `this connection's confirmed permissions do not include it (${cannot}) — this connection covers a whole subscription, which cannot be updated in place: connect again and choose a resource group`;
}

export function isCapabilityEffective(
  ev: CapabilityEvidence,
  key: AzureCapabilityBundleKey,
  now?: number,
  maxAgeMs?: number,
): boolean {
  return capabilityStatus(ev, now, maxAgeMs).find((s) => s.key === key)?.effective ?? false;
}

/**
 * The bundles surfaced in the capability UI: the `observe` floor, every toggleable, and the `events` install-status.
 *
 * DERIVED, not hand-listed. Both of these were literal arrays, and adding `governance` proved why that fails
 * silently: the capability existed in the model, the intent map, the migration and the permissions view — and was
 * simply ABSENT here, so `capabilityStatus` never emitted a row for it and `isCapabilityEffective('governance')`
 * returned false forever. Nothing failed; the capability just did not exist where enforcement reads it. (Same drift
 * shape as `ConnectGrantRole.coversBundles`, found the same day.)
 */
const SURFACED: AzureCapabilityBundleKey[] = ['observe', ...TOGGLEABLE_CAPABILITIES, 'events'];
const TOGGLE: Record<string, boolean> = Object.fromEntries(TOGGLEABLE_CAPABILITIES.map((k: string) => [k, true]));

/** Derive the full per-account capability status list. PURE. `now`/`maxAgeMs` injected for testability. */
export function capabilityStatus(
  ev: CapabilityEvidence,
  now: number = Date.now(),
  maxAgeMs: number = CAP_EVIDENCE_MAX_AGE_MS_DEFAULT,
): CapabilityStatusV1[] {
  return SURFACED.map((key): CapabilityStatusV1 => {
    const cap = requiredCapability(key);
    const toggleable = TOGGLE[key] ?? false;
    // observe/events non-toggleable → intent always true; toggleables read the admin map (absent ⇒ fail-closed off).
    const intent = toggleable ? ev.capabilityIntent?.[key as ToggleableCapabilityKey] === true : true;
    const g = deriveGrant(key, ev, now, maxAgeMs);
    const verification = verificationFor(ev, key, now, maxAgeMs, g);
    const positive = verification.evidence.filter((p) => p.verdict === 'allowed');
    if (positive.length) g.lastSuccessAt = new Date(Math.min(...positive.map((p) => Date.parse(p.checkedAt))));
    // Keep the existing declared first-use policy without upgrading legacy/unscoped/partial facts to verified.
    if (g.grantState === 'granted' && !verification.complete) g.grantState = 'declared';
    const grantUsable = g.grantState === 'granted' || g.grantState === 'declared';
    const effective = intent && grantUsable;
    // When the grant is fine but the admin turned it off, the disclosed reason must say so (not a bare null).
    const reason = effective ? null : !intent && grantUsable ? 'disabled by admin (capability turned off)' : g.reason;
    return {
      v: 1,
      key,
      title: cap.title,
      toggleable,
      intent,
      grantState: g.grantState,
      effective,
      scopeLevel: cap.scopeLevel,
      requiredRole: ROLE_LABEL[key],
      missing: g.missing,
      probeHealth: g.probeHealth,
      lastSuccessAt: g.lastSuccessAt ? g.lastSuccessAt.toISOString() : null,
      reason,
      verification,
    };
  });
}
