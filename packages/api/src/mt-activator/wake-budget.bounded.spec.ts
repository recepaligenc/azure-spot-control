/**
 * WakeBudget — the MAP is bounded, not just the arrays inside it.
 *
 * The arrays were always pruned to their window; the map keeping them was not, so one entry per distinct
 * accountId / host / boxAzureId survived for the life of the process. In a multi-tenant control plane where boxes
 * are created and destroyed constantly, that grows with lifetime CHURN — invisible under load testing, visible
 * months later as "the long-running instance got slow". Found 2026-07-27 by the in-memory accumulation inventory.
 */
import { WakeBudget, DEFAULT_WAKE_BUDGET, pressure } from './wake-budget';

const keys = (n: number) => ({ accountId: `acct-${n}`, host: `h${n}.example.com`, boxAzureId: `/vm/${n}` });

describe('WakeBudget — bounded key retention', () => {
  it('does not keep a key whose window has fully elapsed', () => {
    const b = new WakeBudget();
    b.record(keys(1), 0);
    expect(b.keyCount).toBeGreaterThan(0);
    b.record(keys(2), 2 * 60 * 60_000); // 2h later — every window of key 1 is dead
    expect(b.keyCount).toBe(3); // only key 2's three buckets remain
  });

  it('does not accumulate across many CHURNED boxes — the leak this pins', () => {
    const b = new WakeBudget();
    let t = 0;
    for (let i = 0; i < 400; i++) {
      t += 60 * 60_000 + 1_000; // each box appears an hour apart, then is never seen again
      b.record(keys(i), t);
    }
    expect(b.keyCount).toBe(3); // before the fix this was 1200 and rising
  });

  it('drops a key as soon as check() finds its window empty', () => {
    const b = new WakeBudget();
    b.record(keys(1), 0);
    b.check(keys(1), 2 * 60 * 60_000); // all three windows now empty
    expect(b.keyCount).toBe(0);
  });

  it('KEEPS live windows — bounding must never hand back budget that was already spent', () => {
    const b = new WakeBudget();
    for (let i = 0; i < 12; i++) b.record(keys(1), i * 1_000); // 12 wakes for one box inside the hour
    const verdict = b.check(keys(1), 12_000);
    expect(verdict).toEqual({ ok: false, scope: 'host', limit: 12 }); // still over budget, i.e. history survived
  });

  it('enforces a hard key ceiling against key rotation', () => {
    const b = new WakeBudget();
    // 12k distinct boxes inside ONE window — expiry cannot help here, only the cap can.
    for (let i = 0; i < 12_000; i++) b.record({ accountId: 'a', host: 'h', boxAzureId: `/vm/${i}` }, 1_000);
    expect(b.keyCount).toBeLessThanOrEqual(10_000);
  });

  it('sacrifices the ROTATED keys, not the aggregate account/host buckets, under a flood', () => {
    // The first version of the cap evicted the oldest-INSERTED key, which in a same-instant flood was the account
    // bucket — handing back exactly the budget the aggregate limiter exists to hold. This pins the fix.
    const b = new WakeBudget();
    for (let i = 0; i < 12_000; i++) b.record({ accountId: 'a', host: 'h', boxAzureId: `/vm/${i}` }, 1_000);
    // The account bucket accumulated 12k hits and must have survived, so the account limit is still enforced.
    expect(b.check({ accountId: 'a', host: 'h', boxAzureId: '/vm/new' }, 1_000)).toEqual({ ok: false, scope: 'account', limit: 60 });
  });

  it('a MORE RECENT flood of one-hit keys does not evict the account bucket that is limiting it', () => {
    // codex U6-r5: ordering by (last activity, hit count) still sacrificed the aggregate limiter, because recency
    // dominated — an account bucket with 60 hits at T lost to 10k one-hit keys at T+1. Hit count now comes first.
    const b = new WakeBudget();
    for (let i = 0; i < 60; i++) b.record({ accountId: 'victim', host: 'h', boxAzureId: `/vm/seed${i}` }, 1_000);
    expect(b.check({ accountId: 'victim', host: 'h', boxAzureId: '/vm/x' }, 1_000).ok).toBe(false); // limiting now
    // now flood with 12k FRESHER single-hit box keys under a different account
    for (let i = 0; i < 12_000; i++) b.record({ accountId: `noise${i}`, host: `n${i}`, boxAzureId: `/vm/n${i}` }, 2_000);
    expect(b.keyCount).toBeLessThanOrEqual(10_000); // the memory bound still holds
    // and the victim's account budget was NOT handed back
    expect(b.check({ accountId: 'victim', host: 'h2', boxAzureId: '/vm/y' }, 2_000)).toEqual({ ok: false, scope: 'account', limit: 60 });
  });

  it('prunes each scope by ITS OWN window — an expired minute-bucket does not linger for an hour', () => {
    // The first evictStale used one 1h threshold for every scope, so stale account/host hits survived up to an hour
    // and inflated the hit count the cap sorts on (codex U6-r5).
    const b = new WakeBudget();
    for (let i = 0; i < 12; i++) b.record({ accountId: 'a', host: 'h', boxAzureId: '/vm/1' }, 1_000);
    // Immediately: the HOST minute bucket is at its limit of 12 and trips first.
    expect(b.check({ accountId: 'a', host: 'h', boxAzureId: '/vm/1' }, 1_000)).toEqual({ ok: false, scope: 'host', limit: 12 });
    // 5 minutes later the account+host MINUTE windows are dead but the box HOUR window is not, so the verdict moves
    // to 'box'. A single 1h threshold for every scope would have kept the host hits alive and still said 'host'.
    b.record({ accountId: 'other', host: 'other', boxAzureId: '/vm/other' }, 5 * 60_000);
    expect(b.check({ accountId: 'a', host: 'h', boxAzureId: '/vm/1' }, 5 * 60_000)).toEqual({ ok: false, scope: 'box', limit: 12 });
  });

  describe('U6-MEM-3 — tenant isolation of the key cap', () => {
    it('one tenant\'s key flood does NOT evict another tenant\'s buckets', () => {
      // The governing rule: one company must never reach — or here, degrade — another company's state. With a single
      // global ceiling, tenant A could erase tenant B's spend history just by generating keys.
      const b = new WakeBudget();
      for (let i = 0; i < 60; i++) b.record({ accountId: 'victim', host: 'vh', boxAzureId: `/vm/v${i}` }, 1_000);
      expect(b.check({ accountId: 'victim', host: 'vh', boxAzureId: '/vm/x' }, 1_000).ok).toBe(false); // limiting

      // A different tenant floods 30k keys — six times the whole global ceiling.
      for (let i = 0; i < 30_000; i++) b.record({ accountId: 'noisy', host: `nh${i}`, boxAzureId: `/vm/n${i}` }, 2_000);

      // The victim's account bucket survived and is still enforcing.
      expect(b.check({ accountId: 'victim', host: 'vh2', boxAzureId: '/vm/y' }, 2_000))
        .toEqual({ ok: false, scope: 'account', limit: 60 });
    });

    it('the flooding tenant is the one that pays — its own keys are capped', () => {
      const b = new WakeBudget();
      for (let i = 0; i < 30_000; i++) b.record({ accountId: 'noisy', host: `h${i}`, boxAzureId: `/vm/${i}` }, 1_000);
      expect(b.keyCountForAccount('noisy')).toBeLessThanOrEqual(2_000);
      expect(b.keyCount).toBeLessThanOrEqual(10_000); // the memory ceiling still holds
    });

    it('a quiet tenant keeps its keys while a noisy one is capped', () => {
      const b = new WakeBudget();
      b.record({ accountId: 'quiet', host: 'qh', boxAzureId: '/vm/q' }, 1_000);
      for (let i = 0; i < 30_000; i++) b.record({ accountId: 'noisy', host: `h${i}`, boxAzureId: `/vm/${i}` }, 1_000);
      expect(b.keyCountForAccount('quiet')).toBe(3); // account + host + box, untouched
    });

    it('ranks by PRESSURE (hits ÷ that bucket\'s own limit), which disagrees with raw hit count', () => {
      // Proven on the rule itself. The victim choice is NOT observable through `check()`: a bucket below its own
      // limit changes no verdict, so exactly the buckets this ranking sacrifices are invisible from outside. Two
      // earlier attempts to prove it end-to-end were green with the ranking mutated back to raw count — a test that
      // cannot fail is not evidence, so this asserts the comparison directly instead of pretending otherwise.
      const L = DEFAULT_WAKE_BUDGET; // account 60/min, host 12/min, box 12/hour

      // The disagreement, concretely: MORE hits but LOWER pressure.
      expect(pressure('a:acct', 60, L)).toBe(1); //      60 of 60
      expect(pressure('b:/vm/hot', 24, L)).toBe(2); //   24 of 12 — twice over
      expect(60).toBeGreaterThan(24); // raw count would sacrifice the box…
      expect(pressure('a:acct', 60, L)).toBeLessThan(pressure('b:/vm/hot', 24, L)); // …pressure sacrifices the account

      // And the per-scope limits really are the divisor, not one shared number.
      expect(pressure('h:host', 12, L)).toBe(1);
      expect(pressure('b:/vm/x', 12, L)).toBe(1);
      expect(pressure('a:x', 12, L)).toBeCloseTo(0.2); // 12 of 60
    });
  });
});
