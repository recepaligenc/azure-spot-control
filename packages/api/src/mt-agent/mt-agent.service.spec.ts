import { MtAgentService } from './mt-agent.service';
import { AgentError } from './agent-error';
import { AgentIdentityService } from './agent-identity.service';
import { SuppressionMeter } from './suppression-meter';
import { signAgentReportToken, signPopAssertion } from './agent-token';
import type { AgentKeysRegistry, AgentKeyDoc } from './agent-keys.repo';
import type { MtIdleService, VerifiedAgentClaim } from '../org/mt-idle/mt-idle.service';
import type { IdleReportAck, IdleReportV1 } from '../org/mt-idle/contracts';
import {
  AGENT_SKEW_MAX_MS,
  PROTECTED_JOB_MAX_SUPPRESSION_SEC,
  type AgentReportTokenClaims,
  type PopAssertionClaims,
} from '../../../contracts/src/m9-1-devbox-agent';

// ─── test doubles ───────────────────────────────────────────────────────────────────────────────────────────
const NOW_MS = 1_700_000_000_000;
const VERIFIER = 'per-box-verifier-material-xxxxxxxx';

function keyDoc(over: Partial<AgentKeyDoc> = {}): AgentKeyDoc {
  return {
    _id: 'k-box1', kid: 'k-box1', orgId: 'oeng', accountId: 'a1', vmResourceId: '/subs/s/vm1',
    spotOrgNonce: 'nonce-1', authMode: 'agent-token', verifierMaterialEnc: 'enc', revocationEpoch: 3,
    status: 'active', allowlistVersion: 7, enrolledAt: new Date(NOW_MS), lastReportAt: null, bootstrapExpiresAt: null, ...over,
  };
}

/** A fake registry whose verifier "decrypt" is the identity (the identity service is given a fake too). */
function fakeRegistry(doc: AgentKeyDoc | null): { registry: AgentKeysRegistry; reports: string[] } {
  const reports: string[] = [];
  const registry: AgentKeysRegistry = {
    findByKid: async (kid) => (doc && doc.kid === kid ? doc : null),
    insert: async (d) => d,
    bumpRevocationEpoch: async () => (doc ? doc.revocationEpoch + 1 : null),
    setStatus: async () => doc,
    markReport: async (kid) => { reports.push(kid); },
  };
  return { registry, reports };
}

/** An identity service backed by the fake registry; verifier "decrypt" = identity (the VERIFIER constant). The key
 *  carries the row's authority binding (the report-token verifier rebinds claims to it). orgActive defaults true. */
function fakeIdentity(doc: AgentKeyDoc | null, orgActive = true): AgentIdentityService {
  const seen = new Set<string>();
  return {
    keyForKid: async (kid: string) =>
      doc && doc.kid === kid
        ? {
            kid: doc.kid, verifier: VERIFIER, enabled: doc.status === 'active', revocationEpoch: doc.revocationEpoch,
            orgId: doc.orgId, accountId: doc.accountId, vmResourceId: doc.vmResourceId, spotOrgNonce: doc.spotOrgNonce,
          }
        : null,
    orgActive: async () => orgActive,
    accountActive: async () => true,
    seenJti: (jti: string) => { if (seen.has(jti)) return true; seen.add(jti); return false; },
  } as unknown as AgentIdentityService;
}

/** A fake MtIdleService recording every ingest — the FACT-WRITE seam. The agent fact only ever reaches HERE. */
function fakeIdle(): { idle: MtIdleService; calls: Array<{ claim: VerifiedAgentClaim; report: IdleReportV1 }> } {
  const calls: Array<{ claim: VerifiedAgentClaim; report: IdleReportV1 }> = [];
  const idle = {
    ingest: async (claim: VerifiedAgentClaim, report: IdleReportV1): Promise<IdleReportAck> => {
      calls.push({ claim, report });
      return { accepted: true, assignedSeq: calls.length, nextReportSec: 60 };
    },
  } as unknown as MtIdleService;
  return { idle, calls };
}

