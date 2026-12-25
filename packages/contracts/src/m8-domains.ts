// M8 — Multi-domain, DNS & TLS, day-2 (the verified-domain authority) contracts.
// Build authority: design/track-b/m8-domains-DESIGN.md (Phase-1/GATE-B converged, codex "sufficient" round 6).
// Type-only shapes shared by api + web/mock; neither side owns the other (global §4.0). Versioned (`*V1`,
// `domain.*.v1` events) so an additive change is non-breaking and a shape change is a new version (design §3 / §3.8).
//
// The anti-collapse rule (DOMAIN §4 family, design §3.2): `verifying` / `verified` / `unverified` / `failed` /
// `released` are DISTINCT ownership states driving DIFFERENT operator actions + a DIFFERENT routing posture — never
// folded into one "bad" state. The TLS lifecycle (`none`/`pending`/`active`/`renewing`/`failed`) is metadata ONLY:
// no TLS private key field exists in any M8 shape — the key lives on the customer's activator (control/data-plane
// split, MULTI-CLOUD §1).

// ── Ownership lifecycle ─────────────────────────────────────────────────────────────────────────────────────────
export type DomainOwnership = 'verifying' | 'verified' | 'unverified' | 'failed' | 'released';
// `verifying`  = never proven yet (a fresh per-org claim; no global lock taken — design §4.1).
// `verified`   = proven + currently resolving the rotating re-verify nonce (holds the global slot).
// `unverified` = WAS verified, re-verify now FAILS (takeover/lapse) → routing DISABLED, global slot downgraded
//                `reclaimable` after grace (design §4.3). NOT the same as `failed`.
// `failed`     = the challenge ITSELF errored (malformed zone / unresolvable name) — distinct operator action.
// `released`   = the RETAINED RELEASE TOMBSTONE (codex-r4): an owner-released / past-grace-reclaimed claim. Terminal,
//                NON-re-assertable (the sweeper never recreates a lock from it); hidden from the active UI list.

/**
 * Which ownership states are LIVE — every state but the release tombstone. An org holds at most ONE live document per
 * domain (a partial unique index in each org's `domains` collection), while any number of tombstones may sit beside
 * it: a released domain can be registered again (2026-09-19 — until then the index covered tombstones too, so a
 * second registration failed with a duplicate-key 500).
 *
 * Classified in a record keyed by the union, so adding an ownership state does not compile until someone decides
 * whether it is live — the index and the register lookup both read this one list.
 */
const OWNERSHIP_IS_LIVE: Record<DomainOwnership, boolean> = { verifying: true, verified: true, unverified: true, failed: true, released: false };
export const LIVE_DOMAIN_OWNERSHIP: readonly DomainOwnership[] = (Object.keys(OWNERSHIP_IS_LIVE) as DomainOwnership[]).filter((o) => OWNERSHIP_IS_LIVE[o]);

export type DomainApexKind = 'subdomain' | 'apex';
export type DomainTlsStatus = 'none' | 'pending' | 'active' | 'renewing' | 'failed';
export type DnsRecordType = 'CNAME' | 'ALIAS' | 'A';
export type WildcardRecordState = 'pending' | 'present' | 'absent';
export type ReverifyMode = 'automated' | 'manual';

