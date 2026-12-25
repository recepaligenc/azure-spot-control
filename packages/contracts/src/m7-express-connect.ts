import { providerUncertain, refusalOf } from './express-provider-readiness';
// Express connect (Azure) — the Phase-2 contract for the flow the owner approved on 2026-07-27.
//
// THE APPROVED SHAPE, so the types can be read against the decision rather than guessed:
//   EXPRESS=YES · DISCOVERY=YES · APP=SHARED · DEFAULT=IAC · ROLE=OURS · TIERS=ALL · GCP=YES-LATER
// Full rationale in design/decisions/D-2026-07-26-oauth-auto-rbac.md (codex-converged, 7 rounds).
//
// WHAT THE OWNER ALSO REQUIRED, and why it shapes these types more than the gates do: permissions must be
// re-checked against Azure when an account is USED, because a customer may revoke or narrow them later. That is
// implemented as "a confirmed refusal is authoritative" rather than "ask before every call" (see
// CAPABILITY-MANAGEMENT-DESIGN.md §6b.4 for why the literal reading is not implementable as a guarantee). The
// consequence here: nothing in this contract may record a grant as PERMANENT. Every success is evidence with a
// timestamp, never a standing fact.
//
// Type-only. Owned by neither api nor web (§4.0 bidirectional isolation), versioned (`v`) so additions stay
// non-breaking.

/**
 * TWO SEPARATE OAUTH EXCHANGES — the single most load-bearing fact in this flow, and the one an earlier draft of
 * the decision got wrong (codex-R1 finding 2).
 *
 *  - `admin-consent` authorises our multi-tenant APPLICATION in the customer tenant and produces a service
 *    principal there. It does NOT hand us a token that can write RBAC.
 *  - `authorization-code` (scope `user_impersonation` against ARM) produces a DELEGATED token that acts as the
 *    signed-in person, and is what actually performs the role assignment.
 *
 * They are frequently done by DIFFERENT PEOPLE (§2.1's two-administrator problem), which is why the flow below has
 * a first-class waiting state rather than an error.
 */
export type ExpressExchange = 'admin-consent' | 'authorization-code';

/** Deployment readiness; never contains credentials or customer authorization evidence. */
export interface ExpressAvailabilityV1 {
  ready: boolean;
  reason: 'ready' | 'configuration-required' | 'permission-grants-disabled' | 'credential-storage-unavailable';
}

/**
 * Where an express connect attempt actually is. TOTAL — every state a caller must handle is named, so a UI cannot
 * fall through to a generic spinner or a dead end.
 *
 * `awaiting-subscription-admin` is the state §5.5 insists is not optional: consent succeeded but the signer lacks
 * `roleAssignments/write`, so the bind stays OPEN and a resumable link goes to someone who can finish it. Never a
 * dead end, and never a silent retry under another identity.
 */
export type ExpressConnectState =
  | 'not-started'
  | 'awaiting-admin-consent'
  | 'awaiting-subscription-admin'
  | 'granting'
  | 'partial'
  | 'cancellation-requested'
  | 'recovery-required'
  | 'granted'
  | 'failed'
  | 'abandoned';