function reportClaims(over: Partial<AgentReportTokenClaims> = {}): AgentReportTokenClaims {
  const iat = Math.floor(NOW_MS / 1000);
  return {
    orgId: 'oeng', accountId: 'a1', vmResourceId: '/subs/s/vm1', spotOrgNonce: 'nonce-1',
    kid: 'k-box1', jti: 'rt-' + Math.random().toString(36).slice(2), iat, exp: iat + 900, revocationEpoch: 3, ...over,
  };
}
function popClaims(over: Partial<PopAssertionClaims> = {}): PopAssertionClaims {
  const iat = Math.floor(NOW_MS / 1000);
  return { kid: 'k-box1', jti: 'p-' + Math.random().toString(36).slice(2), iat, exp: iat + 60, ...over };
}

function makeService(doc: AgentKeyDoc | null = keyDoc(), orgActive = true, clock: () => number = () => NOW_MS) {
  const { registry, reports } = fakeRegistry(doc);
  const { idle, calls } = fakeIdle();
  const svc = new MtAgentService(registry, fakeIdentity(doc, orgActive), new SuppressionMeter(), idle, clock);
  return { svc, calls, reports, registry };
}

function body(over: Partial<IdleReportV1> = {}): IdleReportV1 {
  return {
    v: 1, vmResourceId: '/subs/s/vm1', spotOrgNonce: 'nonce-1', emittedAtMs: NOW_MS, nonce: 'n-' + Math.random(),
    workloadObserved: null, lastActiveAtMs: NOW_MS - 1000, trafficPresent: false, protectedJob: null,
    health: 'unknown', agentVersion: '1.4.0', ...over,
  };
}

// ─── §2.3 /agent/token mint ──────────────────────────────────────────────────────────────────────────────────
describe('MtAgentService.mintToken (§2.3 — bootstrap PoP → short-lived report token; agent cannot widen scope)', () => {
  it('mints a token scoped to the REGISTRY ROW (NOT a body field) on a valid PoP assertion', async () => {
    const { svc } = makeService();
    const assertion = signPopAssertion(popClaims(), VERIFIER);
    const res = await svc.mintToken({ popAssertion: `PoP ${assertion}`.replace('PoP ', ''), correlationId: 'c1' });
    expect(res.token).toBeTruthy();
    expect(res.expiresInSec).toBe(900);
    expect(res.nextRotateBeforeSec).toBe(450);
  });

  it('REJECTS a missing assertion → 401 AGENT_AUTH', async () => {
    const { svc } = makeService();
    await expect(svc.mintToken({ popAssertion: undefined, correlationId: 'c' })).rejects.toMatchObject({ category: 'agent-auth' });
  });

  it('REJECTS a replayed PoP jti → replay (409) (T12)', async () => {
    const { svc } = makeService();
    const a = signPopAssertion(popClaims({ jti: 'fixed' }), VERIFIER);
    await svc.mintToken({ popAssertion: a, correlationId: 'c' });
    await expect(svc.mintToken({ popAssertion: a, correlationId: 'c' })).rejects.toMatchObject({ category: 'replay' });
  });

  it('REJECTS a mint after the credential is DISABLED (instant revoke re-checked at mint)', async () => {
    const { svc } = makeService(keyDoc({ status: 'disabled' }));
    const a = signPopAssertion(popClaims(), VERIFIER);
    await expect(svc.mintToken({ popAssertion: a, correlationId: 'c' })).rejects.toMatchObject({ category: 'agent-auth' });
  });

  it('REJECTS a mint when the bootstrap credential is EXPIRED', async () => {
    const { svc } = makeService(keyDoc({ bootstrapExpiresAt: new Date(NOW_MS - 1) }));
    const a = signPopAssertion(popClaims(), VERIFIER);
    await expect(svc.mintToken({ popAssertion: a, correlationId: 'c' })).rejects.toMatchObject({ category: 'agent-auth' });
  });

  // codex minor (victim-bucket exhaustion floor): a mint flood is rate-limited BEFORE any registry/crypto work. The
  // per-kid bucket is keyed on the UNVERIFIED peekKid, so a global aggregate floor must ALSO bound the flood so a
  // single (possibly victim) kid cannot drive unbounded crypto across the process. A garbage-assertion flood trips
  // a 429 rather than doing per-request signature work unboundedly.
  it('a mint flood is rate-limited (429) before crypto — the global + per-kid floor (codex minor / T5)', async () => {
    const { svc } = makeService();
    let limited = false;
    for (let i = 0; i < 60 && !limited; i++) {
      try {
        await svc.mintToken({ popAssertion: signPopAssertion(popClaims({ jti: `p${i}` }), VERIFIER), correlationId: 'c' });
      } catch (e) {
        if (e instanceof AgentError && e.category === 'rate-limit') limited = true;
      }
    }
    expect(limited).toBe(true);
  });

  // codex round-3 (targeted-victim-DoS close): an attacker who knows a victim kid floods it with BAD-SIGNATURE
  // assertions. These must NOT drain the victim's per-kid fair-share bucket — that bucket is consumed ONLY after a
  // PoP assertion VERIFIES. So even after a forged flood far exceeding the per-kid capacity, the REAL box can still
  // mint with a valid PoP. (The forged flood is bounded only by the global aggregate floor.)
  it('a BAD-SIGNATURE flood on a victim kid does NOT drain its per-kid bucket — the real box can still mint (codex round-3)', async () => {
    const { svc } = makeService(); // per-kid mint bucket capacity is 10
    // 50 forged assertions for the victim kid — 5× the per-kid capacity. Each fails auth (bad signature).
    for (let i = 0; i < 50; i++) {
      const forged = signPopAssertion(popClaims({ jti: `bad${i}` }), 'attacker-key-wrong-zzzzzzzzzzzzzzzz');
      await svc.mintToken({ popAssertion: forged, correlationId: 'c' }).catch((e) => {
        // the forged flood is rejected as auth failure (or, far past the GLOBAL floor, rate-limit) — never silently ok
        expect(e).toBeInstanceOf(AgentError);
        expect(['agent-auth', 'rate-limit']).toContain((e as AgentError).category);
      });
    }
    // the victim's per-kid bucket was never touched by the forged flood → a VALID PoP still mints.
    const ok = await svc.mintToken({ popAssertion: signPopAssertion(popClaims({ jti: 'real' }), VERIFIER), correlationId: 'c' });
    expect(ok.token).toBeTruthy();
  });
});

