import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { AGENT_KEYS_REGISTRY, type AgentKeysRegistry, type AgentKeyDoc } from './agent-keys.repo';
import { AgentIdentityService } from './agent-identity.service';
import { SuppressionMeter } from './suppression-meter';
import { signAgentReportToken, verifyAgentReportToken, verifyPopAssertion } from './agent-token';
import { AgentError } from './agent-error';
import { IngestRateLimiter } from '../mt-events/ingest-rate-limiter';
import { MtIdleService, type VerifiedAgentClaim } from '../org/mt-idle/mt-idle.service';
import {
  AGENT_REPORT_TOKEN_MAX_TTL_SEC,
  AGENT_SKEW_MAX_MS,
  LAST_ACTIVE_FLOOR_MS,
  clampTtlSec,
  type AgentReportTokenClaims,
  type AgentTokenResult,
} from '../../../contracts/src/m9-1-devbox-agent';
import type { IdleReportAck, IdleReportV1 } from '../org/mt-idle/contracts';

/** The auth envelope the controller hands the service (parsed from headers; the report body is separate). */
export interface AgentReportRequest {
  reportToken: string | undefined; // the Bearer report JWT
  body: unknown; // the raw IdleReportV1 body (validated by M9's ingest)
  correlationId: string;
}
export interface AgentTokenRequest {
  popAssertion: string | undefined; // the PoP assertion (or, in mTLS mode, the mTLS-bound proof — same seam)
  correlationId: string;
}

/** Bounds for the auth-envelope strings the service touches BEFORE M9's body validation (whitelist, §5.1). */
const MAX_TOKEN_LEN = 4096;

/**
 * M9.1 — the devbox-agent control-plane service. Owns the SESSION-LESS agent boundary's AUTH + credential
 * exchange (the layer M9 §5 deferred), then delegates the FACT write to M9's `MtIdleService.ingest` (it does NOT
 * fork `decideIdle` and does NOT write M9's collections directly — the report→fact CAS is M9's seam). The agent is
 * ADVISORY: this service's job is to make the authenticated boundary trustworthy + to BOUND the hostile report
 * (anti-pin budgets, future-timestamp bounding, allowlist gate) BEFORE the fact reaches M9 — it never lets an
 * agent report force or prevent a power action (the §1 invariant; the worker org-gate + the kernel are authoritative).
 *
 * MOCKED BUILD (behind GATE-B): the agent + the cloud-attested credential are MOCKED in tests; ZERO live cloud
 * calls. The live install / live attested-credential issuance are GATE-D (`gated-live.ts`).
 */
@Injectable()
export class MtAgentService {
  private readonly log = new Logger(MtAgentService.name);

  /** Per-box / per-org token buckets (design §5 T5/T6) — checked BEFORE expensive work. */
  private readonly ingestLimiter: IngestRateLimiter;
  private readonly mintLimiter: IngestRateLimiter;
  // GLOBAL pre-auth floor (codex minor — victim-bucket exhaustion). The per-kid mint bucket keyed on the UNVERIFIED
  // peekKid is, on its own, a victim lever: an attacker who knows a victim kid can drain `mint:<victimKid>` and block
  // the real box from rotating tokens. So a single GLOBAL bucket caps the AGGREGATE mint/ingest flood regardless of
  // kid — the system stays up even if one victim bucket is drained — and the per-kid bucket remains the fair-share
  // cap for a well-behaved box. Per-SOURCE-IP limiting (the precise victim/attacker split) is the GATEWAY's job
  // (design §2.4 — TLS + rate-limit terminate there); this in-process floor is the defense-in-depth behind it.
  private readonly globalMintLimiter: IngestRateLimiter;
  private readonly globalIngestLimiter: IngestRateLimiter;

