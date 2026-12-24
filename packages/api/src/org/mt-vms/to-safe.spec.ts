import { toSafe } from './mt-vms.service';

const base = {
  _id: 'v1', azureId: '/sub/x/v1', accountId: 'acct-1', name: 'box', region: 'eastus', size: 'Standard_F8s_v2',
  priority: 'spot', powerState: 'deallocated', desiredState: 'running', project: null, maxPrice: 0.5,
} as never;

describe('toSafe — the SafeVm projection exposes per-VM SPOT HEALTH (operator observability, finding #4)', () => {
  it('maps the spot-health fields + derives the DISTINCT capacity/quota booleans + the operator action', () => {
    const s = toSafe({ ...(base as object), lastStartError: 'spot_price_too_low', spotStartFailures: 0, maxPrice: 0.05 } as never);
    expect(s.lastStartError).toBe('spot_price_too_low');
    expect(s.startBlockReason).toMatch(/raise the max-price/i); // the RIGHT action, not "wait for capacity"
    expect(s.capacityBlocked).toBe(false); // price-too-low is NOT capacity (distinct)
    expect(s.quotaBlocked).toBe(false);
    expect(s.maxPrice).toBe(0.05);
  });

  it('derives capacityBlocked / quotaBlocked from the live class (so the dashboard count resolves to WHICH box)', () => {
    expect(toSafe({ ...(base as object), lastStartError: 'capacity', spotStartFailures: 5 } as never).capacityBlocked).toBe(true);
    expect(toSafe({ ...(base as object), lastStartError: 'quota' } as never).quotaBlocked).toBe(true);
  });

  it('a healthy VM exposes null block fields (no false signal) + ISO eviction/quarantine timestamps when set', () => {
    const healthy = toSafe(base);
    expect(healthy.lastStartError).toBeNull();
    expect(healthy.startBlockReason).toBeNull();
    expect(healthy.capacityBlocked).toBe(false);
    expect(healthy.evictedAt).toBeNull();
    const evicted = toSafe({ ...(base as object), evictedAt: new Date('2026-06-01T00:00:00Z') } as never);
    expect(evicted.evictedAt).toBe('2026-06-01T00:00:00.000Z');
  });
});

describe('toSafe — Wave 1 display-only workload + $/hr projection (design Decision A, cost-honest)', () => {
  it('projects the mirrored workload + rates (the SaaS Boxes Type/$/hr columns) including the *MirroredAt ISO stamps', () => {
    const s = toSafe({
      ...(base as object),
      workload: 'interactive', computeRatePerHr: 0.42, idleRatePerHr: 0.025, rateCurrency: 'USD', rateStatus: 'ok',
      workloadMirroredAt: new Date('2026-06-30T10:00:00Z'), ratesMirroredAt: new Date('2026-06-30T10:00:01Z'),
    } as never);
    expect(s.workload).toBe('interactive');
    expect(s.computeRatePerHr).toBe(0.42);
    expect(s.idleRatePerHr).toBe(0.025);
    expect(s.rateCurrency).toBe('USD');
    expect(s.rateStatus).toBe('ok');
    expect(s.workloadMirroredAt).toBe('2026-06-30T10:00:00.000Z');
    expect(s.ratesMirroredAt).toBe('2026-06-30T10:00:01.000Z');
  });

  it('an UN-MIRRORED VM omits the projection fields entirely (the UI `—` degrade)', () => {
    const s = toSafe(base); // no workload/rate fields on the mirror row
    expect(s.workload).toBeUndefined();
    expect(s.computeRatePerHr).toBeUndefined();
    expect(s.idleRatePerHr).toBeUndefined();
    expect(s.rateCurrency).toBeUndefined();
    expect(s.rateStatus).toBeUndefined();
    expect(s.workloadMirroredAt).toBeUndefined();
    expect(s.ratesMirroredAt).toBeUndefined();
  });

  it('COST-HONESTY: a known-unknown compute rate is projected as null (never coerced to $0) + partial idle stays null', () => {
    const s = toSafe({
      ...(base as object),
      workload: 'serving', computeRatePerHr: null, idleRatePerHr: null, rateCurrency: 'USD', rateStatus: 'partial',
      ratesMirroredAt: new Date('2026-06-30T10:00:01Z'),
    } as never);
    expect(s.computeRatePerHr).toBeNull(); // null is DISTINCT from absent — a known-unknown, never $0
    expect(s.idleRatePerHr).toBeNull(); // partial → the idle figure is null, never a half-truth
    expect(s.rateStatus).toBe('partial');
    expect(s.ratesMirroredAt).toBe('2026-06-30T10:00:01.000Z'); // mirrored (we know it's unknown), not "never mirrored"
  });

  it('projects the account the box is reached through — so removing that account can say how many boxes it takes', () => {
    // The org's OWN account id, from its own row; the route that serves this is org-scoped (cross-org is a 404).
    expect(toSafe(base).accountId).toBe('acct-1');
  });

  it('an ON-DEMAND box shows its own start-block reason, never a spot one, and never the spot booleans (ISLET (c))', () => {
    const od = (lastStartError: string) => toSafe({ ...(base as object), priority: 'ondemand', lastStartError, spotStartFailures: 3 } as never);
    expect(od('quota').startBlockReason).toMatch(/raise the vCPU\/cores quota/);
    expect(od('capacity').startBlockReason).toMatch(/no capacity for this size/);
    expect(od('capacity').startBlockReason).not.toMatch(/spot/i);
    expect(od('capacity').capacityBlocked).toBe(false); // the spot counters stay spot-only
    expect(od('quota').quotaBlocked).toBe(false);
    // a spot class on an on-demand row is not its reason — shown as nothing rather than "raise the max-price"
    expect(od('spot_price_too_low')).toMatchObject({ lastStartError: null, startBlockReason: null });
  });
});

