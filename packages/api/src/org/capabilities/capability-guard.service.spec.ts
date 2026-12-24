/**
 * The capability gate's SERVICE half — the parts a pure decision cannot own: the org-bound resolve, the
 * once-per-operation recheck, the atomic token consumption, and the refusal audit.
 */
import { CapabilityGuardService, type CapabilityRecheck } from './capability-guard.service';
import type { RecheckOutcome } from './capability-decision';

const CTX = { orgId: 'oA', userId: 'u1', role: 'org-admin', subtreeIds: ['oA'] } as never;
const fresh = new Date();

function harness(account: Record<string, unknown> | null, outcome: RecheckOutcome = 'skipped') {
  const get = jest.fn(async () => account);
  const consumeRetryGrant = jest.fn(async () => true);
  const append = jest.fn(async (_ctx: unknown, _entry: { action: string; detail: string }) => undefined);
  const run = jest.fn(async (): Promise<RecheckOutcome> => outcome);
  const svc = new CapabilityGuardService(
    { get, consumeRetryGrant } as never,
    { append } as never,
    { run } as unknown as CapabilityRecheck,
  );
  return { svc, get, consumeRetryGrant, append, run };
}

const granted = (over: Record<string, unknown> = {}) => ({
  _id: 'acct-1', subscriptionId: 'sub-1', scopeRg: 'spot-rg', credentialGeneration: 2,
  capabilityIntent: { power: true, governance: true }, lastRoleOkAt: fresh, ...over,
});

describe('CapabilityGuardService.decide', () => {
  it('issues a permit fenced on the account’s CURRENT generation and scope', async () => {
    const h = harness(granted());
    const d = await h.svc.decide(CTX, 'acct-1', 'power');
    expect(d.allowed).toBe(true);
    expect(d.allowed && d.permit.binding).toMatchObject({ orgId: 'oA', accountId: 'acct-1', credentialGeneration: 2, scope: 'spot-rg' });
  });

  it('refuses `missing` for an account not in this org, and NEVER rechecks it', async () => {
    // The org-bound resolve is the IDOR property: a foreign id is simply absent, so it cannot be gated into
    // existence — and we must not spend an Azure call discovering that.
    const h = harness(null);
    expect(await h.svc.decide(CTX, 'someone-elses', 'power')).toEqual({ allowed: false, cause: 'missing' });
    expect(h.run).not.toHaveBeenCalled();
  });

  it('refuses a DISABLED capability before any recheck — no credential, no Azure call', async () => {
    const h = harness(granted({ capabilityIntent: { power: false } }));
    expect(await h.svc.decide(CTX, 'acct-1', 'power')).toEqual({ allowed: false, cause: 'disabled' });
    expect(h.run).not.toHaveBeenCalled();
  });

  it('AUDITS every refusal, with an action that never claims the operation happened', async () => {
    const h = harness(granted({ capabilityIntent: { power: false } }));
    await h.svc.decide(CTX, 'acct-1', 'power');
    expect(h.append).toHaveBeenCalledWith(CTX, expect.objectContaining({ action: 'capability-refused' }));
    expect(h.append.mock.calls[0]?.[1]?.detail).toContain('disabled');
  });

  it('refuses on a complete NotAllowed from the recheck', async () => {
    const h = harness(granted(), 'not-allowed');
    expect(await h.svc.decide(CTX, 'acct-1', 'power')).toEqual({ allowed: false, cause: 'denied' });
  });

  it('a recheck that THROWS is inconclusive, never a denial — an outage is not a revocation', async () => {
    const h = harness(granted());
    h.run.mockRejectedValueOnce(new Error('ARM timeout'));
    const d = await h.svc.decide(CTX, 'acct-1', 'power');
    expect(d.allowed).toBe(true); // the post-transition evidence still stands on its own
  });

  it('SINGLE-FLIGHTS the recheck — two concurrent operations share one Azure call', async () => {
    // Not just an efficiency point: two responses observed microseconds apart could otherwise write contradictory
    // writeCheckAt/writeCheckDenied markers.
    const h = harness(granted());
    // The deferred is built UP FRONT: `run` is only reached after the account read awaits, so resolving a handle
    // captured inside the executor would fire before the executor had run at all (that version simply hung).
    let resolveRun!: (o: RecheckOutcome) => void;
    const gateOpen = new Promise<RecheckOutcome>((res) => { resolveRun = res; });
    h.run.mockImplementation(() => gateOpen);

    const both = Promise.all([h.svc.decide(CTX, 'acct-1', 'power'), h.svc.decide(CTX, 'acct-1', 'power')]);
    await Promise.resolve(); // let both calls reach the recheck
    await Promise.resolve();
    resolveRun('allowed');
    await both;
    expect(h.run).toHaveBeenCalledTimes(1);
  });

  describe('the one-shot retry token', () => {
    const denied = granted({ deniedAt: { power: fresh }, retryGrant: { power: { nonce: 'n1', at: fresh } } });

    it('is CONSUMED atomically, fenced on generation and scope, when the gate rode it', async () => {
      const h = harness(denied);
      const d = await h.svc.decide(CTX, 'acct-1', 'power');
      expect(d.allowed).toBe(true);
      expect(h.consumeRetryGrant).toHaveBeenCalledWith(CTX, 'acct-1', 'power', 'n1', { generation: 2, scopeRg: 'spot-rg' });
    });

    it('REFUSES when the consumption loses its race — someone else spent it, or the credential rotated', async () => {
      // Proceeding here would mutate on authority we never actually held.
      const h = harness(denied);
      h.consumeRetryGrant.mockResolvedValueOnce(false);
      expect(await h.svc.decide(CTX, 'acct-1', 'power')).toEqual({ allowed: false, cause: 'denied' });
    });

    it('is NOT consumed on an ordinary granted path — the owner’s escape is not spent when it was not needed', async () => {
      const h = harness(granted());
      await h.svc.decide(CTX, 'acct-1', 'power');
      expect(h.consumeRetryGrant).not.toHaveBeenCalled();
    });

    it('is NOT consumed when the recheck denies — the token buys a retry of the OPERATION, and none was attempted', async () => {
      const h = harness(denied, 'not-allowed');
      expect(await h.svc.decide(CTX, 'acct-1', 'power')).toEqual({ allowed: false, cause: 'denied' });
      expect(h.consumeRetryGrant).not.toHaveBeenCalled();
    });
  });
});