  constructor(
    @Inject(AGENT_KEYS_REGISTRY) private readonly registry: AgentKeysRegistry,
    private readonly identity: AgentIdentityService,
    private readonly suppression: SuppressionMeter,
    private readonly idle: MtIdleService,
    @Optional() private readonly nowMs: () => number = () => Date.now(),
  ) {
    this.ingestLimiter = new IngestRateLimiter({ capacity: 60, refillPerSecond: 1, now: () => this.nowMs() });
    this.mintLimiter = new IngestRateLimiter({ capacity: 10, refillPerSecond: 0.2, now: () => this.nowMs() });
    // generous aggregate ceilings — never trips on legitimate fleet traffic, but caps a single-kid flood from
    // exhausting CPU/crypto across the whole process (a small multiple of a large fleet's steady mint/report rate).
    this.globalMintLimiter = new IngestRateLimiter({ capacity: 2000, refillPerSecond: 200, now: () => this.nowMs() });
    this.globalIngestLimiter = new IngestRateLimiter({ capacity: 5000, refillPerSecond: 500, now: () => this.nowMs() });
  }

  // ===========================================================================================================
  // §2.3 — POST /agent/token : the bootstrap PoP → short-lived report-token exchange. The agent CANNOT widen its
  // scope — the mint COPIES the registry row's {orgId, accountId, vmResourceId, spotOrgNonce, revocationEpoch},
  // NEVER a body field. A revocationEpoch bump / status:'disabled' kills the mint instantly (re-checked here).
  // ===========================================================================================================
  async mintToken(req: AgentTokenRequest): Promise<AgentTokenResult> {
    const correlationId = req.correlationId;
    const assertion = req.popAssertion;
    if (!assertion || assertion.length > MAX_TOKEN_LEN) {
      throw new AgentError('agent-auth', { operation: 'agent.token.assertion', correlationId }, 'missing/oversized PoP assertion');
    }
    const kid = peekKid(assertion);
    // GLOBAL aggregate floor BEFORE any registry/crypto work (caps the absolute mint-flood so forged assertions do
    // ~zero expensive work and can't exhaust the process — T5/T6). The per-kid bucket is keyed on the UNVERIFIED
    // peekKid, so consuming it HERE would let a known-victim-kid flood of BAD assertions drain the real box's mint
    // budget (a targeted victim DoS — codex round-2/3). So the per-kid fair-share is consumed ONLY after the PoP
    // assertion VERIFIES (below) — an invalid/forged flood burns only the global floor, never the victim's bucket.
    if (!this.globalMintLimiter.check('mint:*')) {
      throw new AgentError('rate-limit', { operation: 'agent.token.rate', correlationId }, 'mint rate limit exceeded');
    }
    const key = await this.identity.keyForKid(kid);
    const verified = verifyPopAssertion(assertion, key, this.nowSec(), (jti) => this.identity.seenJti(jti));
    if (!verified.ok) {
      const cat = verified.reason === 'replayed' ? 'replay' : 'agent-auth';
      this.log.warn(`agent.token rejected (${verified.reason}) kid=${kid} cid=${correlationId}`);
      throw new AgentError(cat, { operation: 'agent.token.verify', correlationId }, `PoP rejected: ${verified.reason}`);
    }
    // PoP verified → NOW consume the per-kid fair-share bucket (an AUTHENTICATED request can fairly be capped per box;
    // a forged flood never reaches here, so it cannot drain a victim's bucket — the targeted-victim-DoS close).
    if (!this.mintLimiter.check(`mint:${kid}`)) {
      throw new AgentError('rate-limit', { operation: 'agent.token.rate', correlationId }, 'mint rate limit exceeded');
    }
    // Re-read the row to enforce instant revocation at MINT (status/epoch may have changed since key resolution).
    const row = await this.registry.findByKid(kid);
    if (!row || row.status !== 'active') {
      throw new AgentError('agent-auth', { operation: 'agent.token.status', correlationId }, 'credential disabled/removed');
    }
    if (row.bootstrapExpiresAt && row.bootstrapExpiresAt.getTime() <= this.nowMs()) {
      throw new AgentError('agent-auth', { operation: 'agent.token.bootstrap-exp', correlationId }, 'bootstrap credential expired');
    }

    // mint a short-lived report token scoped EXACTLY to the registry row (never a body field — agent cannot widen).
    const iat = this.nowSec();
    const exp = iat + AGENT_REPORT_TOKEN_MAX_TTL_SEC;
    const claims: AgentReportTokenClaims = {
      orgId: row.orgId, accountId: row.accountId, vmResourceId: row.vmResourceId, spotOrgNonce: row.spotOrgNonce,
      kid: row.kid, jti: 'rt-' + randomBytes(12).toString('hex'), iat, exp, revocationEpoch: row.revocationEpoch,
    };
    const verifier = await this.verifierFor(row);
    const token = signAgentReportToken(claims, verifier);
    return { token, expiresInSec: AGENT_REPORT_TOKEN_MAX_TTL_SEC, nextRotateBeforeSec: Math.floor(AGENT_REPORT_TOKEN_MAX_TTL_SEC / 2) };
  }