/** Why an express attempt failed. Kept DISTINCT because each sends the operator somewhere different. */
export type ExpressFailureReason =
  /** Microsoft verified a personal identity but did not identify its Azure resource directory. */
  | 'azure-directory-required'
  /** The tenant admin declined, or consent was revoked before the grant ran. */
  | 'consent-declined'
  /** The signer authenticated but holds no `roleAssignments/write` at the target scope AND declined the handoff. */
  | 'no-role-assignment-right'
  /** The role definition we author was rejected (policy, name collision, or a tenant that forbids custom roles). */
  | 'role-definition-rejected'
  /** ARM refused the assignment write itself. */
  | 'assignment-refused'
  /** The observed assignment did not match the approved application, role or scope. */
  | 'grant-identity-mismatch'
  /** Azure did not answer, or answered unusably. NOT the same as a refusal — a refusal is a decision. */
  | 'provider-unavailable'
  /** OSS-P2-005: this installation can no longer prove that the IdleZero names are safe to use here. Resumable. */
  | 'names-not-ready'
  /** The customer abandoned the flow, or the resumable link expired. */
  | 'expired'
  /**
   * GRANT-1 W2: completion was refused because a connection for the SAME Azure target is already SAVED (checked inside
   * the completion transaction). Nothing is left to finish; this attempt's writes were identical and idempotent.
   */
  | 'superseded'
  /**
   * GRANT-1 W2 (build review round 4): another setup took over this target's lease after this one ran out of time, and
   * NO connection for the target was saved when this one stopped. The other setup may still fail, so this attempt stays
   * resumable. If the other setup did save meanwhile, "Finish setup" marks this attempt `superseded` instead of opening a
   * new setup; if it saves only after the new setup started, that setup's grant is refused as "already exists for this
   * Azure scope", pointing to the saved connection.
   */
  | 'taken-over'
  /** GRANT-1 W2: this setup's target lease ran out before its next Azure change; nothing further was started. */
  | 'timed-out'
  /**
   * API-F-002 (additive): another account took this connection's name between the setup-start name check and the
   * completion's insert (the organisation's unique account-name index refused it). Not an Azure outage.
   */
  | 'name-taken';

/**
 * The evidence an express grant leaves behind.
 *
 * `verifiedAt` is a TIMESTAMP, never a boolean, and that is the owner's live-recheck requirement expressed in the
 * type: a grant is evidence of what was true at a moment, and a customer can revoke it afterwards. A `granted: true`
 * field would encode exactly the permanence the requirement rejects.
 */
export interface ExpressGrantEvidenceV1 {
  v: 1;
  /** The role definition WE authored (ROLE=OURS) — held so a later conformance check can diff intent vs reality. */
  roleDefinitionId: string;
  /** The assignment GUID we created, derived deterministically from (scope, principalId, roleDefinitionId). */
  assignmentId: string;
  /** The ARM scope the assignment was written at. */
  scope: string;
  /** When the grant was last CONFIRMED against Azure. Freshness is the caller's to judge; this only records it. */
  verifiedAt: string;
  /**
   * The SECOND grant, when the customer's answer produced one (owner decision `SCOPE=RG+SUB`, 2026-09-10).
   *
   * The machine role sits on a resource group; cost and quota cannot, because the queries that answer "what is
   * this costing" are subscription-scoped in Azure and have nowhere narrower to live. So the express route asks
   * for two things at two widths, and they are recorded SEPARATELY rather than summed into one row — the wider
   * one is wider, and an evidence record that hid that would be the more comfortable lie.
   *
   * Optional because it is legitimately absent: a grant written at subscription scope in the first place needs no
   * second assignment, and an older record predates the split. Absent means "no separate cost grant", never
   * "unknown".
   */
  cost?: {
    roleDefinitionId: string;
    assignmentId: string;
    /** Always a whole subscription — that is the point of it, and the reason it is stated rather than inferred. */
    scope: string;
  };
  /** GRANT-1: which permission manifest this grant installed. Absent = manifest v1 (before GRANT-1). */
  manifest?: { version: 2; digest: string };
  /** GRANT-1 W3: one result per provider namespace, kept separate from the role results. */
  providers?: ExpressProviderResultV1[];
}

/**
 * One express connect attempt. `state` drives the wizard; the rest is what a resume or an audit needs.
 *
 * NOTE what is deliberately ABSENT: any credential, secret, or token. The express path exists partly because it
 * removes secret custody from onboarding — putting one in this contract would give it back.
 */
