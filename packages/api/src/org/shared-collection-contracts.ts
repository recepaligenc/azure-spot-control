/**
 * SHARED-COLLECTION ACCESS CONTRACTS (G1, from the X0b data-sink audit).
 *
 * WHY. Per-org tenant data is isolated PHYSICALLY — the collection name is the boundary (`OrgStore`). The ~31
 * SHARED collections are not: isolation there depends on each operation being written correctly. The audit found
 * that this distinction had never been written down, so "our isolation is structural" was being said about the
 * whole platform when it is true of one layer only (ORG-DATA-SINK-INVENTORY §3).
 *
 * WHY A DECLARED REGISTRY RATHER THAN A BLANKET RULE (codex): "every query carries an org predicate" is
 * unimplementable and would be abandoned — several of these collections are *deliberately* not org-filtered. The
 * mechanism differs PER OPERATION, so what a gate can honestly enforce is that every shared collection has a
 * DECLARED contract, and that a newly-introduced one fails the build until someone states which contract it is
 * under. The kept test (`shared-collection-contracts.spec.ts`) enumerates the collections actually referenced in
 * source and asserts coverage.
 *
 * WHAT THIS IS NOT (calibrated after codex G1-R1-1/8 — the first version overclaimed). It does not prove any given
 * query is correct, and it does not make an undeclared collection IMPOSSIBLE: the gate discovers names by scanning
 * source for known call shapes, so an unusual form (a double-quoted or template-literal name, a computed access, a
 * new wrapper method) can still slip past. What it does is remove the ORDINARY path to silence — the shapes the
 * codebase actually uses are covered, and a false declaration is at least a visible, reviewable statement.
 */
export type AccessContract =
  /**
   * A — org-SCOPED: the org identity is either a query PREDICATE or the row's PRIMARY KEY. Widened from
   * "an orgId predicate" (codex G1-R3-1) because several collections key the row BY the org — e.g. `subscriptions`
   * and `checkout_reservations` use `_id = rootOrgId`, which is the same invariant reached a different way.
   */
  | 'org-filtered'
  /** B — an opaque internal id resolved first, then ownership verified. NEVER "filter by org". */
  | 'opaque-id-then-ownership'
  /** C — intentional global uniqueness: queried by the unique key on purpose; the answer must not disclose another company's record. */
  | 'global-uniqueness'
  /** D — keyed by user or session, not by org. */
  | 'user-or-session-scoped'
  /** E — a shared cache keyed by a cloud identifier with no org key; correctness depends on the B2 decision. */
  | 'subscription-keyed-cache'
  /** F — keyed by an EXTERNALLY supplied identifier that must be verified before it is trusted. */
  | 'external-verified-key'
  /** G — platform/structural data that is global by definition (the org graph itself, vendor-side records). */
  | 'structural-global'
  /**
   * H — keyed by a DETERMINISTIC compound subject built from the authenticated context (org/user/key identity in
   * the `_id`). Distinct from B: nothing opaque is resolved first, and there is no separate ownership lookup — the
   * key IS the subject, so correctness depends on the key being constructed only from authenticated values.
   */
  | 'authenticated-compound-key'
  /**
   * I — a holder/lease token guards MUTATION after the row is addressed by a known key. Not tenant-record
   * ownership verification; a CAS lease. Declared separately so it is not mistaken for contract B.
   */
  | 'lease-token';

export interface SharedCollectionContract {
  collection: string;
  /** Some collections carry more than one contract because different OPERATIONS have different invariants. */
  contracts: readonly AccessContract[];
  /** Why — the operation shape that justifies the contract, with the evidence that established it. */
  note: string;
}