// ─── §2.2 /agent/idle-report ingest + the threat model ──────────────────────────────────────────────────────
describe('MtAgentService.ingestReport (§2.2 — auth BEFORE org entry; the body never sets the tenant/box)', () => {
  function validToken(over: Partial<AgentReportTokenClaims> = {}): string {
    return signAgentReportToken(reportClaims(over), VERIFIER);
  }

  it('HAPPY: a valid token → delegates to M9 ingest with the claim derived from the TOKEN', async () => {
    const { svc, calls, reports } = makeService();
    const ack = await svc.ingestReport({ reportToken: validToken(), body: body(), correlationId: 'c' });
    expect(ack.accepted).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0].claim).toEqual({ orgId: 'oeng', accountId: 'a1', vmResourceId: '/subs/s/vm1', spotOrgNonce: 'nonce-1' });
    expect(reports).toContain('k-box1'); // diagnosability: last-report stamped
  });

  // T2 — identity forge / spoofed agent
  it('T2: an unsigned / wrong-key token → 401 AGENT_AUTH, NO fact write (no idle.ingest call)', async () => {
    const { svc, calls } = makeService();
    const forged = signAgentReportToken(reportClaims(), 'attacker-key-yyyyyyyyyyyyyyyyyyyy');
    await expect(svc.ingestReport({ reportToken: forged, body: body(), correlationId: 'c' })).rejects.toMatchObject({ category: 'agent-auth' });
    expect(calls).toHaveLength(0); // ADVISORY invariant: a forged report NEVER reaches the fact layer
  });

  it('T2: a missing token → 401, no fact write', async () => {
    const { svc, calls } = makeService();
    await expect(svc.ingestReport({ reportToken: undefined, body: body(), correlationId: 'c' })).rejects.toMatchObject({ category: 'agent-auth' });
    expect(calls).toHaveLength(0);
  });

  // T3 — cross-box (stolen box-A credential reporting as box B): the claim is box A, the body names box B.
  it('T3: the VERIFIED claim is the box authority — a body naming another box does NOT steer the fact', async () => {
    const { svc, calls } = makeService();
    // box-A token; body claims box B. M9.1 passes the claim (box A) — M9 then 401s on the body≠claim mismatch.
    await svc.ingestReport({ reportToken: validToken(), body: body({ vmResourceId: '/subs/s/vmB' }), correlationId: 'c' });
    // the claim handed to M9 is ALWAYS box A (the token), never the body's box B.
    expect(calls[0].claim.vmResourceId).toBe('/subs/s/vm1');
  });

  // T5 — replay (a captured valid token re-sent)
  it('T5: a replayed token jti → replay (409), NO second fact write', async () => {
    const { svc, calls } = makeService();
    const tok = validToken({ jti: 'fixed-jti' });
    await svc.ingestReport({ reportToken: tok, body: body(), correlationId: 'c' });
    await expect(svc.ingestReport({ reportToken: tok, body: body(), correlationId: 'c' })).rejects.toMatchObject({ category: 'replay' });
    expect(calls).toHaveLength(1);
  });

  // revocation
  it('a bumped revocationEpoch (token behind the row) → 401, no fact write (instant revoke lever)', async () => {
    const { svc, calls } = makeService(keyDoc({ revocationEpoch: 9 }));
    await expect(svc.ingestReport({ reportToken: validToken({ revocationEpoch: 3 }), body: body(), correlationId: 'c' })).rejects.toMatchObject({ category: 'agent-auth' });
    expect(calls).toHaveLength(0);
  });

  it('a disabled credential → 401, no fact write', async () => {
    const { svc, calls } = makeService(keyDoc({ status: 'disabled' }));
    await expect(svc.ingestReport({ reportToken: validToken(), body: body(), correlationId: 'c' })).rejects.toMatchObject({ category: 'agent-auth' });
    expect(calls).toHaveLength(0);
  });

  // T6 — DoS rate-limit
  it('T6: a flood past the per-box ingest bucket → 429, bounded (the fact path is not hit past the cap)', async () => {
    const { svc } = makeService();
    let limited = false;
    for (let i = 0; i < 80 && !limited; i++) {
      try {
        await svc.ingestReport({ reportToken: validToken({ jti: `j${i}` }), body: body({ nonce: `n${i}` }), correlationId: 'c' });
      } catch (e) {
        if (e instanceof AgentError && e.category === 'rate-limit') limited = true;
      }
    }
    expect(limited).toBe(true);
  });

  // T13 — future lastActiveAtMs
  it('T13: a FUTURE lastActiveAtMs → coerced null before the fact (a future timestamp is never passed through)', async () => {
    const { svc, calls } = makeService();
    await svc.ingestReport({
      reportToken: validToken(),
      body: body({ lastActiveAtMs: NOW_MS + 10 * 24 * 3600_000, emittedAtMs: NOW_MS }),
      correlationId: 'c',
    });
    expect(calls[0].report.lastActiveAtMs).toBeNull();
  });

  it('a lastActiveAtMs far in the PAST (below the floor) → coerced null (fail-open)', async () => {
    const { svc, calls } = makeService();
    await svc.ingestReport({ reportToken: validToken(), body: body({ lastActiveAtMs: NOW_MS - 90 * 24 * 3600_000 }), correlationId: 'c' });
    expect(calls[0].report.lastActiveAtMs).toBeNull();
  });

  it('a lastActiveAtMs WITHIN the skew window passes through unchanged (legitimate fresh activity preserved)', async () => {
    const { svc, calls } = makeService();
    const fresh = NOW_MS + AGENT_SKEW_MAX_MS - 1000;
    await svc.ingestReport({ reportToken: validToken(), body: body({ lastActiveAtMs: fresh, emittedAtMs: NOW_MS }), correlationId: 'c' });
    expect(calls[0].report.lastActiveAtMs).toBe(fresh);
  });
});

