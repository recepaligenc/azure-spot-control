/**
 * M6 wake — PURE domain decisions (§3.6: NO Azure/DB/HTTP I/O; the live tag/power/probe are INPUTS injected at
 * the edge). Authority: design/track-b/m6-activator-DESIGN.md §4 (health-gate), §5.1 (host canonicalization),
 * §5.2 (SSRF upstream deny-list), §2.2 (one spot-block enum). Trivially unit-testable + reproducible without
 * standing infra — a wake decision failure is debuggable from inputs alone.
 */
import { classifyProviderError } from '../providers/provider-error';
import { cidrContains, isValidCidr } from '../azure/cidr';
import type { SpotBlockClass } from '../../../contracts/src/m6-activator';

// --------------------------------------------------------------------------------------------------------------
// §5.1 Host canonicalization — deterministic, BEFORE any registry lookup. Whitelist over blacklist; fail closed.
// --------------------------------------------------------------------------------------------------------------
export type HostRejectReason =
  | 'multiple-host' // > 1 Host header
  | 'forwarded-host' // any X-Forwarded-Host present (the activator IS the edge)
  | 'sni-host-mismatch' // TLS SNI ≠ canonicalized Host
  | 'empty'
  | 'too-long' // > 253 bytes
  | 'charset'; // non-LDH label / control char / underscore / etc.

export interface CanonicalizeHostInput {
  host: string | string[]; // a string[] models a duplicate Host header (multiple values arrived)
  forwardedHost?: string | string[]; // any X-Forwarded-Host the request carried
  sni?: string; // the TLS SNI server name, when available
}
export type CanonicalizeHostResult = { ok: true; host: string } | { ok: false; reason: HostRejectReason };

const LDH_HOST = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/; // LDH labels, lowercased, dot-joined

/** Canonicalize an inbound Host (§5.1) — the ONLY value looked up in the signed registry. Fails closed. */
export function canonicalizeHost(input: CanonicalizeHostInput): CanonicalizeHostResult {
  // (1) reject duplicate/multiple Host or any X-Forwarded-Host (the activator is the edge, not behind one).
  if (Array.isArray(input.host)) {
    if (input.host.length !== 1) return { ok: false, reason: 'multiple-host' };
  }
  if (input.forwardedHost !== undefined && (Array.isArray(input.forwardedHost) ? input.forwardedHost.length > 0 : input.forwardedHost !== '')) {
    return { ok: false, reason: 'forwarded-host' };
  }
  const raw = (Array.isArray(input.host) ? input.host[0] : input.host) ?? '';
  if (raw === '') return { ok: false, reason: 'empty' };
  // Reject control chars / whitespace up-front (before any further processing — no NUL/CR/LF/TAB/space smuggling).
  // Explicit code-point check (no ambiguous regex range): any char ≤ 0x20 (incl. space) or 0x7f (DEL).
  for (let i = 0; i < raw.length; i++) {
    const c = raw.charCodeAt(i);
    if (c <= 0x20 || c === 0x7f) return { ok: false, reason: 'charset' };
  }

  // (2) lowercase; (3) strip an explicit :port and a single trailing dot.
  let host = raw.toLowerCase();
  host = host.replace(/:\d+\.?$/, ''); // strip ":port" with an optional trailing dot
  host = host.replace(/\.$/, ''); // strip a single trailing dot
  if (host === '') return { ok: false, reason: 'empty' };
  // Any colon REMAINING after the single trailing-port strip is a malformed host (e.g. `h:443:444`, an embedded
  // colon, or an IPv6 literal) — reject it BEFORE URL parsing, which would otherwise re-interpret a leftover `:443`
  // as a port and silently accept `h` (codex #5: lenient parsing). A registry host is LDH-only, never colon-bearing.
  if (host.includes(':')) return { ok: false, reason: 'charset' };

  // (4) IDNA/punycode-normalize to the registry's canonical form.
  try {
    const u = new URL(`https://${host}`);
    host = u.hostname; // URL applies IDNA/punycode + further normalization
  } catch {
    return { ok: false, reason: 'charset' };
  }

  // (5) charset/length whitelist — LDH-only labels, ≤ 253 bytes.
  if (Buffer.byteLength(host, 'utf8') > 253) return { ok: false, reason: 'too-long' };
  if (!LDH_HOST.test(host)) return { ok: false, reason: 'charset' };

  // (6) reject if the TLS SNI ≠ the canonicalized Host (case-insensitive).
  if (input.sni !== undefined && input.sni.toLowerCase().replace(/\.$/, '') !== host) {
    return { ok: false, reason: 'sni-host-mismatch' };
  }
  return { ok: true, host };
}