export interface ExpressConnectAttemptV1 {
  v: 1 | 2;
  attemptId: string;
  orgId: string;
  accountId: string;
  /** Original human label, so a directory recovery can restart the same pending account. */
  pendingAccount?: { name: string } | null;
  state: ExpressConnectState;
  /** Which exchange is outstanding, when one is. Null once both are done or the attempt ended. */
  pendingExchange: ExpressExchange | null;
  /**
   * True when THIS attempt actually reused an existing directory approval and skipped the consent round trip.
   *
   * It is on the attempt, not derived by the caller, because the reuse decision has exactly one owner — the
   * consent store's own predicate — and a surface that re-derives it will eventually disagree with it. U01 was
   * that disagreement: a directory listed as `verified` but missing its `verifiedAt` is NOT reusable, yet the
   * wizard read the boolean and told the customer no approval was needed.
   */
  reusedConsent?: boolean;
  /** Safe failure/recovery reason, also used for partial results and expired unfinished attempts. */
  failureReason: ExpressFailureReason | null;
  /**
   * The resumable handoff link's opaque id, present in `awaiting-subscription-admin`. An id rather than a URL so
   * the link's shape (and its expiry) stays a server concern, and so this contract cannot leak a live URL into a
   * log or a client that should not have it.
   */
  handoffId: string | null;
  /** Present once `granted`. */
  evidence: ExpressGrantEvidenceV1 | null;
  /**
   * The directory the consent actually happened in, as MICROSOFT reported it on the verified callback.
   *
   * Present so the surface can put it back to the operator — "you approved in this directory, is that the one you
   * meant?". A first connection does not ask for the directory up front; someone who administers several can
   * approve in the wrong one, and confirming what happened catches that without making anyone look up a GUID.
   */
  consentedTenantId: string | null;
  startedAt: string;
  updatedAt: string;
  authorizationUrl?: string;
  consentUrl?: string;
  /** Suggested by an owned interactive connection; Express re-discovers it before creating a preview. */
  suggestedScope?: string;
  scope?: string | null;
  preview?: ExpressGrantPreviewV2 | ExpressGrantPreviewV3 | null;
  retryable?: boolean;
  /**
   * True when "Finish setup" is available: the setup stopped as `partial` or `recovery-required`, has its directory
   * and scope recorded, and has not been resumed yet. Unlike `retryable` it does not need the setup's window or a
   * held token — resuming opens ONE new linked setup that needs a new Microsoft sign-in (and the approval page, which
   * is still always asked) (W4, 2026-10-04).
   */
  resumable?: boolean;
  /** The setup this one finishes, when it was opened by "Finish setup". */
  resumeOf?: string | null;
  /** The setup that finished this one. */
  resumedBy?: string | null;
  /**
   * `providerJournal` is a SEPARATE array on purpose (GRANT-1 W3): the pre-GRANT-1 server returns `journal` entries
   * unchanged and its screen formats each entry's `at`, so a provider entry inside `journal` would crash that screen
   * after a rollback. A separate array is invisible to the older code.
   */
  operation?: { status: string; journal: ExpressGrantJournalEntryV2[]; providerJournal?: ExpressProviderJournalEntryV1[] } | null;
}

export interface ExpressGrantPreviewV2 {
  v: 2;
  tenantId: string;
  clientId: string;
  scope: string;
  machineActions: readonly string[];
  costActions: readonly string[];
  costScope: string;
  digest: string;
}
/**
 * GRANT-1 (approved 2026-10-08) — the preview an administrator approves for permission manifest v2.
 *
 * The digest covers EVERYTHING the grant will do: manifest version, both role names and definition ids, both action
 * lists, the providers to register, the subscription and the machine scope; the grant recomputes it and refuses a
 * mismatch, so an approval can never be replayed against a different manifest. `machineActions`, `costActions` and
 * `costScope` keep their pre-GRANT-1 names so a rolled-back screen can still show what was asked.
 */
