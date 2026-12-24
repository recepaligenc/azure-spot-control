/**
 * The narrow named seams (§3.6) the Domains domain logic depends on — so the pure logic is cloud-agnostic and each
 * provider plugs in (Azure-first, mocked). TWO kinds of seam:
 *
 *  1. READ-ONLY probes (resolver / CAA / CT feed) — injected, MOCKED in tests. A live resolve of the OWNER's own
 *     domain is technically side-effect-free, but there are no DNS creds wired here, so the safe build always runs
 *     against a mocked resolver (design §8 note). These have working in-memory fakes for tests.
 *
 *  2. GATE-D WRITE ports (DnsWriter scope-A/scope-B · CertProvider ACME/managed · ConnectorRouting) — a LIVE
 *     customer-DNS change / real cert issuance / data-plane routing apply. These are owner/customer-run, money/
 *     irreversible, un-verifiable here. The default binding is a STUB that THROWS `not wired live (GATE-D)` so the
 *     safe slice can be built + tested end-to-end against the contract WITHOUT ever performing a live mutation
 *     (design §8 SAFE/GATE-D split; global §1.7 phase-independent money/irreversible stop).
 */

// ── DI tokens (TS interfaces have no runtime identity) ──────────────────────────────────────────────────────────
export const DNS_RESOLVER = Symbol('DNS_RESOLVER');
export const DNS_WRITER = Symbol('DNS_WRITER');
export const CERT_PROVIDER = Symbol('CERT_PROVIDER');
export const CONNECTOR_ROUTING = Symbol('CONNECTOR_ROUTING');

/** The marker every GATE-D stub throws — the integration/owner run swaps the binding for the live adapter. */
export const GATE_D_MESSAGE = 'not wired live (GATE-D)';

export class GateDNotWiredError extends Error {
  constructor(readonly operation: string) {
    super(`${GATE_D_MESSAGE}: ${operation}`);
    this.name = 'GateDNotWiredError';
  }
}

// ── 1. READ-ONLY resolver seam (TXT + CAA + NS) — MOCKED here ────────────────────────────────────────────────────
export interface ResolverAnswer {
  /** The authoritative TXT values for a name (empty = absent). */
  txt: string[];
  /** false = SERVFAIL / timeout / DNSSEC-bogus (indeterminate — hysteresis/fail-closed). */
  ok: boolean;
}
export interface DnsResolver {
  /** Resolve a TXT record from AUTHORITATIVE nameservers (not a poisonable recursive cache — design §4.2). */
  resolveTxtAuthoritative(name: string): Promise<ResolverAnswer>;
  /** The CAA records found per name on the tree walk (for the pre-issuance gate, §5.2′). */
  resolveCaaTree(domain: string): Promise<{ chain: Record<string, import('./cert-decision').CaaRecord[]>; ok: boolean }>;
  /** The domain's current authoritative NS set (NS-drift detection, §6). */
  resolveNs(domain: string): Promise<{ ns: string[]; ok: boolean }>;
  /** true only for a resolver that really asks DNS (UI-F-015 capability); absent/false = a stub that can never verify. */
  readonly live?: boolean;
}

// ── 2. GATE-D: DNS WRITE (scope-A challenge-write · scope-B routing record) — STUB throws ───────────────────────
export interface DnsWriter {
  /** scope-A: write the `_acme-challenge` TXT (issuance) — may be CNAME-delegated off-zone. GATE-D live. */
  upsertAcmeChallengeTxt(domain: string, value: string): Promise<void>;
  /** scope-A: write the `_spot-reverify` TXT — MUST be a DIRECT TXT in the authoritative zone (codex-r5). GATE-D. */
  upsertReverifyTxt(domain: string, value: string): Promise<void>;
  /** scope-B: the routing record (`*.<domain>` CNAME / apex ALIAS|A) — SEPARATE broader authority. GATE-D live. */
  upsertRoutingRecord(domain: string, recordType: 'CNAME' | 'ALIAS' | 'A', target: string): Promise<void>;
}

// ── 2. GATE-D: CERT issuance (ACME DNS-01 or cloud-managed) — STUB throws ───────────────────────────────────────
export interface CertProvider {
  /** Drive an ACME order for the SAN set (or request a cloud-managed cert). Live = a real ACME order + a real key
   *  on the activator (the vendor never holds the key). GATE-D. */
  requestCert(domain: string, sans: string[]): Promise<{ orderUrl: string }>;
  renew(orderUrl: string): Promise<{ orderUrl: string }>;
  status(orderUrl: string): Promise<{ state: string; notAfter?: string }>;
}

// ── 2. GATE-D: CONNECTOR routing apply (the data-plane activator) — STUB throws ─────────────────────────────────
export interface ConnectorRouting {
  /** Apply the desired routing table to the live activator (config reconcile, no redeploy). GATE-D data-plane. */
  applyRouting(orgId: string, accountId: string): Promise<void>;
}

// ── Default GATE-D stub bindings (THROW until the owner wires the live adapter) ──────────────────────────────────
export const gateDDnsWriter: DnsWriter = {
  upsertAcmeChallengeTxt: () => Promise.reject(new GateDNotWiredError('DnsWriter.upsertAcmeChallengeTxt')),
  upsertReverifyTxt: () => Promise.reject(new GateDNotWiredError('DnsWriter.upsertReverifyTxt')),
  upsertRoutingRecord: () => Promise.reject(new GateDNotWiredError('DnsWriter.upsertRoutingRecord')),
};

export const gateDCertProvider: CertProvider = {
  requestCert: () => Promise.reject(new GateDNotWiredError('CertProvider.requestCert')),
  renew: () => Promise.reject(new GateDNotWiredError('CertProvider.renew')),
  status: () => Promise.reject(new GateDNotWiredError('CertProvider.status')),
};

export const gateDConnectorRouting: ConnectorRouting = {
  applyRouting: () => Promise.reject(new GateDNotWiredError('ConnectorRouting.applyRouting')),
};

/**
 * The DEFAULT resolver binding for the safe build — a SAFE no-answer resolver (no live DNS wired here, design §8). It
 * returns `ok:true` with empty answers, so the verify path stays `verifying` (propagation lag, never falsely
 * `verified`) and CAA reads as a proven-absence permit ONLY against a deliberately-mocked tree in tests; the LIVE
 * authoritative resolver is the owner's GATE-D wiring. The integration stage swaps this for the real resolver adapter.
 */
export const safeNoAnswerResolver: DnsResolver = {
  live: false,
  resolveTxtAuthoritative: () => Promise.resolve({ txt: [], ok: true }),
  resolveCaaTree: () => Promise.resolve({ chain: {}, ok: true }),
  resolveNs: () => Promise.resolve({ ns: [], ok: true }),
};