  // ===========================================================================================================
  // §2.2 — POST /agent/idle-report : auth (token sig/exp/jti-replay/revocationEpoch) BEFORE any org entry; derive
  // the VerifiedAgentClaim from the TOKEN (the body never sets the tenant/box); BOUND the hostile report (anti-pin
  // budgets + future-timestamp + allowlist gate); then DELEGATE the fact write to M9's ingest (the CAS/replay/seq/
  // org-gate live there). The agent NEVER forces/prevents power — this only feeds M9 ADVISORY facts.
  // ===========================================================================================================
  async ingestReport(req: AgentReportRequest): Promise<IdleReportAck> {
    const correlationId = req.correlationId;
    const token = req.reportToken;
    if (!token || token.length > MAX_TOKEN_LEN) {
      throw new AgentError('agent-auth', { operation: 'agent.report.token', correlationId }, 'missing/oversized report token');
    }
    // GLOBAL aggregate ingest floor BEFORE any crypto (the per-box limiter below is keyed on the VERIFIED claim, so
    // it can't bound an unauth flood of forged tokens): caps the absolute forged/dup-report rate so a single source
    // can't burn process CPU on signature checks (codex minor — the victim-exhaustion floor; per-IP is the gateway).
    if (!this.globalIngestLimiter.check('report:*')) {
      throw new AgentError('rate-limit', { operation: 'agent.report.global-rate', correlationId }, 'ingest rate limit exceeded');
    }
    const kid = peekKid(token);
    const key = await this.identity.keyForKid(kid);
    const verified = verifyAgentReportToken(token, key, this.nowSec(), (jti) => this.identity.seenJti(jti));
    if (!verified.ok) {
      const cat = verified.reason === 'replayed' ? 'replay' : 'agent-auth';
      this.log.warn(`agent.report rejected (${verified.reason}) kid=${kid} cid=${correlationId}`);
      throw new AgentError(cat, { operation: 'agent.report.verify', correlationId }, `token rejected: ${verified.reason}`);
    }
    const c = verified.claims;

    // per-box rate-limit on the VERIFIED claim (not the body) BEFORE the fact path (DoS guard, T6).
    if (!this.ingestLimiter.check(`report:${c.orgId}:${c.vmResourceId}`)) {
      throw new AgentError('rate-limit', { operation: 'agent.report.rate', orgId: c.orgId, correlationId }, 'ingest rate limit exceeded');
    }

    // §2.2 steps 4–5 — org/account active BEFORE any tenant entry (a suspended org's agent cannot report). M9's
    // ingest does NOT check these; the agent boundary owns them, mirroring the activator path (codex MAJOR-6).
    if (!(await this.identity.orgActive(c.orgId))) {
      throw new AgentError('org-gate', { operation: 'agent.report.org-active', orgId: c.orgId, correlationId }, 'org suspended');
    }

    // The authority is the agent_keys ROW (key binding), NOT the token payload (defense-in-depth on top of the
    // verifier's exact-rebind — codex BLOCKER-1). The body never sets the tenant/box; M9 then cross-checks the
    // body against this claim and 401s a mismatch.
    const claim: VerifiedAgentClaim = {
      orgId: key!.orgId, accountId: key!.accountId, vmResourceId: key!.vmResourceId, spotOrgNonce: key!.spotOrgNonce,
    };

    // §2.2 step 5 — the credential's ACCOUNT must be active too (codex MAJOR-4): mirrors the activator's
    // accountCredentialActive. A still-active org with a DISABLED / credential-EXPIRED account must NOT keep writing
    // agent facts. Surfaced as the existence-leak-free org-gate (404), like a missing VM. Checked BEFORE boundReport.
    if (!(await this.identity.accountActive(claim.orgId, claim.accountId, this.nowMs()))) {
      throw new AgentError('org-gate', { operation: 'agent.report.account-active', orgId: claim.orgId, accountId: claim.accountId, correlationId }, 'account disabled / credential expired');
    }

    // Resolve the org-admin allowlist version (the AUTHORITY for "what counts as protected", §3.4 F3) from the row.
    const row = await this.registry.findByKid(kid);
    const allowlistVersion = row?.allowlistVersion;

    // BOUND the hostile report BEFORE M9's fact write: future-timestamp → null; allowlist gate; per-lease TTL clamp;
    // and an ATOMIC charge of the anti-pin budgets that decides neutralization for THIS report. The charge is
    // synchronous (no interleaving overshoot — codex round-2 #3) and is REFUNDED iff M9 rejects, so an invalid/
    // replayed report still burns no budget (codex MAJOR-7). None of this forks M9's kernel.
    const { report: bounded, lease } = this.boundReport(req.body, claim, allowlistVersion, correlationId);

    let ack: IdleReportAck;
    try {
      ack = await this.idle.ingest(claim, bounded); // throws IdleError (mapped to its own HTTP status) on reject
    } catch (err) {
      // M9 rejected (e.g. body≠claim 401, validation 400, org-gate 404) → refund the admitted charge, then rethrow.
      // The refund MUST use the charge's EXACT timestamp (lease.atMs), NOT a fresh this.nowMs() — the meter removes
      // the interval by its [startMs,endMs) identity, and time may have advanced across the awaited ingest, so a
      // fresh `now` would miss the charged interval and silently BURN budget on a rejected report (codex round-2).
      if (lease && lease.charged) this.suppression.refund(claim.vmResourceId, lease.jobId, lease.ttlSec, lease.atMs);
      throw err;
    }
    // a CAS-lost / replay no-op (accepted:false) also did not apply the lease → refund so it doesn't pin budget.
    if (!ack.accepted && lease && lease.charged) {
      this.suppression.refund(claim.vmResourceId, lease.jobId, lease.ttlSec, lease.atMs);
    }
    // diagnosability: stamp last-report for the agent-health panel (best-effort; never blocks the ack).
    void this.registry.markReport(kid, new Date(this.nowMs())).catch((err) => this.log.debug(`markReport failed kid=${kid}: ${String(err)}`));
    return ack;
  }

