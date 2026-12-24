/**
 * M9.1 — devbox-agent (in-VM opt-in activity/health reporter) — shared contracts.
 *
 * Owned by NEITHER api nor web/mock (the multi-tenant contracts seam). Design authority:
 * design/track-b/m9-1-devbox-agent-DESIGN.md.
 *
 * This module is ADDITIVE to M9 (`m9-idle-autostop.ts`): it pins the auth envelope + the credential-exchange
 * contract M9 deferred ("mTLS or a signed short-lived token", M9 §5) and the SERVER-SIDE field bounds M9 left
 * unspecified (§2.1.1). It does NOT re-design `IdleReportV1` — the agent emits that frozen M9 DTO; M9.1 only
 * adds the pure agent report-BUILDER, the auth/credential DTOs, and the boundary-validation constants.
 *
 * DOMAIN invariant encoded here (do NOT collapse): the agent is ADVISORY, never authoritative — no agent fact,
 * forged/replayed/tampered/lying, can directly FORCE or PREVENT a power action. Every number on the wire is
 * hostile input until range-checked; these constants are the named, fixture-tested bounds (§2.1.1).
 */

import type { IdleReportV1, ProtectedJobReportV1, WorkloadType } from './m9-idle-autostop';

// ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
// §2.1.1 — server-side field-bounding constants (the anti-pin levers M9 deferred). System-wide, NOT per-policy.
// ─────────────────────────────────────────────────────────────────────────────────────────────────────────────

/** A single protected-job lease renewal is server-clamped to ≤60 min (GATE-B Q4 ceiling). */
export const PROTECTED_JOB_MAX_TTL_SEC = 3600;

/** Per-(vmId, jobId) cumulative agent-asserted protection in a rolling window ≤24h (a single job's budget). */
export const PROTECTED_JOB_MAX_SUPPRESSION_SEC = 86_400;

/**
 * THE HARD BACKSTOP (codex R2-1): TOTAL agent-asserted protection per vmId across ALL jobIds in a rolling
 * window ≤24h — so a compromised agent ROTATING jobId every tick cannot mint a fresh budget; the VM-level cap
 * binds regardless of jobId (jobId can only SUBDIVIDE the cap, never exceed it).
 */
export const VM_PROTECTED_SUPPRESSION_CAP_SEC = 86_400;

/** ±5 min skew window on the agent clock (mirrors M9 SKEW_MAX_MS); a value outside is fail-open, never trusted. */
export const AGENT_SKEW_MAX_MS = 5 * 60_000;

/** A `lastActiveAtMs` more than this far in the PAST is treated null (fail-open) — a sane floor (30 days). */
export const LAST_ACTIVE_FLOOR_MS = 30 * 24 * 60 * 60_000;

/** Report token (the short-lived bearer minted by the bootstrap exchange) ≤ 15 min. */
export const AGENT_REPORT_TOKEN_MAX_TTL_SEC = 15 * 60;

/** PoP enrollment assertion ≤ 60s, single-use (the bootstrap exchange credential — §2.3). */
export const POP_ASSERTION_MAX_TTL_SEC = 60;

// ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
// The pure agent report BUILDER (§3.0) — the SAFE, unit-testable kernel. Pure function of probe samples, no I/O.
// ─────────────────────────────────────────────────────────────────────────────────────────────────────────────

/** What the in-guest probes produced this tick (the I/O happens at the edge; this is its pure output). */
export interface AgentProbeSample {
  /** newest of who/w idle, loginctl, editor heartbeats, dev-port activity (ms epoch); null = no session signal. */
  lastSessionInputMs: number | null;
  /** ss: active dev-port / serving connections right now. */
  liveConnections: number;
  /** web access-log rate (serving boxes); null = not a serving box / no log. */
  servingRequestRatePerMin: number | null;
  /** serving HTTP probe / k8s Node Ready. */
  healthProbe: 'up' | 'down' | 'unknown';
  /** build/test/training/GPU allowlist hit; null = no protected job running. */
  protectedJobProbe: { active: boolean; remainingTtlSec: number; jobId: string } | null;
  /** the org-admin-pushed allowlist version the agent matched against; null = no pushed allowlist → not-protected. */
  allowlistVersion: number | null;
  /** self-classification hint (advisory); the operator-set workload stays authoritative. */
  workloadObserved: WorkloadType | null;
  /** the agent clock (skew-checked server-side, never the order key). */
  nowMs: number;
}

/** The fields the pure builder produces — the report minus the envelope fields the delivery layer fills in. */
export type BuiltIdleReport = Omit<IdleReportV1, 'v' | 'nonce' | 'spotOrgNonce' | 'vmResourceId' | 'agentVersion'>;

/**
 * Build the metadata-only `IdleReportV1` body from the raw probe sample. CONSERVATIVE-BY-CONSTRUCTION: when the
 * probes disagree it reports ACTIVITY, never silence — a missed/ambiguous signal must keep a box up (the server
 * fail-opens to `unknown-activity`, never a stop). The agent NEVER concludes "idle"; it reports facts, and only
 * the server kernel (`decideIdle`, M9) concludes idle. `ttlSec` is clamped here as a belt-and-suspenders before
 * the server's authoritative clamp (§2.1.1) — the server clamp is the real one.
 */