export interface ExpressGrantPreviewV3 {
  v: 3;
  manifestVersion: 2;
  tenantId: string;
  clientId: string;
  subscriptionId: string;
  /** Always a resource group for manifest v2 (owner answer SCOPE=RG). */
  scope: string;
  machineRole: { name: string; definitionId: string };
  subscriptionRole: { name: string; definitionId: string };
  machineBundles: readonly string[];
  subscriptionBundles: readonly string[];
  machineActions: readonly string[];
  costActions: readonly string[];
  costScope: string;
  /** Registered with the administrator's token when not registered; the app never unregisters them. */
  providers: readonly string[];
  /** What an older (v1) grant on this target still holds beyond v2 — it is never deleted, so it is shown. */
  retainedBeyondCurrent: readonly string[];
  digest: string;
}

/** What Azure said about a provider namespace when it was last read. `unreadable` = no valid answer, NOT "not registered". */
export type ProviderObservedStateV1 = 'NotRegistered' | 'Registering' | 'Registered' | 'Unregistering' | 'unreadable';
/** The outcome of one registration step. Only `observedState: 'NotRegistered'` from a valid read may say "not registered". */
export type ProviderRegistrationOutcomeV1 =
  | 'registered' | 'registering' | 'refused-unauthorized' | 'refused-forbidden' | 'throttled' | 'unavailable'
  | 'conflict' | 'malformed' | 'deferred' | 'unknown' | 'not-registered';

/** One provider step, journaled in `operation.providerJournal` (never in `journal`). */
export interface ExpressProviderJournalEntryV1 {
  kind: 'provider-registration';
  subscriptionId: string;
  namespace: string;
  observedState: ProviderObservedStateV1;
  observedAt: string;
  observedBy: 'administrator' | 'app';
  /** `sent-outcome-unknown`: the POST may have been accepted although no answer arrived. */
  dispatch: 'none' | 'sent' | 'sent-outcome-unknown';
  outcome: ProviderRegistrationOutcomeV1;
  /** Absolute time before which no new register request is sent (from Azure's Retry-After, never shortened). */
  retryNotBefore?: string;
  at: string;
  /**
   * Build review R7A-B3: `before-dispatch` marks the fenced checkpoint written immediately BEFORE a register request:
   * the request MAY have been sent until a later record settles it (its recorded answer, a valid reading, or a
   * `not-dispatched` record), so a lost answer — or a lost record of it — never reads as "not sent".
   * `not-dispatched` (R9): the step stopped after that checkpoint without sending (too little time left).
   */
  stage?: 'before-dispatch' | 'not-dispatched';
}

/** The per-namespace result carried on the evidence and the account, read by the screens. */
export interface ExpressProviderResultV1 {
  namespace: string;
  subscriptionId: string;
  observedState: ProviderObservedStateV1;
  outcome: ProviderRegistrationOutcomeV1;
  dispatch: ExpressProviderJournalEntryV1['dispatch'];
  observedAt: string;
  observedBy: 'administrator' | 'app';
  retryNotBefore?: string;
  /** An unresolved refusal that a later transient answer must not erase (GRANT-1 W3 precedence). */
  unresolvedRefusal?: 'refused-unauthorized' | 'refused-forbidden' | null;
  /**
   * When the NEWEST answer folded into this reading was recorded; the outcome and dispatch shown are that answer's.
   * Absent on a single fresh reading built without it; `observedAt` stands in.
   */
  asOf?: string;
  /**
   * Build review R9A-B1/B2 — each part of a combined reading keeps ITS OWN time, so combining is order-independent
   * (one time for the whole reading could not order its parts): the latest answer that showed progress (registered or
   * registering), the time of the refusal kept in `unresolvedRefusal`, the start of an unresolved "may have been sent",
   * and the latest record that settled a request (its answer, or the record that it was not sent). Derived from
   * `asOf` on a fresh reading; no stored reading predates these fields (provider readiness ships with them).
   */
  progressAt?: string;
  refusedAt?: string;
  uncertainSince?: string;
  settledAt?: string;
  /**
   * Review R12A-B1: set on a reading made by COMBINING readings (`mergeProviderResult`). Its parts above are then the
   * whole truth about it — never re-derived from the outcome it shows (which is the newest answer as given).
   */
  combined?: true;
}

