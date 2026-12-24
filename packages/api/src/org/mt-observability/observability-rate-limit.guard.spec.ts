import { HttpException, HttpStatus, type ExecutionContext } from '@nestjs/common';
import { ObservabilityRateLimitGuard } from './observability-rate-limit.guard';

// Behavior-named tests (§2 TDD) for the O7 per-org DoS / live-amplification bound. A token bucket keyed by the
// SESSION-resolved (orgId,userId) — NEVER a request param — answers 429 over the limit, with a STRICTER bucket for
// the expensive paths (?live=1 / POST /export) so a live cloud read can't be amplified one-per-request.

function execCtx(req: Record<string, unknown>): ExecutionContext {
  return { switchToHttp: () => ({ getRequest: () => req }) } as unknown as ExecutionContext;
}
const cheapReq = (orgId = 'oeng', userId = 'u1') => ({ orgContext: { orgId, userId }, query: {}, method: 'GET', path: '/v1/mt/observability/metrics' });
const liveReq = (orgId = 'oeng', userId = 'u1') => ({ orgContext: { orgId, userId }, query: { live: '1' }, method: 'GET', path: '/v1/mt/observability/drift' });
const exportReq = (orgId = 'oeng', userId = 'u1') => ({ orgContext: { orgId, userId }, query: {}, method: 'POST', path: '/v1/mt/observability/export' });

describe('ObservabilityRateLimitGuard — O7 per-org DoS / amplification bound', () => {
  it('allows a normal burst of cheap reads, then 429s once the bucket is drained', () => {
    const g = new ObservabilityRateLimitGuard();
    let allowed = 0;
    let throttled = 0;
    for (let i = 0; i < 200; i++) {
      try { if (g.canActivate(execCtx(cheapReq()))) allowed += 1; } catch { throttled += 1; }
    }
    expect(allowed).toBeGreaterThanOrEqual(50); // a generous burst is allowed (dashboards poll several panels)
    expect(throttled).toBeGreaterThan(0); // but the bucket IS bounded — a flood eventually 429s
  });

  it('the expensive (live/export) bucket is much stricter than the cheap one', () => {
    const g = new ObservabilityRateLimitGuard();
    let liveAllowed = 0;
    for (let i = 0; i < 200; i++) {
      try { if (g.canActivate(execCtx(liveReq()))) liveAllowed += 1; } catch { /* 429 */ }
    }
    // the strict bucket caps live cloud reads to a handful — NOT one-per-request amplification
    expect(liveAllowed).toBeLessThanOrEqual(15);
    expect(liveAllowed).toBeGreaterThan(0);
  });

  it('POST /export uses the strict expensive bucket too', () => {
    const g = new ObservabilityRateLimitGuard();
    let allowed = 0;
    for (let i = 0; i < 200; i++) {
      try { if (g.canActivate(execCtx(exportReq()))) allowed += 1; } catch { /* 429 */ }
    }
    expect(allowed).toBeLessThanOrEqual(15);
  });

  it('one org draining its bucket does NOT throttle a DIFFERENT org (keyed per-org)', () => {
    const g = new ObservabilityRateLimitGuard();
    for (let i = 0; i < 200; i++) { try { g.canActivate(execCtx(liveReq('orgA', 'u1'))); } catch { /* drain A */ } }
    // a fresh org's first expensive request is still allowed — the key is per (org,user), not global
    expect(g.canActivate(execCtx(liveReq('orgB', 'u2')))).toBe(true);
  });

  it('over the limit it throws 429 (TooManyRequests), not a silent allow', () => {
    const g = new ObservabilityRateLimitGuard();
    let last: unknown;
    for (let i = 0; i < 200; i++) {
      try { g.canActivate(execCtx(liveReq())); } catch (e) { last = e; }
    }
    expect(last).toBeInstanceOf(HttpException);
    expect((last as HttpException).getStatus()).toBe(HttpStatus.TOO_MANY_REQUESTS);
  });

  it('fails CLOSED (403) when no org/user can be resolved — never an unkeyed bypass', () => {
    const g = new ObservabilityRateLimitGuard();
    expect(() => g.canActivate(execCtx({ query: {}, method: 'GET', path: '/x' }))).toThrow(HttpException);
    try { g.canActivate(execCtx({ query: {}, method: 'GET', path: '/x' })); } catch (e) {
      expect((e as HttpException).getStatus()).toBe(HttpStatus.FORBIDDEN);
    }
  });
});