// ── The typed error taxonomy (design §7 — carries op + ids, sanitized, never collapsed) ─────────────────────────
export type DomainErrorCategory =
  | 'domain_taken' // another org proved control first (generic, no owner leak) — 409
  | 'bad_domain' // malformed / not a registrable name / apex+sub confusion / wildcard in input — 400
  | 'activator_target_unset' // the installation has no public address for custom domains, so none can be registered — 503
  | 'not_verified' // an op that requires ownership='verified' on a not-yet-verified domain — 409
  | 'verify_pending' // verify ran but the TXT is not yet resolvable (retry) — informational
  | 'verify_failed' // the challenge itself errored (malformed zone) — distinct from unverified
  | 'reverify_failed' // a once-verified domain's re-verify now fails (takeover/lapse)
  | 'reverify_rotation_unsatisfied' // the rotated re-verify nonce was not published in the cycle window
  | 'takeover_suspected' // NS-set change / sustained authoritative miss
  | 'host_taken' // the fully-qualified host maps in another org already — 409
  | 'dns_cred_missing' // the scope-A challenge-write cred is absent/expired
  | 'dns_cred_overbroad' // a cred wider than scope-A/scope-B was offered — rejected
  | 'acme_rate_limited' // the CA's issuance budget would be burned — back off
  | 'acme_failed' // a generic ACME order failure (sanitized)
  | 'caa_forbidden' // an explicit CAA forbids/omits our CA (candid)
  | 'caa_indeterminate' // SERVFAIL/timeout/DNSSEC-bogus on the CAA lookup → no order (fail-closed, retry)
  | 'ct_unexpected_cert' // CT-log monitoring saw a cert M8 did not order
  | 'ns_drift' // the authoritative NS set changed
  | 'apex_misconfig' // apex CNAME'd / wildcard target drifted off the activator
  | 'provider_no_alias' // an apex domain on a provider that cannot ALIAS/ANAME
  | 'claim_lease_expired' // the request outlived its global host-claim lease and refused to commit — RETRYABLE (409)
  | 'cross_org' // a cross-org id reached a resolver (→ 404, never builds the foreign collection)
  | 'check_rate_limited'; // UI-F-015: too many live DNS checks (per domain / per org) — back off, retry later (429)

// ── Org-scoped views (the human path — design §3.2) ─────────────────────────────────────────────────────────────
export interface MtDomainV1 {
  id: string;
  domain: string; // canonical (IDNA/punycode-normalized, lowercased, LDH-only, ≤253B)
  accountId: string;
  ownership: DomainOwnership;
  apexKind: DomainApexKind;
  dns: { wildcardRecord: WildcardRecordState; recordType: DnsRecordType; target: string | null }; // target null = no address configured here
  tls: { status: DomainTlsStatus; notAfter?: string; renewDueAt?: string }; // cert LIFECYCLE only — NO key field exists
  lastVerifiedAt?: string;
  reverifyDueAt?: string;
  reverifyMode?: ReverifyMode;
  binding: string | null; // the bound account label for the UI (back-compat with the existing MtDomain.binding)
  /**
   * The hosts mapped under this domain, each with whether it actually routes (UI-F-009, additive + optional — present
   * on the list read). Read-only display data: host + box + state, never signing material or an upstream address.
   */
  boxes?: DomainBoxHostV1[];
}

/**
 * Whether a mapped host wakes its box. `active` = the activator holds an enabled, signed binding for this host → box
 * (the condition `MtActivatorService` checks before any wake). `pending` = mapped on a verified domain, but that
 * routing binding is not live (yet) — opening the host does NOT wake the box. `inactive` = routing is disabled: the
 * domain is no longer verified or the mapping is disabled. Only `active` may ever be presented as reachable.
 */
export type DomainBoxHostState = 'active' | 'pending' | 'inactive';

export interface DomainBoxHostV1 {
  host: string; // canonical <sub>.<domain>
  boxAzureId: string; // the box this host maps to — NEVER an address
  state: DomainBoxHostState;
}

export interface DomainChallengeV1 {
  recordName: string; // the challenge TXT name, in the generation the domain was registered with
  recordValue: string; // spot-verify=<nonce>  (the raw nonce is (orgId,domain)-bound + unguessable — design §5)
  expiresAt: string; // time-limited (default 24h)
}

/**
 * GET v1/mt/domains/capabilities (UI-F-015) — what this installation can actually do for domains, from the server's own
 * binding. `liveDnsCheck` is true only when a live authoritative DNS resolver is bound (DOMAINS_LIVE_DNS); otherwise a
 * domain stays `verifying` and can never be verified. A reader treats a missing or failed answer as false.
 */
export interface DomainCapabilitiesV1 {
  liveDnsCheck: boolean;
}

export interface BoxMappingV1 {
  host: string; // canonical <sub>.<domain>
  sub: string;
  boxAzureId: string; // the box this host maps to — NEVER an address (M6 derives the upstream from cloud truth)
  accountId: string;
  enabled: boolean;
  mappingRevision: number; // per-host monotonic, survives unmap/release (ordering anchor — design §2/§3.3)
}