export function buildIdleReport(s: AgentProbeSample): BuiltIdleReport {
  // lastActiveAtMs = the most-recent of every "human/traffic is active" signal. Connections / request-rate also
  // count as "active now" (so a headless serving box with traffic but no login session is never falsely idle).
  const activityNows: number[] = [];
  if (s.lastSessionInputMs !== null && Number.isFinite(s.lastSessionInputMs)) activityNows.push(s.lastSessionInputMs);
  if (s.liveConnections > 0) activityNows.push(s.nowMs);
  if ((s.servingRequestRatePerMin ?? 0) > 0) activityNows.push(s.nowMs);
  const lastActiveAtMs = activityNows.length > 0 ? Math.max(...activityNows) : null;

  const trafficPresent = s.liveConnections > 0 || (s.servingRequestRatePerMin ?? 0) > 0;

  const protectedJob: ProtectedJobReportV1 | null =
    s.protectedJobProbe && s.protectedJobProbe.active
      ? {
          active: true,
          ttlSec: clampTtlSec(s.protectedJobProbe.remainingTtlSec),
          jobId: s.protectedJobProbe.jobId,
          allowlistVersion: s.allowlistVersion ?? undefined,
        }
      : null;

  return {
    emittedAtMs: s.nowMs,
    workloadObserved: s.workloadObserved,
    lastActiveAtMs,
    trafficPresent,
    protectedJob,
    health: s.healthProbe,
  };
}

/** Clamp an agent-reported ttlSec into [0, PROTECTED_JOB_MAX_TTL_SEC] (a non-finite/negative value → 0). */
export function clampTtlSec(ttlSec: number): number {
  if (!Number.isFinite(ttlSec) || ttlSec < 0) return 0;
  return Math.min(Math.floor(ttlSec), PROTECTED_JOB_MAX_TTL_SEC);
}

// ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
// The auth envelope (§2.2 / §2.3) — the M9.1 contribution. Pins M9 §5 "mTLS or signed short-lived token".
// ─────────────────────────────────────────────────────────────────────────────────────────────────────────────

/** How a per-box credential authenticates: a PoP-signed short-lived token (launch default) OR mTLS. */
export type AgentAuthMode = 'agent-token' | 'mtls';

/**
 * The claims in a SHORT-LIVED report token (the bearer the agent presents on `/agent/idle-report`). exp ≤ 15 min.
 * `revocationEpoch` is in the CLAIMS (codex F5) so validation step-3 can compare it to the registry row; jti is
 * MANDATORY (the replay key). The mint COPIES these from the `agent_keys` row — NEVER a request-body field — so
 * the agent cannot widen its own scope.
 */
export interface AgentReportTokenClaims {
  orgId: string;
  accountId: string;
  vmResourceId: string;
  spotOrgNonce: string;
  kid: string;
  jti: string;
  iat: number; // unix seconds
  exp: number; // unix seconds (≤ iat + AGENT_REPORT_TOKEN_MAX_TTL_SEC)
  revocationEpoch: number;
}

/**
 * The claims in a PoP enrollment ASSERTION (presented to `/agent/token` to mint a report token). exp ≤ 60s,
 * single-use (jti replay cache). Signed by the per-box PRIVATE key whose PUBLIC key lives in `agent_keys`; the
 * private key NEVER leaves the guest (codex F4) — so there is nothing bearer to steal off the wire.
 */
export interface PopAssertionClaims {
  kid: string;
  jti: string;
  iat: number; // unix seconds
  exp: number; // unix seconds (≤ iat + POP_ASSERTION_MAX_TTL_SEC)
}

/** The `/agent/token` mint result (the short-lived report JWT + rotation hints). */
export interface AgentTokenResult {
  token: string;
  expiresInSec: number;
  nextRotateBeforeSec: number;
}

/** The verified claim the ingest handler derives from the report token — NEVER taken from the report body. */
export interface VerifiedAgentClaim {
  orgId: string;
  accountId: string;
  vmResourceId: string;
  spotOrgNonce: string;
}

// ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
// The signed-artifact provenance verifier (§3.5 codex F7) — pure, fixture-tested over a signed manifest+digest.
// ─────────────────────────────────────────────────────────────────────────────────────────────────────────────

/** A signed agent-artifact manifest: the binary's digest + version, signed (HMAC over the canonical payload). */
export interface SignedArtifactManifest {
  digest: string; // sha256 of the artifact bytes (hex)
  version: string; // semver-ish; compared against the registry floor
  signature: string; // base64url HMAC-SHA256 over `${digest}.${version}` with the pinned verification key
}

export type ArtifactVerifyReason =
  | 'bad-signature' // signature does not match the pinned key
  | 'digest-mismatch' // the computed artifact digest ≠ the manifest digest
  | 'downgrade' // version below the registry agentVersionMin floor → never run
  | 'malformed'; // missing/blank manifest fields
export type ArtifactVerifyResult = { ok: true } | { ok: false; reason: ArtifactVerifyReason };

/** The `agent_keys` registry row — re-exported as a contract shape (the api owns the Mongo impl). NO SECRET HERE. */
export interface AgentKeyRegistryView {
  kid: string;
  orgId: string;
  accountId: string;
  vmResourceId: string;
  spotOrgNonce: string;
  authMode: AgentAuthMode;
  revocationEpoch: number;
  status: 'active' | 'disabled';
  agentVersionMin?: string;
  allowlistVersion?: number;
  enrolledAt: string; // ISO
  lastReportAt?: string | null; // ISO
  bootstrapExpiresAt?: string | null; // ISO
  // verifierMaterial is DELIBERATELY ABSENT from the view — it is AES-256-GCM at rest, never API-returned (§5.3).
}
