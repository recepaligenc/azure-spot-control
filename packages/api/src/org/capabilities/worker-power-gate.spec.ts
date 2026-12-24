import { workerPowerGate, powerEffectiveAfterSuccessfulList } from './worker-power-gate';

/** The ONE rule the worker, the dry-run and the forecast share (2026-09-22). */
describe('workerPowerGate', () => {
  const acct = (over: Record<string, unknown> = {}) => ({ _id: 'a1', orgId: 'o1', capabilityIntent: { power: true }, ...over }) as never;
  it('no account → the worker never reaches the box', () => {
    expect(workerPowerGate(null)).toBe('no-account');
    expect(workerPowerGate(undefined)).toBe('no-account');
  });
  it('a failing sign-in, or a stored role rejection, is "failing" — never "on" (F4)', () => {
    expect(workerPowerGate(acct({ lastError: 'AADSTS7000215' }))).toBe('failing');
    expect(workerPowerGate(acct({ lastRoleErrorCategory: 'forbidden' }))).toBe('failing');
    expect(workerPowerGate(acct({ lastRoleErrorCategory: 'unauthorized' }))).toBe('failing');
  });
  it("a TRANSIENT stored role error is not a rejection — the worker's next list decides", () => {
    expect(workerPowerGate(acct({ lastRoleErrorCategory: 'transient' }))).toBe('on');
  });
  it('power switched off by the admin → off; on → on', () => {
    expect(workerPowerGate(acct({ capabilityIntent: { power: false } }))).toBe('off');
    expect(workerPowerGate(acct())).toBe('on');
  });
  it('agrees with what the worker evaluates after a successful list', () => {
    for (const a of [acct(), acct({ capabilityIntent: { power: false } }), acct({ deniedAt: new Date() })]) {
      const gate = workerPowerGate(a);
      expect(gate === 'on').toBe(powerEffectiveAfterSuccessfulList(a));
    }
  });
});