// --------------------------------------------------------------------------------------------------------------
// §5.2 SSRF upstream deny-list — the proxy target is cloud-truth-derived; never a metadata/internal/cross-tenant
// addr, and revalidated at use time. Pure: the addr + the per-box/account policy are inputs.
// --------------------------------------------------------------------------------------------------------------
export interface Upstream {
  scheme: 'http' | 'https';
  addr: string; // an IP literal — a hostname is REJECTED (no DNS rebinding into the proxy)
  port: number;
}
export interface UpstreamPolicy {
  accountCidrs: string[]; // this account's own VNet ranges (the only private ranges an upstream may live in)
  allowedPorts: number[]; // the per-box scheme/port allowlist
  allowedSchemes: Array<'http' | 'https'>;
}
export type UpstreamRejectReason =
  | 'metadata' // 169.254.169.254 (the cloud instance-metadata endpoint)
  | 'link-local' // 169.254.0.0/16
  | 'loopback' // 127.0.0.0/8
  | 'cross-tenant' // a private addr not in this account's VNet ranges
  | 'port'
  | 'scheme'
  | 'not-ip'; // a non-IP / malformed addr
export type UpstreamCheckResult = { ok: true } | { ok: false; reason: UpstreamRejectReason };

const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

/** Validate a reverse-proxy upstream against the SSRF deny-list (§5.2) — at build time AND at use time. */
export function isUpstreamSafe(upstream: Upstream, policy: UpstreamPolicy): UpstreamCheckResult {
  if (!policy.allowedSchemes.includes(upstream.scheme)) return { ok: false, reason: 'scheme' };
  const m = IPV4.exec(upstream.addr);
  // reject any non-canonical dotted quad: octet > 255 OR a leading zero (e.g. `010.004.002.007`) — a non-canonical
  // literal could evade an exact-string deny check elsewhere, so canonicalize-or-reject up front (codex hardening).
  if (!m || [m[1], m[2], m[3], m[4]].some((o) => Number(o) > 255 || (o.length > 1 && o.startsWith('0')))) {
    return { ok: false, reason: 'not-ip' };
  }
  const ip = upstream.addr;
  // the cloud instance-metadata endpoint is the canonical SSRF target — call it out distinctly before link-local.
  if (ip === '169.254.169.254') return { ok: false, reason: 'metadata' };
  if (cidrContains('169.254.0.0/16', `${ip}/32`)) return { ok: false, reason: 'link-local' };
  if (cidrContains('127.0.0.0/8', `${ip}/32`)) return { ok: false, reason: 'loopback' };
  // the addr MUST belong to one of THIS account's VNet ranges — anything else is another tenant / arbitrary.
  const inAccount = policy.accountCidrs.some((c) => isValidCidr(c) && cidrContains(c, `${ip}/32`));
  if (!inAccount) return { ok: false, reason: 'cross-tenant' };
  if (!policy.allowedPorts.includes(upstream.port)) return { ok: false, reason: 'port' };
  return { ok: true };
}

// --------------------------------------------------------------------------------------------------------------
// §2.2 Spot-block classification — maps the SAME strings azure-error.ts produces; never collapsed. `failed` is
// reserved for a genuinely unclassified ARM error (auth/network/not_found), NEVER a fake spot class.
//
// SEAM REWIRE (Step 4, seam-rewire-DESIGN §3): the start failure now arrives from `PowerControlV1.start`, which
// throws a typed `AzurePowerError(category, …)` whose MESSAGE is SANITIZED — re-text-parsing it would collapse
// every spot block to a generic `failed`. So we classify via `classifyProviderError`, which reads the typed
// `err.category` (the adapter's authoritative classification, made on the raw SDK error at the boundary) and only
// text-parses an UNTYPED error — keeping the DISTINCT capacity/quota/price/sku block class the UI shows, identical
// to the direct path (and unchanged for any direct-path / untyped error).
// --------------------------------------------------------------------------------------------------------------
export type WakeBlockClassification = { kind: 'blocked'; blockClass: SpotBlockClass } | { kind: 'failed' };
const SPOT_BLOCKS: readonly SpotBlockClass[] = ['capacity', 'quota', 'spot_price_too_low', 'sku_region_unavailable'];