/**
 * The plain sentence for one provider result. Chosen from the observation, never from the absence of one: "is not
 * registered" ONLY from a valid NotRegistered read with no later dispatch.
 */
export function providerResultLine(r: Pick<ExpressProviderResultV1, 'namespace' | 'observedState' | 'outcome' | 'dispatch' | 'retryNotBefore' | 'unresolvedRefusal'>
  & Partial<Pick<ExpressProviderResultV1, 'observedAt' | 'asOf' | 'uncertainSince' | 'settledAt' | 'combined'>>
  & { stage?: ExpressProviderJournalEntryV1['stage'] }): string {
  const ns = r.namespace;
  // 0. A journal step written just before a register request (R7A-B3): it says the request was ABOUT to be sent, so a
  //    history that ends here never reads as "nothing was sent".
  if (r.stage === 'before-dispatch') return `${ns} is not registered; a register request was about to be sent.`;
  if (r.stage === 'not-dispatched') return `${ns}: registration was postponed; no register request was sent.`;
  // 1. Confirmed registered — the only thing that supersedes an earlier refusal.
  // Only a CURRENT registered answer says "is registered"; a retained Registered observation behind a later failed read
  // is history, shown below as "last seen registered".
  // Only with no unresolved refusal (review R10A-B3: at a tie the refusal is kept, and the sentence must not hide it).
  if (r.outcome === 'registered' && !refusalOf(r)) return `${ns} is registered.`;
  // 2. An unresolved refusal is the diagnosis until a fresh confirmation clears it; a later transient answer never
  //    hides it (W3 precedence).
  // A combined reading's refusal is its `unresolvedRefusal` alone (its shown outcome may be a refusal it has since
  // cleared); a single fresh answer is its own refusal (review R12A-B1).
  const refusal = refusalOf(r);
  if (refusal === 'refused-forbidden') {
    return `${ns}: registration was refused — the administrator may not register providers on this subscription. Usually an Owner or Contributor on the subscription can; an Azure Policy or a deny assignment can still block it.`;
  }
  if (refusal === 'refused-unauthorized') {
    return r.dispatch === 'none'
      // Actor-neutral (review R5W1-B3 follow-up): this line also shows on the guest administrator's page, where "sign in
      // again" is not an action that page offers.
      ? `${ns}: the administrator's sign-in expired before registration; an administrator must sign in again to finish it.`
      : `${ns}: registration was refused — the administrator's sign-in expired; an administrator must sign in again to finish it.`;
  }
  // 3. "Sent" wording only with dispatch evidence.
  // "may have been": this covers a request whose answer was lost AND one whose record after the fenced step was lost
  // (review R8A-N1) — in neither case is it known that Azure received it.
  if (providerUncertain(r)) return `${ns}: a register request may have been sent; the outcome is unknown.`;
  // R16A-B1: a sentence that asks for action only where providerNeedsAction does. Behind a retained Registering or
  // Registered observation nobody needs to act, so a newer transient answer reads as "status unavailable (last seen …)".
  const progressSeen = r.observedState === 'Registering' || r.observedState === 'Registered';
  if (r.outcome === 'conflict' && !progressSeen) return `${ns}: registration was refused by Azure (conflict); try again later.`;
  if ((r.outcome === 'throttled' || r.outcome === 'deferred') && !progressSeen) {
    return `${ns}: registration was postponed${r.retryNotBefore ? ` until ${r.retryNotBefore}` : ''}.`;
  }
  if (r.outcome === 'registering') return `${ns} is registering; Azure finishes this by itself.`;
  if (r.observedState === 'Unregistering' && r.outcome === 'unknown' && r.dispatch === 'none') {
    return `${ns} is being unregistered by someone in Azure; it was left alone.`;
  }
  if (r.outcome === 'not-registered' && r.observedState === 'NotRegistered' && r.dispatch === 'none') return `${ns} is not registered.`;
  // 4. Everything else — an unreadable status, a malformed answer, an unknown with no dispatch — is NOT a verdict.
  //    A stale earlier observation is named as such rather than presented as current.
  const last = r.observedState === 'Registered' ? ' (last seen registered)' : r.observedState === 'Registering' ? ' (last seen registering)' : r.observedState === 'NotRegistered' ? ' (last seen not registered)' : '';
  return `${ns}: status unavailable${last}.`;
}