export const SHARED_COLLECTION_CONTRACTS: readonly SharedCollectionContract[] = [
  // ── structural: the org graph and vendor-side platform records ────────────────────────────────────────────────
  { collection: 'orgs', contracts: ['structural-global'], note: 'the org nodes themselves' },
  { collection: 'org_closure', contracts: ['structural-global'], note: 'ancestor/descendant edges' },
  { collection: 'memberships', contracts: ['structural-global', 'user-or-session-scoped'], note: 'user ↔ org ↔ role; unique (userId, orgId)' },
  { collection: 'users', contracts: ['structural-global'], note: 'platform users' },
  { collection: 'org_seat_locks', contracts: ['structural-global'], note: 'plan-limit lock keyed <billingRoot>:servers' },
  { collection: 'platform_refunds', contracts: ['structural-global'], note: 'vendor billing' },
  { collection: 'platform_jobs', contracts: ['structural-global'], note: 'vendor job state' },
  { collection: 'platform_audit', contracts: ['structural-global'], note: 'vendor-side audit with targetOrgId' },
  { collection: 'installation', contracts: ['structural-global'], note: 'one row about the installation itself: which generation of database logins it uses. Written only by infra/mongo/db-init.js; the API reads it (mongo.service.ts loginEvidence) before it makes a connection with the IdleZero names. No tenant data' },
  { collection: 'platform_locks', contracts: ['structural-global'], note: 'vendor job locks' },
  { collection: 'billing_admission_meta', contracts: ['structural-global'], note: 'billing-admission.repo.ts activationAt(): one immutable v1 activation timestamp for classifying new versus legacy billing roots; no tenant-owned payload, no TTL' },
  { collection: 'event_dedupe', contracts: ['external-verified-key'], note: 'ingest de-duplication barrier' },
  // ---- DISCOVERED 2026-09-08 by teaching this gate to resolve constants (finding
  // `shared-collection-gate-blind-to-constants`). Both are reached as `registryCollection(CONST)`, and neither
  // `express_` nor `ingest_` was on the old constant-declaration prefix whitelist — so both were LIVE cross-org
  // collections that the sweep never saw and that therefore never had to be declared. That is the exact silence
  // this gate exists to remove, and it was not hypothetical.
  {
    collection: 'express_oauth_states',
    contracts: ['opaque-id-then-ownership'],
    note: 'express-connect OAuth state -> attempt routing table (express-oauth-state.repo.ts). GLOBAL by necessity: Entra returns the customer cross-site with no cookie, no session and no org, so resolving the org IS the job and an orgId filter here would be meaningless. `_id` is sha256(state) and never the state itself — mere possession of that value would authorise a callback, so only its digest is stored — and `consume()` spends it in one conditional findOneAndUpdate fenced on kind + unconsumed + unexpired; the ROW then supplies orgId and attemptId. Contract B exactly: an opaque id is resolved first, ownership comes from what it resolves to.',
  },
  {
    collection: 'ingest_deliveries_unmatched',
    contracts: ['structural-global'],
    note: 'the platform-level sink for inbound deliveries that never resolved to a tenant (ingest-delivery.repo.ts). It holds no tenant-owned row by construction — an unmatched delivery HAS no org, and inventing one would be worse than keeping it out of every org namespace (org-store.ts:43 records the same reasoning). Written upsert-by-_id, TTL-expired, and read by nothing org-filtered; the rejection observer deliberately does not turn it into an endpoint-existence oracle (T7).',
  },
  { collection: 'iac_artifacts', contracts: ['structural-global'], note: 'no orgId — selected globally by provider/tier/form or templateRef (codex R3-2)' },
  { collection: 'domain_projection_rejections', contracts: ['structural-global'], note: 'Malformed or unattributable Kafka ingress: topic/partition/offset and a fixed error code only, no tenant payload or credentials. No tenant namespace is selected from rejected input.' },

  // ── org-filtered management data ──────────────────────────────────────────────────────────────────────────────
  { collection: 'subscriptions', contracts: ['org-filtered', 'structural-global'], note: 'CORRECTED (codex G1-R3-1): keyed `_id = rootOrgId` (billing.service.ts:77,104,153) — the org IS the key, not a predicate. The vendor reconcile SWEEP reads it unfiltered (platform-reconcile-job.service.ts:44), which is the structural-global half' },
  { collection: 'billing_admission_roots', contracts: ['org-filtered', 'lease-token'], note: 'billing-admission.repo.ts: _id is the server-resolved billing-root org. ensure/locked/save address that root; a transactional version write serializes admissions and unused cancellation across replicas. Request-owned cancellation outcomes also check operationId; the platform reconciler may record confirmed cancellation by root and subscription without that holder token. Managed-use history and unresolved admissions/fences are durable, with no TTL; the explicit offline backfill preserves them' },
  { collection: 'event_sources', contracts: ['org-filtered', 'opaque-id-then-ownership'], note: 'management lists are org-filtered; the ingest path resolves an endpoint id BEFORE an org context exists (codex R3-1)' },
  { collection: 'agent_keys', contracts: ['opaque-id-then-ownership'], note: 'CORRECTED (codex G1-R3-1): every operation is a `_id = kid` lookup (agent-keys.repo.ts:70,79,89) — there is no org-filtered listing, so contract A does not apply' },
  { collection: 'activator_keys', contracts: ['opaque-id-then-ownership'], note: 'CORRECTED (codex G1-R3-1): a kid lookup whose row then validates the token claim (orgId/accountId) — `scope_mismatch` is exactly the ownership step (activator-token.ts:50). No org-filtered operation' },

  // ── opaque id, then ownership ─────────────────────────────────────────────────────────────────────────────────
  { collection: 'onboarding_binds', contracts: ['opaque-id-then-ownership'], note: 'bindId resolved from a callback; orgId on the row is the sole registration authority (T8)' },
  { collection: 'express_guest_sessions', contracts: ['opaque-id-then-ownership', 'org-filtered'], note: 'express-handoff.repo.ts guestSession(): sha256(opaque cookie) lookup requires unexpired and unrevoked state; ExpressHandoffController.resolve() then asserts the session belongs to its live org/attempt. Revocation explicitly filters orgId plus attemptId. A 20-minute TTL bounds retained rows, but expiry is also checked at read time; this cookie is not an application login' },
  { collection: 'vm_claim_receipts', contracts: ['org-filtered', 'authenticated-compound-key'], note: 'Bounded failed ownership receipts survive restoring absent/foreign prior shape. Key is executing org plus canonical ARM id, literal orgId filters; replay also binds original account/request/mirror. No public list or raw provider reason disclosure.' },
  { collection: 'rollback_unresolved_writes', contracts: ['org-filtered'], note: 'Private offline D2 operator archive of unresolved ledger entries. Every lookup/update carries executing orgId; no product route or public projection. Atomic with original-claim CAS, org audit and legacy conversion; raw intents/pollers remain restricted operator datastore.' },
  { collection: 'vm_claims', contracts: ['opaque-id-then-ownership'], note: "keyed by the lowercased azureId; the org/nonce on the row arbitrates the claim. Every filter carries `orgId` literally (the org-filter gate); the cross-org shapes are exactly two (design §13.3): a read of ANY organization's document is `{_id, orgId: {$exists: true}}` (orgId is on every shape), and the acquisition of an absent/released/unclaimed document is `{_id, state, gen, $or: [{orgId: O}, {state: {$in: ['released','unclaimed']}}]}`. The worker's generation fence is `{_id, gen: G, orgId: {$exists: true}}`. Registry access for ownership operations is `org/ownership/ownership.repo.ts` + `ownership-fence.ts`." },
  { collection: 'checkout_reservations', contracts: ['org-filtered', 'lease-token'], note: 'CORRECTED (codex G1-R1-3): the _id is the billing-ROOT org id, not an opaque reservation id (billing.service.ts:197,214); the random token is a lease/CAS guarding later mutation (billing.service.ts:237), not tenant-record ownership' },
  { collection: 'ssh_verify_slots', contracts: ['authenticated-compound-key'], note: 'CORRECTED (codex G1-R1-2): slot ids are DETERMINISTIC subjects built from the authenticated context — issuance constructs them before any challenge exists (ssh-possession.service.ts:145) and deletion reconstructs the key slot independently (:304). Not contract B: nothing opaque is resolved and no ownership lookup precedes it' },

  // ── intentional global uniqueness ─────────────────────────────────────────────────────────────────────────────
  { collection: 'domain_dns_budget', contracts: ['org-filtered'], note: 'UI-F-015 dns-check-budget.ts: per-org hourly counters and per-domain last-check rows; every _id begins with the executing org id (`<orgId>:hour:<n>`, `<orgId>:<domainId>`), so the org is the key. Counters and timestamps only, TTL-expired on `exp`; no route lists it' },
  { collection: 'domain_registry', contracts: ['global-uniqueness'], note: 'queried by domain on purpose; a uniqueness answer must not disclose another company record. G2 DONE — now reached through registryCollection(), which refuses an o_* namespace' },
  { collection: 'host_registry_global', contracts: ['global-uniqueness'], note: 'same as domain_registry; G2 DONE' },
  {
    collection: 'grant_connections_index',
    contracts: ['global-uniqueness'],
    note: 'the minimal cross-org view of who is attached to which grant, written in the SAME transaction as the per-org connection so the two cannot drift. Carries grant, connection, org and state and NOTHING else — a dependency COUNT needs no tenant id, scope or name, and a field nobody needs is a disclosure waiting for a careless caller. It exists because asking "would deleting this role break somebody else?" inside one org collection always answers "nobody", which is the dangerous answer',
  },

  {
    collection: 'azure_grants',
    contracts: ['global-uniqueness', 'external-verified-key'],
    note: "the shared Azure grant itself — one row per role assignment our automation identity holds, keyed by the COMPUTED grantAssignmentName. Platform-level because two of our customers may connect the same subscription and must share one assignment (owner: PAYLAŞIMLI, 2026-09-08), so an org-scoped copy would duplicate the fact or invent an owner for it. external-verified-key is the load-bearing half: the coordinates are observed in a directory the customer's administrator controls, and role-assignment names are caller-chosen — so the key is DERIVED from verified values (grant-identity.ts grantAssignmentName, over coordinates decideObservation has shape-checked) and never taken from what Azure reports, or an administrator could name an assignment after another company's row and land on it. The read is by (tenantId, scope), both server-recorded on the attempt at consent, so reaching another company's place needs an administrator of THAT directory to have consented first; and the row names nobody, so the answer discloses only coordinates already known inside that tenant",
  },

  {
    collection: 'azure_grant_places',
    contracts: ['global-uniqueness'],
    note: "one watermark row per (tenant, scope) the platform has observed, keyed by the normalised pair. It does TWO jobs and both are load-bearing: it orders observations — including an EMPTY one, which writes no grant row and so would otherwise leave a later-arriving older look free to resurrect a grant (review R11-02) — and it is the single document every observation and every bind writes, which is what makes those transactions CONFLICT instead of committing disjoint write sets that each believed itself alone (R11-01/R11-03; a transactional read takes no lock). It names no org and carries no coordinates beyond the place itself",
  },

  // ── user- or session-scoped ───────────────────────────────────────────────────────────────────────────────────
  { collection: 'user_ssh_keys', contracts: ['user-or-session-scoped'], note: 'a user personal public keys; deliberately spans that user orgs (org-store.ts:30)' },
  { collection: 'ssh_verify_challenges', contracts: ['org-filtered', 'user-or-session-scoped'], note: 'H REMOVED (codex G1-R2-1): the _id is RANDOM (`ch` + 12 bytes, ssh-possession.service.ts:133), not a deterministic compound subject, so contract H does not apply. PRECISED (codex G1-R1-5): the initial lookup binds scope+orgId+keyId+userId (:157), but the transactional consume/delete then address by _id alone (:236) and the delete cascade omits userId (:297) — so the invariant is full-bound authorization FIRST, id-only operations after' },
  { collection: 'sessions', contracts: ['user-or-session-scoped'], note: 'connect-mongo session store (app.setup.ts:38)' },
  { collection: 'gw_sessions', contracts: ['user-or-session-scoped'], note: 'gateway BFF session; carries activeOrgId (gateway/src/app.ts:237)' },
  { collection: 'azure_interactive_connections', contracts: ['user-or-session-scoped', 'org-filtered'], note: 'azure-interactive-connection.store.ts: the encrypted restart mirror of Microsoft connections (owner KEEP=STORE-ENCRYPTED, 2026-10-04). Read only at process start into the in-memory map, whose every lookup is keyed on (userId, orgId, session); deleted by id, by session eviction, or by the TTL on retainUntil (8 h). Tokens are CryptoService ciphertext.' },
  { collection: 'gw_kc_sessions', contracts: ['user-or-session-scoped', 'external-verified-key'], note: 'ADDED external-verified-key (codex G1-R1-4): local logout is session-scoped, but BACK-CHANNEL logout queries by kcSid or (iss,sub) after verifying an externally supplied logout token (gateway/src/routes/session.ts:192)' },
  { collection: 'idp_identities', contracts: ['external-verified-key', 'user-or-session-scoped'], note: 'ADDED user-or-session-scoped (codex G1-R5): the (iss,sub) lookup uses a VERIFIED token pair (gateway/src/org-directory.ts:72), but provisioning also queries by the INTERNAL userId (:171) — a second operation with a different invariant' },

  // ── external verified key ─────────────────────────────────────────────────────────────────────────────────────
  { collection: 'stripe_events', contracts: ['external-verified-key'], note: 'findOne({_id: eventId}) is a global idempotency barrier; rootOrgId is bound AFTER webhook verification, so an org-filter invariant would misdescribe it (codex R3-3)' },
  { collection: 'oidc_identities', contracts: ['external-verified-key', 'user-or-session-scoped'], note: 'ADDED user-or-session-scoped (codex G1-R5): the primary path is the unique (tid,oid) from a validated id_token, never email-linked (T5) — but `findByUserId` (auth/oidc/oidc-identity.store.ts:38) queries by internal user id' },

  // ── subscription-keyed shared cache (depends on the B2 decision) ──────────────────────────────────────────────
  { collection: 'vm_sku_catalog', contracts: ['subscription-keyed-cache'], note: 'keyed (subscriptionId, region), no org key (pricing/vm-size-catalog.service.ts:41)' },
  { collection: 'vm_region_catalog', contracts: ['subscription-keyed-cache'], note: 'keyed by subscriptionId alone (pricing/region-catalog.service.ts:38)' },

  // ── worker state ─────────────────────────────────────────────────────────────────────────────────────────────
  { collection: 'worker_heartbeats', contracts: ['structural-global'], note: 'per-org worker liveness state (worker-heartbeat.repo.ts). One document per org keyed by orgId, outside per-org tenant isolation. Used by M11 observability seam to report per-org reconcile health' },
];

/** Lookup helper. Returns undefined for an UNDECLARED collection — which the kept test turns into a failure. */
export function contractFor(collection: string): SharedCollectionContract | undefined {
  return SHARED_COLLECTION_CONTRACTS.find((c) => c.collection === collection);
}