  /**
   * Pre-process the hostile report body into the IdleReportV1 M9 ingests, applying the M9.1 boundary bounds, and
   * return the lease-charge intent (committed by the caller only on M9 acceptance):
   *  - FUTURE / out-of-floor `lastActiveAtMs` → coerced to null (fail-open) so a crafted timestamp cannot pin a
   *    box (T13). A future activity timestamp is NEVER passed through.
   *  - a protected-job whose `allowlistVersion` is unknown / ≠ the org-admin row version → treated NOT-protected
   *    (the allowlist is org-admin authoritative, §3.4 codex F3) — a compromised root cannot invent a class.
   *  - an in-allowlist protected-job → PEEK the per-(vm,job) + per-vm budgets; once EITHER is exhausted the lease
   *    is NEUTRALIZED (active:false) so the agent can never be the SOLE indefinite reason a box stays up (T1c).
   * The body shape (proto-pollution, types, ranges, unknown fields, claim-cross-check) is M9's `validateReport`/
   * ingest job — we do not duplicate it; a still-typed body is passed through (a garbage body never 500s here).
   */
  private boundReport(
    rawBody: unknown,
    claim: VerifiedAgentClaim,
    rowAllowlistVersion: number | undefined,
    correlationId: string,
  ): { report: IdleReportV1; lease: { jobId: string; ttlSec: number; atMs: number; charged: boolean } | null } {
    // Shallow type-guard ONLY enough to read the value-levers; M9's ingest does the full whitelist validation
    // (and throws 400 on anything malformed) — we must not 500 here on a garbage body.
    const body = (rawBody ?? {}) as Partial<IdleReportV1> & Record<string, unknown>;
    const now = this.nowMs();
    const out: IdleReportV1 = { ...(body as IdleReportV1) };
    // `atMs` pins the charge timestamp so a later refund removes the EXACT interval (the meter keys on it) even if
    // the clock advanced across M9's awaited ingest (codex round-2: refund must not use a fresh `now`).
    let lease: { jobId: string; ttlSec: number; atMs: number; charged: boolean } | null = null;

    // (1) future / out-of-floor lastActiveAtMs → null (T13). Bounded vs BOTH the agent clock and server now.
    if (typeof out.lastActiveAtMs === 'number' && Number.isFinite(out.lastActiveAtMs)) {
      const emitted = typeof out.emittedAtMs === 'number' && Number.isFinite(out.emittedAtMs) ? out.emittedAtMs : now;
      const ceiling = Math.min(emitted, now) + AGENT_SKEW_MAX_MS;
      const floor = now - LAST_ACTIVE_FLOOR_MS;
      if (out.lastActiveAtMs > ceiling || out.lastActiveAtMs < floor) {
        this.log.debug(`agent.report lastActiveAtMs out of range → null cid=${correlationId}`);
        out.lastActiveAtMs = null; // fail-open; a future activity timestamp is never stored
      }
    }

    // (2) protected-job: the org-admin allowlist gate (§3.4 F3) THEN the anti-pin suppression budgets.
    if (out.protectedJob && typeof out.protectedJob === 'object' && out.protectedJob.active) {
      const pj = out.protectedJob;
      // ALLOWLIST GATE: the org-admin row carries the authoritative allowlist version. A report whose
      // allowlistVersion is MISSING, or ≠ the row's version (unknown/stale), is treated NOT-protected — a
      // compromised root cannot invent a new "protected" class to pin the box.
      const reportVersion = typeof pj.allowlistVersion === 'number' ? pj.allowlistVersion : undefined;
      const allowlistOk = rowAllowlistVersion !== undefined && reportVersion === rowAllowlistVersion;
      if (!allowlistOk) {
        this.log.debug(`agent.report protectedJob allowlist unknown/stale → not protected cid=${correlationId}`);
        out.protectedJob = { ...pj, active: false };
      } else {
        const jobId = typeof pj.jobId === 'string' && pj.jobId.length > 0 ? pj.jobId : `__vm__:${claim.vmResourceId}`;
        // PER-LEASE CLAMP (codex round-2 #2): a single lease is server-clamped to PROTECTED_JOB_MAX_TTL_SEC, so one
        // hostile report cannot assert a 24h lease before the cumulative budget engages. The clamped value is what
        // M9 stamps AND what is charged to the budget (clampTtlSec floors negatives/non-finite to 0).
        const ttlSec = clampTtlSec(typeof pj.ttlSec === 'number' ? pj.ttlSec : 0);
        out.protectedJob = { ...pj, ttlSec }; // M9 stamps the clamped lease (belt-and-suspenders over M9's own clamp)
        // ATOMIC admission (synchronous) — no peek/commit interleaving overshoot (codex round-2 #3). Refunded by
        // the caller iff M9 rejects the report.
        const admit = this.suppression.charge(claim.vmResourceId, jobId, ttlSec, now);
        if (!admit.allowed) {
          this.log.debug(`agent.report protectedJob over budget (${admit.blockedBy}) → neutralized cid=${correlationId}`);
          out.protectedJob = { ...out.protectedJob, active: false }; // the agent can't be the sole indefinite pin
        } else {
          lease = { jobId, ttlSec, atMs: now, charged: true }; // refunded by the caller at this EXACT atMs iff M9 rejects
        }
      }
    }
    return { report: out, lease };
  }

  /** Resolve the verifier material for a row (decrypt at rest) — used only in-process to SIGN the minted token. */
  private async verifierFor(row: AgentKeyDoc): Promise<string> {
    const key = await this.identity.keyForKid(row.kid);
    if (!key) throw new AgentError('agent-auth', { operation: 'agent.token.verifier' }, 'credential vanished mid-mint');
    return key.verifier;
  }

  private nowSec(): number {
    return Math.floor(this.nowMs() / 1000);
  }
}

/** Read the kid from a compact JWS header without verifying (the lookup key; verification follows). */
function peekKid(token: string): string {
  try {
    const header = JSON.parse(Buffer.from(token.split('.')[0] ?? '', 'base64').toString('utf8')) as { kid?: string };
    return typeof header.kid === 'string' ? header.kid : '';
  } catch {
    return '';
  }
}