/**
 * GRANT-1 W4 — what the accounts screen needs to say about an express account. Present ONLY on express accounts.
 * `permissionsNeedUpdate` is a DECLARATION (the installed manifest is older than the current one); the per-capability
 * truth stays with the capability status, where live evidence outranks it.
 */
export interface MtAccountExpressStatusV1 {
  /** 1 when no manifest was recorded (connected before GRANT-1) or the record belongs to another credential generation. */
  installedManifestVersion: number;
  currentManifestVersion: number;
  permissionsNeedUpdate: boolean;
  /** True for an account connected to a WHOLE subscription: v2 is granted at a resource group only (SCOPE=RG). */
  updateRequiresNewConnection: boolean;
  /** One per provider the current manifest needs, as last recorded; empty when never observed. */
  providers: ExpressProviderResultV1[];
  /** True when a provider is not confirmed registered and is not simply still registering. */
  providerActionNeeded: boolean;
}

export interface ExpressGrantJournalEntryV2 {
  key: string;
  scope: string;
  roleDefinitionId: string;
  assignmentId: string;
  principalId: string;
  stage: 'planned' | 'definition-written' | 'assignment-written' | 'verified';
  ownership: 'unknown' | 'preexisting' | 'created';
  at: string;
}

/**
 * DISCOVERY=YES — the read-only sign-in that produces a TAILORED, pre-filled IaC script.
 *
 * Independent of express by design: worth building even if the express grant were never enabled, and reused by it
 * when it is. It reads the customer's environment and writes nothing.
 */
export interface DiscoveryResultV1 {
  v: 1;
  subscriptionId: string;
  /** Resource groups the signer can actually see — the scope choices we may honestly offer. */
  visibleResourceGroups: readonly string[];
  /** True when the signer holds `roleAssignments/write` somewhere in scope, so we can predict the handoff up front. */
  signerCanAssignRoles: boolean;
  /** Advisory role-definition/assignment preflight. Azure still enforces conditions and denies on every write. */
  grantPermissionStatus?: 'ready' | 'admin-required' | 'unknown';
  /** When this snapshot was taken. Same reasoning as `verifiedAt`: a snapshot, never a standing fact. */
  observedAt: string;
  /** All pages, with explicit selection. subscriptionId is empty until a selection is made. */
  subscriptions?: Array<{ subscriptionId: string; displayName: string }>;
  /**
   * GRANT-1 W3 — ADVISORY, per provider the manifest needs: its state and whether the signer may register it. Never
   * blocks the grant (only `grantPermissionStatus` does); `unknown` when the read failed.
   */
  providerRegistration?: Array<{ namespace: string; observedState: ProviderObservedStateV1; mayRegister: 'yes' | 'no' | 'unknown' }>;
}

/** Terminal states — an attempt in one of these will not progress without a new attempt. */
export const EXPRESS_TERMINAL_STATES: readonly ExpressConnectState[] = ['granted', 'failed', 'abandoned'] as const;

/** Is this attempt still live? Exported so a caller cannot re-derive the terminal set and drift from it. */
export function isExpressAttemptLive(state: ExpressConnectState): boolean {
  return !(EXPRESS_TERMINAL_STATES as readonly string[]).includes(state);
}