// ─── THE ADVISORY INVARIANT (T1) — proven by a test ─────────────────────────────────────────────────────────
describe('THE ADVISORY INVARIANT (T1 / §1): no agent report can FORCE or PREVENT a power action', () => {
  function validToken(over: Partial<AgentReportTokenClaims> = {}): string {
    return signAgentReportToken(reportClaims(over), VERIFIER);
  }

  it('(force) the agent has NO power authority — ingestReport only feeds M9 ADVISORY facts, never a power call', async () => {
    const { svc, calls } = makeService();
    await svc.ingestReport({ reportToken: validToken(), body: body({ lastActiveAtMs: null, health: 'down' }), correlationId: 'c' });
    // the ONLY effect of an accepted report is a delegated FACT write — there is no power/deallocate/start path here.
    expect(calls).toHaveLength(1);
    const svcAsAny = svc as unknown as Record<string, unknown>;
    // structural proof: the service has no power/compute/deallocate method — it cannot force a stop.
    expect(typeof svcAsAny['deallocate']).toBe('undefined');
    expect(typeof svcAsAny['stop']).toBe('undefined');
    expect(typeof svcAsAny['powerControl']).toBe('undefined');
  });

  it('(prevent — protected-job pin) a renew-LOOP past the suppression budget → the lease is NEUTRALIZED (active:false)', async () => {
    // The meter measures WALL-CLOCK coverage (codex MAJOR-1), so a real pin attack ADVANCES the clock across the
    // loop: renew a max 1h lease every 30 min over >24h of wall-clock. Past ~24h of coverage on ONE jobId the
    // per-job budget is exhausted → the agent can no longer pin the box.
    let t = NOW_MS;
    const { svc, calls } = makeService(keyDoc(), true, () => t);
    let lastReport: IdleReportV1 | undefined;
    let i = 0;
    for (let elapsed = 0; elapsed <= 30 * 3600_000; elapsed += 1800_000, i++) {
      t = NOW_MS + elapsed;
      const iat = Math.floor(t / 1000);
      await svc.ingestReport({
        reportToken: validToken({ jti: `j${i}`, iat, exp: iat + 900 }),
        body: body({ nonce: `n${i}`, protectedJob: { active: true, ttlSec: 3600, jobId: 'pin-job', allowlistVersion: 7 } }),
        correlationId: 'c',
      });
      lastReport = calls[calls.length - 1].report;
      if (lastReport.protectedJob && lastReport.protectedJob.active === false) break;
    }
    // once the cumulative WALL-CLOCK budget is exhausted the lease is forced inactive → can't pin the box forever.
    expect(lastReport?.protectedJob?.active).toBe(false);
    expect(PROTECTED_JOB_MAX_SUPPRESSION_SEC).toBe(86_400);
  });

  it('(prevent — jobId rotation) rotating jobId every tick is STILL capped by the VM-level meter → neutralized', async () => {
    // jobId rotation never exhausts a per-JOB budget, so the VM-level coverage cap (across ALL jobIds) must bind.
    // Advance the clock so each rotated lease covers a fresh wall-clock window; past ~24h of VM-level coverage the
    // lease is neutralized regardless of the per-tick fresh jobId (codex R2-1, the rotation-proof backstop).
    let t = NOW_MS;
    const { svc, calls } = makeService(keyDoc(), true, () => t);
    let lastReport: IdleReportV1 | undefined;
    let i = 0;
    for (let elapsed = 0; elapsed <= 30 * 3600_000; elapsed += 1800_000, i++) {
      t = NOW_MS + elapsed;
      const iat = Math.floor(t / 1000);
      await svc.ingestReport({
        reportToken: validToken({ jti: `r${i}`, iat, exp: iat + 900 }),
        body: body({ nonce: `m${i}`, protectedJob: { active: true, ttlSec: 3600, jobId: `rot-${i}`, allowlistVersion: 7 } }),
        correlationId: 'c',
      });
      lastReport = calls[calls.length - 1].report;
      if (lastReport.protectedJob && lastReport.protectedJob.active === false) break;
    }
    expect(lastReport?.protectedJob?.active).toBe(false); // the VM cap binds regardless of jobId (codex R2-1)
  });

  it('(prevent — within budget) a legitimate ALLOWLISTED protected job UNDER budget keeps active:true', async () => {
    const { svc, calls } = makeService();
    await svc.ingestReport({
      reportToken: validToken(),
      body: body({ protectedJob: { active: true, ttlSec: 600, jobId: 'real-job', allowlistVersion: 7 } }),
      correlationId: 'c',
    });
    expect(calls[0].report.protectedJob?.active).toBe(true);
  });

  it('(prevent — forged "active forever") even a future-active lie is bounded: the activity value is nulled (T13)', async () => {
    const { svc, calls } = makeService();
    await svc.ingestReport({
      reportToken: validToken(),
      body: body({ lastActiveAtMs: NOW_MS + 365 * 24 * 3600_000 }),
      correlationId: 'c',
    });
    // the forged forever-future activity never reaches the kernel as a real fact → can't pin idle math.
    expect(calls[0].report.lastActiveAtMs).toBeNull();
  });
});

