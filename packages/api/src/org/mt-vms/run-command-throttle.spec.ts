import { RunCommandThrottle } from './run-command-throttle';

// Deterministic window: 3 per 1000ms so the tests never depend on wall-clock beyond a mocked Date.now.
const makeThrottle = () => {
  process.env.RUN_CMD_MAX_PER_WINDOW = '3';
  process.env.RUN_CMD_WINDOW_MS = '1000';
  return new RunCommandThrottle();
};

describe('RunCommandThrottle', () => {
  afterEach(() => {
    delete process.env.RUN_CMD_MAX_PER_WINDOW;
    delete process.env.RUN_CMD_WINDOW_MS;
    jest.restoreAllMocks();
  });

  describe('per-(org,user) rate limit', () => {
    it('allows up to the cap, then blocks with a retryAfter', () => {
      const t = makeThrottle();
      const key = 'orgA:userX';
      for (let i = 0; i < 3; i++) {
        expect(t.checkRate(key).allowed).toBe(true);
        t.recordRate(key);
      }
      const over = t.checkRate(key);
      expect(over.allowed).toBe(false);
      expect(over.retryAfterSec).toBeGreaterThan(0);
      expect(over.retryAfterSec).toBeLessThanOrEqual(1); // window is 1s
    });

    it('checkRate is PURE — it does not consume the budget (only recordRate does)', () => {
      const t = makeThrottle();
      const key = 'orgA:userX';
      // 100 checks without recording must never exhaust the budget
      for (let i = 0; i < 100; i++) expect(t.checkRate(key).allowed).toBe(true);
      // now 3 recorded attempts still fit
      for (let i = 0; i < 3; i++) { expect(t.checkRate(key).allowed).toBe(true); t.recordRate(key); }
      expect(t.checkRate(key).allowed).toBe(false);
    });

    it('resets after the window elapses', () => {
      const t = makeThrottle();
      const key = 'orgA:userX';
      const base = 1_000_000_000_000;
      jest.spyOn(Date, 'now').mockReturnValue(base);
      for (let i = 0; i < 3; i++) t.recordRate(key);
      expect(t.checkRate(key).allowed).toBe(false);
      jest.spyOn(Date, 'now').mockReturnValue(base + 1001); // window elapsed
      expect(t.checkRate(key).allowed).toBe(true);
    });

    it('isolates budgets per key — one user hitting the cap does not block another', () => {
      const t = makeThrottle();
      for (let i = 0; i < 3; i++) t.recordRate('orgA:userX');
      expect(t.checkRate('orgA:userX').allowed).toBe(false);
      expect(t.checkRate('orgA:userY').allowed).toBe(true); // same org, different user
      expect(t.checkRate('orgB:userX').allowed).toBe(true); // different org
    });
  });

  describe('per-VM in-flight mutex', () => {
    it('acquire succeeds once, then rejects a second concurrent holder until released', () => {
      const t = makeThrottle();
      expect(t.acquire('orgA:vm1')).toBe(true);
      expect(t.acquire('orgA:vm1')).toBe(false); // already running on this VM
      expect(t.acquire('orgA:vm2')).toBe(true); // a DIFFERENT VM is unaffected
      t.release('orgA:vm1');
      expect(t.acquire('orgA:vm1')).toBe(true); // released → acquirable again
    });

    it('is org-scoped — the same vmId under two orgs never collides', () => {
      const t = makeThrottle();
      expect(t.acquire('orgA:vm1')).toBe(true);
      expect(t.acquire('orgB:vm1')).toBe(true); // different org, same vmId
    });
  });

  it('hard-caps the rate map so identity rotation cannot grow it without bound', () => {
    process.env.RUN_CMD_MAX_PER_WINDOW = '3';
    process.env.RUN_CMD_WINDOW_MS = '100000'; // long window so nothing evicts by time
    const t = new RunCommandThrottle();
    // 10_000 is the cap; push well past it with unique keys — the map must not exceed the cap.
    for (let i = 0; i < 10_050; i++) t.recordRate(`orgA:user${i}`);
    // @ts-expect-error — reach into the private map for the invariant assertion
    expect((t.rate as Map<string, unknown>).size).toBeLessThanOrEqual(10_000);
  });
});