describe('toSafe — LIFE-1 W6: the delete fence and the box zones, never guessed', () => {
  it('a row carrying the delete fence says deleting; a row without one omits it', () => {
    expect(toSafe({ ...(base as object), deleting: 'op_1' } as never).deleting).toBe(true);
    expect('deleting' in toSafe(base)).toBe(false);
  });
  it('zones are projected as read ([] = regional); a row whose zones were never read omits them (never "regional")', () => {
    expect(toSafe({ ...(base as object), zones: ['2'] } as never).zones).toEqual(['2']);
    expect(toSafe({ ...(base as object), zones: [] } as never).zones).toEqual([]);
    expect('zones' in toSafe({ ...(base as object), zones: null } as never)).toBe(false);
    expect('zones' in toSafe(base)).toBe(false);
  });
});

describe('toSafe — the backoff countdown agrees with the worker\'s window (codex 2026-10-21 R5-1)', () => {
  const now = Date.parse('2026-10-21T12:00:00Z');
  const minuteAgo = new Date(now - 60_000);
  it.each(['quota', 'spot_price_too_low', 'sku_region_unavailable'])('a flagged %s block with a count of 0 is in its 30-minute window, deadline 29 min ahead', (cls) => {
    const s = toSafe({ ...(base as object), priority: 'spot', lastStartError: cls, spotStartFailures: 0, lastActionAt: minuteAgo } as never, now);
    expect(s.backoffActive).toBe(true);
    expect(Date.parse(s.nextRetryAt!) - now).toBe(29 * 60_000);
  });

  it('capacity: 3 failures → a 4-minute window from the last attempt', () => {
    const s = toSafe({ ...(base as object), priority: 'spot', lastStartError: 'capacity', spotStartFailures: 3, lastActionAt: minuteAgo } as never, now);
    expect(s.backoffActive).toBe(true);
    expect(Date.parse(s.nextRetryAt!) - now).toBe(3 * 60_000);
  });

  it('no deadline outside a window — an ordinary start (no failures) or an expired window reports null', () => {
    expect(toSafe({ ...(base as object), lastStartError: null, spotStartFailures: 0, lastActionAt: minuteAgo } as never, now)).toMatchObject({ backoffActive: false, nextRetryAt: null });
    expect(toSafe({ ...(base as object), priority: 'spot', lastStartError: 'capacity', spotStartFailures: 1, lastActionAt: new Date(now - 5 * 60_000) } as never, now)).toMatchObject({ backoffActive: false, nextRetryAt: null });
  });
});

describe('toSafe — an ACCEPTED start keeps the prior failure visible as "previous", not as a current block', () => {
  const now = Date.parse('2026-10-26T12:00:00Z');
  const accepted = new Date(now);
  const pendingRow = { ...(base as object), priority: 'spot', lastStartError: 'capacity', spotStartFailures: 2, lastActionAt: accepted, startAcceptedAt: accepted };

  it('a pending accepted start hides the block and reports startAcceptedAt + priorStartError', () => {
    const s = toSafe({ ...pendingRow, powerState: 'deallocated' } as never, now);
    expect(s.lastStartError).toBeNull();
    expect(s.startBlockReason).toBeNull();
    expect(s.capacityBlocked).toBe(false);
    expect(s.quotaBlocked).toBe(false);
    expect(s.backoffActive).toBe(false);
    expect(s.nextRetryAt).toBeNull();
    expect(s.startAcceptedAt).toBe('2026-10-26T12:00:00.000Z');
    expect(s.priorStartError).toBe('capacity');
    expect(s.spotStartFailures).toBe(2); // the stored count is still reported
    expect(s.retryCount).toBe(2);
  });

  it('a running box with startAcceptedAt reports no pending fields', () => {
    const s = toSafe({ ...pendingRow, powerState: 'running' } as never, now);
    expect(s.startAcceptedAt).toBeUndefined();
    expect(s.priorStartError).toBeUndefined();
  });

  it('an ON-DEMAND pending box keeps its on-demand class as priorStartError and shows no current block', () => {
    const s = toSafe({ ...pendingRow, priority: 'ondemand', lastStartError: 'quota', powerState: 'deallocated' } as never, now);
    expect(s.priorStartError).toBe('quota');
    expect(s.lastStartError).toBeNull();
    expect(s.startAcceptedAt).toBe('2026-10-26T12:00:00.000Z');
  });

  it('a box that wants to be STOPPED is not pending: the fields are omitted and the recorded failure is shown as it is', () => {
    const s = toSafe({ ...pendingRow, powerState: 'deallocated', desiredState: 'stopped' } as never, now);
    expect(s.startAcceptedAt).toBeUndefined();
    expect(s.priorStartError).toBeUndefined();
    expect(s.lastStartError).toBe('capacity');
  });

  it.each([
    ['a string', '2026-10-26T12:00:00Z'],
    ['an invalid Date', new Date('x')],
    ['a number', now],
  ])('startAcceptedAt as %s is not pending and does not throw', (_label, bad) => {
    let s!: ReturnType<typeof toSafe>;
    expect(() => { s = toSafe({ ...pendingRow, startAcceptedAt: bad, powerState: 'deallocated' } as never, now); }).not.toThrow();
    expect(s.startAcceptedAt).toBeUndefined();
    expect(s.priorStartError).toBeUndefined();
    expect(s.lastStartError).toBe('capacity'); // treated as no accepted start: the recorded block still shows
  });
});