// ─── codex-review hardening: scope-rebind, allowlist gate, org-active, M9-error passthrough, no-charge-on-reject ──
describe('codex-review hardening (§2.2 — the boundary fixes)', () => {
  function validToken(over: Partial<AgentReportTokenClaims> = {}): string {
    return signAgentReportToken(reportClaims(over), VERIFIER);
  }

  it('BLOCKER-1: a self-signed token with WIDENED scope (different org) → 401, NO fact write (scope rebind)', async () => {
    const { svc, calls } = makeService(); // row is org oeng
    const widened = signAgentReportToken(reportClaims({ orgId: 'victim-org' }), VERIFIER);
    await expect(svc.ingestReport({ reportToken: widened, body: body(), correlationId: 'c' })).rejects.toMatchObject({ category: 'agent-auth' });
    expect(calls).toHaveLength(0);
  });

  it('BLOCKER-1: a self-signed token claiming a FUTURE revocationEpoch (to dodge a bump) → 401 (exact epoch)', async () => {
    const { svc, calls } = makeService(keyDoc({ revocationEpoch: 3 }));
    const future = signAgentReportToken(reportClaims({ revocationEpoch: 99 }), VERIFIER);
    await expect(svc.ingestReport({ reportToken: future, body: body(), correlationId: 'c' })).rejects.toMatchObject({ category: 'agent-auth' });
    expect(calls).toHaveLength(0);
  });

  it('MAJOR-4: a protected-job with a MISSING allowlistVersion → treated NOT protected (allowlist gate)', async () => {
    const { svc, calls } = makeService();
    await svc.ingestReport({
      reportToken: validToken(),
      body: body({ protectedJob: { active: true, ttlSec: 600, jobId: 'j' } }), // no allowlistVersion
      correlationId: 'c',
    });
    expect(calls[0].report.protectedJob?.active).toBe(false);
  });

  it('MAJOR-4: a protected-job with a STALE allowlistVersion (≠ the row) → treated NOT protected', async () => {
    const { svc, calls } = makeService(keyDoc({ allowlistVersion: 7 }));
    await svc.ingestReport({
      reportToken: validToken(),
      body: body({ protectedJob: { active: true, ttlSec: 600, jobId: 'j', allowlistVersion: 3 } }),
      correlationId: 'c',
    });
    expect(calls[0].report.protectedJob?.active).toBe(false);
  });

  it('MAJOR-6: a SUSPENDED org → 404 org-gate, NO fact write (checked before tenant entry)', async () => {
    const { svc, calls } = makeService(keyDoc(), /* orgActive */ false);
    await expect(svc.ingestReport({ reportToken: validToken(), body: body(), correlationId: 'c' })).rejects.toMatchObject({ category: 'org-gate' });
    expect(calls).toHaveLength(0);
  });

  // codex MAJOR-4 (account-active): the design §2.2 step 5 + the mirrored activator path (mt-activator.service.ts
  // checks accountCredentialActive) require the credential's ACCOUNT to be active (not disabled / credential not
  // expired) BEFORE any tenant fact write — org-active alone is not enough. A still-active org but a disabled /
  // credential-expired account must NOT keep writing agent facts. Checked before boundReport + idle.ingest.
  it('codex MAJOR-4: an INACTIVE account (org active, account disabled/expired) → 404, NO fact write', async () => {
    const { registry } = fakeRegistry(keyDoc());
    const calls: Array<{ claim: VerifiedAgentClaim; report: IdleReportV1 }> = [];
    const idle = {
      ingest: async (claim: VerifiedAgentClaim, report: IdleReportV1) => { calls.push({ claim, report }); return { accepted: true, assignedSeq: 1, nextReportSec: 60 } as IdleReportAck; },
    } as unknown as MtIdleService;
    // identity: org active but account INACTIVE
    const ident = { ...fakeIdentity(keyDoc()), accountActive: async () => false } as unknown as AgentIdentityService;
    const svc = new MtAgentService(registry, ident, new SuppressionMeter(), idle, () => NOW_MS);
    await expect(svc.ingestReport({ reportToken: validToken(), body: body(), correlationId: 'c' })).rejects.toMatchObject({ category: 'org-gate' });
    expect(calls).toHaveLength(0);
  });

  it('MAJOR-5: a DELEGATED M9 IdleError propagates UNCHANGED (its own HTTP status), not masked', async () => {
    const { registry } = fakeRegistry(keyDoc());
    const calls: unknown[] = [];
    const idle = {
      ingest: async () => { calls.push(1); throw new HttpExceptionLike(); },
    } as unknown as MtIdleService;
    const svc = new MtAgentService(registry, fakeIdentity(keyDoc()), new SuppressionMeter(), idle, () => NOW_MS);
    await expect(svc.ingestReport({ reportToken: validToken(), body: body(), correlationId: 'c' })).rejects.toBeInstanceOf(HttpExceptionLike);
  });

  it('MAJOR-7: a report M9 REJECTS (accepted:false) is REFUNDED — does NOT burn suppression budget', async () => {
    const { registry } = fakeRegistry(keyDoc());
    const meter = new SuppressionMeter();
    // M9's ingest ADVANCES the clock DURING the await (real time passes between the charge and the refund). This is
    // the exact codex round-2 scenario: a refund that used a fresh this.nowMs() would target the WRONG interval and
    // silently burn budget. The loop spans >30h of NON-overlapping wall-clock windows (2h apart), so WITHOUT a
    // correct refund the 24h cap would be exhausted and the final charge REJECTED — the refund is fully load-bearing.
    let t = NOW_MS;
    const rejecting = { ingest: async () => { t += 5 * 60_000; return { accepted: false, assignedSeq: 0, nextReportSec: 60 }; } } as unknown as MtIdleService;
    const svc = new MtAgentService(registry, fakeIdentity(keyDoc()), meter, rejecting, () => t);
    for (let i = 0; i < 30; i++) {
      t = NOW_MS + i * 2 * 3600_000; // a fresh 1h window every 2h → 16 windows over 30h, well past the 24h cap
      const iat = Math.floor(t / 1000);
      await svc.ingestReport({
        reportToken: validToken({ jti: `x${i}`, iat, exp: iat + 900 }),
        body: body({ nonce: `q${i}`, protectedJob: { active: true, ttlSec: 3600, jobId: 'j', allowlistVersion: 7 } }),
        correlationId: 'c',
      });
    }
    // every charge was refunded at its EXACT atMs → the budget is fully free, a fresh charge is admitted.
    expect(meter.charge('/subs/s/vm1', 'j', 3600, t + 3600_000).allowed).toBe(true);
  });

  it('MAJOR-7: a report M9 THROWS on (e.g. body≠claim 401) is also REFUNDED (no budget burn on a throw)', async () => {
    const { registry } = fakeRegistry(keyDoc());
    const meter = new SuppressionMeter();
    let t = NOW_MS;
    // the clock advances DURING ingest before the throw — the refund must still hit the charged interval (round-2).
    const throwing = { ingest: async () => { t += 5 * 60_000; throw new Error('m9 reject'); } } as unknown as MtIdleService;
    const svc = new MtAgentService(registry, fakeIdentity(keyDoc()), meter, throwing, () => t);
    for (let i = 0; i < 30; i++) {
      t = NOW_MS + i * 2 * 3600_000;
      const iat = Math.floor(t / 1000);
      await svc.ingestReport({
        reportToken: validToken({ jti: `t${i}`, iat, exp: iat + 900 }),
        body: body({ nonce: `r${i}`, protectedJob: { active: true, ttlSec: 3600, jobId: 'j', allowlistVersion: 7 } }),
        correlationId: 'c',
      }).catch(() => undefined);
    }
    expect(meter.charge('/subs/s/vm1', 'j', 3600, t + 3600_000).allowed).toBe(true);
  });

  it('round-2 #2: a single 24h-ttlSec protected lease is server-CLAMPED to 3600 before M9 stamps it', async () => {
    const { svc, calls } = makeService();
    await svc.ingestReport({
      reportToken: validToken(),
      body: body({ protectedJob: { active: true, ttlSec: 86_400, jobId: 'j', allowlistVersion: 7 } }),
      correlationId: 'c',
    });
    expect(calls[0].report.protectedJob?.ttlSec).toBe(3600); // PROTECTED_JOB_MAX_TTL_SEC — never a 24h single lease
    expect(calls[0].report.protectedJob?.active).toBe(true);
  });
});

/** A stand-in HttpException (M9's IdleError IS one) — proves the controller/service let it pass through. */
class HttpExceptionLike extends Error {
  getStatus() { return 400; }
}