// ── Events (versioned, async east-west — design §3.3) — M8 is the PRODUCER, M6 the consumer ─────────────────────
// Every event carries `eventId` (the at-least-once DEDUPE id) + `ownershipEpoch` (a monotonic per-DOMAIN counter,
// bumped on every OWNERSHIP transition); the box events additionally carry `mappingRevision` (a monotonic per-HOST
// counter for SAME-epoch ordering). Ordering rule M6 applies: (1) dedupe by `eventId`; (2) an ownership event with a
// ≤ `ownershipEpoch` than the applied tombstone is DROPPED (an `unverified` tombstone DOMINATES); (3) a box map/unmap
// is dropped if its `ownershipEpoch` < the domain's current epoch, and within an epoch the LATER `mappingRevision`
// per host wins. `at`/`correlationId` are trace/audit only — NEVER ordering.
export type DomainEventType =
  | 'domain.verified.v1'
  | 'domain.unverified.v1'
  | 'domain.box-mapped.v1'
  | 'domain.box-unmapped.v1'
  | 'cert.lifecycle.v1';

export interface DomainVerifiedEventV1 {
  type: 'domain.verified.v1';
  eventId: string;
  orgId: string;
  accountId: string;
  domainId: string;
  domain: string;
  ownershipEpoch: number; // monotonic — M6 drops ≤-epoch ownership events
  apexKind: DomainApexKind;
  correlationId: string;
  at: string;
}

export interface DomainUnverifiedEventV1 {
  type: 'domain.unverified.v1';
  eventId: string;
  orgId: string;
  domainId: string;
  domain: string;
  ownershipEpoch: number; // the tombstone epoch — DOMINATES lower-epoch enables
  reason: 'reverify-failed' | 'takeover-suspected' | 'released';
  correlationId: string;
  at: string; // M6 DISABLES the projected binding on consume
}

export interface DomainBoxMappedEventV1 {
  type: 'domain.box-mapped.v1';
  eventId: string;
  orgId: string;
  accountId: string;
  domainId: string;
  ownershipEpoch: number; // dropped if < the domain's current epoch
  mappingRevision: number; // per-host monotonic — later revision wins within an epoch
  host: string; // canonical <sub>.<domain>
  boxAzureId: string; // the box — NEVER an addr (M6 derives upstream from cloud truth)
  enabled: boolean;
  correlationId: string;
  at: string;
}

export interface DomainBoxUnmappedEventV1 {
  type: 'domain.box-unmapped.v1';
  eventId: string;
  orgId: string;
  domainId: string;
  ownershipEpoch: number;
  mappingRevision: number;
  host: string;
  correlationId: string;
  at: string;
}

export interface CertLifecycleEventV1 {
  type: 'cert.lifecycle.v1';
  eventId: string;
  orgId: string;
  domainId: string;
  domain: string;
  ownershipEpoch: number; // the "EVERY event carries ownershipEpoch" rule (codex-r2) — a stale cert event is dropped
  phase: 'order-requested' | 'issued' | 'renew-due' | 'failed';
  notAfter?: string;
  correlationId: string;
  at: string;
}

export type DomainEventV1 =
  | DomainVerifiedEventV1
  | DomainUnverifiedEventV1
  | DomainBoxMappedEventV1
  | DomainBoxUnmappedEventV1
  | CertLifecycleEventV1;

// ── The scoped/delegated DNS-credential instruction (the GET /dns-credential surface — NO secret echoed) ────────
// Two DISTINCT scopes (codex-r5): scope-A (challenge-write: _acme-challenge / re-verify TXT ONLY) vs scope-B
// (the routing record: *.<domain> CNAME / apex ALIAS/A). Neither is zone-admin; the vendor stores neither the cred
// nor the TLS key — only the delegation instruction (design §5 "over-broad DNS credential").
export interface DnsCredentialInstructionV1 {
  domain: string;
  scopeA: {
    acmeChallengeRecord: string; // _acme-challenge.<domain> — may be CNAME-delegated off-zone for issuance
    reverifyRecord: string; // the re-verify TXT name — MUST be a DIRECT TXT in the authoritative zone (codex-r5 r2)
    delegationMode: 'cname-delegation' | 'scoped-token'; // delegation preferred; a scoped token is the fallback
    note: string; // human instruction — NEVER a secret
  };
  scopeB: {
    routingRecord: string; // *.<domain> (subdomain) OR <domain> (apex)
    recordType: DnsRecordType;
    target: string | null; // the activator; null = no address configured on this installation
    note: string; // a manual one-time customer DNS change OR a distinct connector permission — never the scope-A token
  };
}
