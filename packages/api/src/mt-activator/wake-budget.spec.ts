import { WakeBudget } from './wake-budget';

const keys = { accountId: 'a1', host: 'box.acme.dev', boxAzureId: '/sub/x/vm-1' };

describe('WakeBudget (§5 — a spend BOUND, not access control; three sliding windows)', () => {
  it('admits wakes up to each limit, then 429s on the per-BOX hourly cap (no extra start past the cap)', () => {
    const b = new WakeBudget({ perAccountPerMin: 100, perHostPerMin: 100, perBoxPerHour: 3 });
    const t = 1_000_000;
    for (let i = 0; i < 3; i++) {
      expect(b.check(keys, t)).toEqual({ ok: true });
      b.record(keys, t);
    }
    expect(b.check(keys, t)).toEqual({ ok: false, scope: 'box', limit: 3 }); // the 4th in the hour is refused
  });

  it('enforces the per-HOST minute window distinctly from per-box', () => {
    const b = new WakeBudget({ perAccountPerMin: 100, perHostPerMin: 2, perBoxPerHour: 100 });
    const t = 1_000_000;
    b.record(keys, t); b.record(keys, t);
    expect(b.check(keys, t)).toEqual({ ok: false, scope: 'host', limit: 2 });
  });

  it('enforces the per-ACCOUNT minute window', () => {
    const b = new WakeBudget({ perAccountPerMin: 1, perHostPerMin: 100, perBoxPerHour: 100 });
    const t = 1_000_000;
    b.record(keys, t);
    expect(b.check(keys, t)).toEqual({ ok: false, scope: 'account', limit: 1 });
  });

  it('SLIDING window — old hits outside the window no longer count (the box cap resets after an hour)', () => {
    const b = new WakeBudget({ perAccountPerMin: 100, perHostPerMin: 100, perBoxPerHour: 1 });
    const t = 1_000_000;
    b.record(keys, t);
    expect(b.check(keys, t)).toEqual({ ok: false, scope: 'box', limit: 1 });
    expect(b.check(keys, t + 60 * 60_000 + 1)).toEqual({ ok: true }); // an hour+1ms later → window cleared
  });

  it('two DIFFERENT boxes do not share a per-box budget (independent keys)', () => {
    const b = new WakeBudget({ perAccountPerMin: 100, perHostPerMin: 100, perBoxPerHour: 1 });
    const t = 1_000_000;
    b.record(keys, t);
    expect(b.check({ ...keys, host: 'other.acme.dev', boxAzureId: '/sub/x/vm-2' }, t)).toEqual({ ok: true });
  });
});
