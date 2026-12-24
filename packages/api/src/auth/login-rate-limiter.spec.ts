import { LoginRateLimiter } from './login-rate-limiter.service';

describe('LoginRateLimiter', () => {
  let limiter: LoginRateLimiter;
  const ip = '203.0.113.7';

  beforeEach(() => {
    limiter = new LoginRateLimiter();
  });

  it('allows by default', () => {
    expect(limiter.check(ip).allowed).toBe(true);
  });

  it('locks out after 5 failures', () => {
    for (let i = 0; i < 5; i++) limiter.fail(ip);
    const res = limiter.check(ip);
    expect(res.allowed).toBe(false);
    expect(res.retryAfterSec).toBeGreaterThan(0);
  });

  it('stays allowed at 4 failures', () => {
    for (let i = 0; i < 4; i++) limiter.fail(ip);
    expect(limiter.check(ip).allowed).toBe(true);
  });

  it('reset clears the lock', () => {
    for (let i = 0; i < 5; i++) limiter.fail(ip);
    limiter.reset(ip);
    expect(limiter.check(ip).allowed).toBe(true);
  });

  it('isolates by key (per IP)', () => {
    for (let i = 0; i < 5; i++) limiter.fail(ip);
    expect(limiter.check('198.51.100.2').allowed).toBe(true);
  });

  it('evicts expired entries (no unbounded growth) and clears the lock after the window', () => {
    const real = Date.now;
    const base = 1_000_000_000_000;
    try {
      jest.spyOn(Date, 'now').mockReturnValue(base);
      for (let i = 0; i < 5; i++) limiter.fail(ip);
      expect(limiter.check(ip).allowed).toBe(false);

      // Jump past both the window (15m) and the lock (15m).
      jest.spyOn(Date, 'now').mockReturnValue(base + 31 * 60 * 1000);
      expect(limiter.check(ip).allowed).toBe(true);
      // Internal map should have dropped the stale entry.
      expect((limiter as unknown as { attempts: Map<string, unknown> }).attempts.size).toBe(0);
    } finally {
      Date.now = real;
    }
  });
});