export function classifyWakeBlock(err: unknown): WakeBlockClassification {
  const code = classifyProviderError(err);
  return SPOT_BLOCKS.includes(code as SpotBlockClass) ? { kind: 'blocked', blockClass: code as SpotBlockClass } : { kind: 'failed' };
}

// --------------------------------------------------------------------------------------------------------------
// §4 Health-gate + idempotent wake decision — the heart of "wake it, hold the caller, let traffic through, ONCE."
// PURE: the live power state + its read freshness + the activator probe are INPUTS (read at the edge per §3.6).
// --------------------------------------------------------------------------------------------------------------
export interface WakeProbe {
  backendUp: boolean; // the activator's own backend probe
  lastProbeMs: number; // how long ago the probe ran (diagnostics)
  consecutiveFailedProbes: number; // hysteresis: require N before declaring "crashed" (debounce flaps)
}
export interface WakeDecisionInput {
  powerState: string; // the LIVE/mirrored power state ('running'|'deallocated'|'starting'|'unknown'|…)
  powerReadAtMs: number; // when that power state was read (freshness gate)
  manualOverride: 'run' | 'stop' | 'none'; // the LIVE manualOverride tag value (intent truth)
  probe: WakeProbe;
  nowMs: number;
  freshnessMs?: number; // a power read older than this is STALE (default 60s)
  minFailedProbes?: number; // consecutive failures before "crashed" (default 3)
}
export type WakeAction =
  | 'ready' // running + healthy → release the interstitial, no mutation
  | 'starting' // converging up (a fresh wake, or an in-flight one)
  | 'checking' // indeterminate/stale/flapping → hold the interstitial, no mutation, no alert
  | 'alert-crashed'; // running-but-crashed (fresh, debounced) → notify, NEVER a (useless) start
export interface WakeDecision {
  action: WakeAction;
  writeOverride: boolean; // write manualOverride=run?
  start: boolean; // issue the ARM start? (the live call is GATE-D; the DECISION is pure)
}

/** Decide the wake action from pure inputs (§4 health-gate, freshness + hysteresis, idempotency). */
export function decideWake(input: WakeDecisionInput): WakeDecision {
  const freshnessMs = input.freshnessMs ?? 60_000;
  const minFailedProbes = input.minFailedProbes ?? 3;
  const fresh = input.nowMs - input.powerReadAtMs <= freshnessMs;
  const power = input.powerState;

  if (power === 'running') {
    if (input.probe.backendUp) return { action: 'ready', writeOverride: false, start: false }; // idempotent: already up
    // running-but-crashed → alert ONLY when the power read is fresh AND we've debounced enough failed probes.
    if (fresh && input.probe.consecutiveFailedProbes >= minFailedProbes) {
      return { action: 'alert-crashed', writeOverride: false, start: false }; // a crash never triggers a useless start
    }
    return { action: 'checking', writeOverride: false, start: false }; // stale read or flap → hold, don't infer crashed
  }

  if (power === 'starting' || power === 'stopping' || power === 'deallocating') {
    // already converging — idempotent: no second override write, no second start.
    return { action: 'starting', writeOverride: false, start: false };
  }

  if (power === 'deallocated' || power === 'stopped') {
    // asleep → wake: write the run override (if not already run) and issue the start.
    const writeOverride = input.manualOverride !== 'run';
    return { action: 'starting', writeOverride, start: true };
  }

  // unknown / indeterminate power state → never a blind start; hold and re-check.
  return { action: 'checking', writeOverride: false, start: false };
}

/** The per-box dedupe key (§2): one open wake per (org, box). */
export function dedupeKeyFor(orgId: string, boxAzureId: string): string {
  return `${orgId}:${boxAzureId}`;
}
