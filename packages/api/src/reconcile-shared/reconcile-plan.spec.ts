import { explainPlan, type PlanInput } from './reconcile-plan';

const NOW = new Date('2026-06-24T12:00:00Z');
const base: PlanInput = {
  desiredState: 'running',
  powerState: 'deallocated',
  manualOverride: 'none',
  scheduleEnabled: true,
  capacityBlocked: false,
  quotaBlocked: false,
  spotStartFailures: 0,
  lastStartError: null,
  lastAction: null,
  lastActionAt: null,
  evictedAt: null,
  lastSeenAt: new Date('2026-06-24T11:59:30Z'),
  powerGate: 'on',
};
const plan = (p: Partial<PlanInput>) => explainPlan({ ...base, ...p }, NOW);

describe('explainPlan (reconcile dry-run) — faithful to the worker order', () => {
  it('will START a deallocated VM that should run (names the cause + discloses asOf)', () => {
    const p = plan({ manualOverride: 'run' });
    expect(p).toMatchObject({ action: 'start', willAct: true, reason: expect.stringMatching(/will START.*manual override: run/) });
    expect(p.asOf).toBe('2026-06-24T11:59:30.000Z'); // mirror freshness disclosed
  });

  // OVERRIDE=NONE (2026-10-27): a bounded override that has passed no longer governs — the worker follows the schedule,
  // so the dry-run must say "schedule", never "manual override: run".
  it('labels a bounded override by what governs NOW: in force => manual override, expired => schedule', () => {
    const inForce = plan({ manualOverride: 'run', manualOverrideUntil: '2026-06-24T18:00:00Z' });
    expect(inForce.reason).toMatch(/will START.*manual override: run/);
    const expired = plan({ manualOverride: 'run', manualOverrideUntil: '2026-06-24T11:00:00Z', scheduleEnabled: true });
    expect(expired).toMatchObject({ action: 'start', willAct: true });
    expect(expired.reason).toMatch(/schedule/);
    expect(expired.reason).not.toMatch(/manual override/);
    const expiredNoSchedule = plan({ manualOverride: 'run', manualOverrideUntil: '2026-06-24T11:00:00Z', scheduleEnabled: false });
    expect(expiredNoSchedule.reason).toMatch(/scale-to-zero default/);
    expect(expiredNoSchedule.reason).not.toMatch(/manual override/);
    // sticky '' stays a manual override
    expect(plan({ manualOverride: 'run', manualOverrideUntil: '' }).reason).toMatch(/manual override: run/);
  });

  it('will STOP a running VM whose desired is stopped', () => {
    expect(plan({ desiredState: 'stopped', powerState: 'running', manualOverride: 'stop' })).toMatchObject({ action: 'stop', willAct: true });
  });

  it('steady (none) when desired already matches actual; none while transitioning', () => {
    expect(plan({ powerState: 'running' })).toMatchObject({ action: 'none', willAct: false, reason: /steady/ });
    expect(plan({ powerState: 'starting' }).action).toBe('none');
  });

  it('COOLDOWN suppresses a re-issue within ~3min of the same action (matches the worker)', () => {
    // a recent STOP is settling → the worker (and the plan) skip re-issuing
    const p = plan({ desiredState: 'stopped', powerState: 'running', lastAction: 'deallocate', lastActionAt: new Date(NOW.getTime() - 60_000) });
    expect(p).toMatchObject({ action: 'stop', willAct: false, reason: expect.stringMatching(/cooldown/) });
  });

  it('BACKOFF (not the blocked flag) is what suppresses a start — inside the window → willAct false', () => {
    const p = plan({ capacityBlocked: true, spotStartFailures: 3, lastStartError: 'capacity', lastActionAt: new Date(NOW.getTime() - 30_000) }); // 30s < 4m
    // The capacity sentence is the CANONICAL one (azure-error `startBlockReason`), not a second wording written here.
    expect(p).toMatchObject({ action: 'start', willAct: false, reason: expect.stringMatching(/backing off after 3 failed.*could not allocate spot capacity/) });
  });

  it('an ACCEPTED start (startAcceptedAt) is not reported as backing off — the worker counts it as failed instead', () => {
    const min = (n: number) => new Date(NOW.getTime() - n * 60_000);
    // the shape from the review: failures 3, capacity, start 1 min ago (inside the cooldown, so this is the cooldown verdict)
    const inCooldown = plan({ capacityBlocked: true, spotStartFailures: 3, lastStartError: 'capacity', lastAction: 'start', lastActionAt: min(1), startAcceptedAt: min(1) });
    expect(inCooldown.reason).not.toMatch(/backing off/);
    // outside the cooldown the old backoff window (5 failures = 16 min) would still have suppressed it
    const afterCooldown = plan({ capacityBlocked: true, spotStartFailures: 5, lastStartError: 'capacity', lastAction: 'start', lastActionAt: min(4), startAcceptedAt: min(4) });
    expect(afterCooldown).toMatchObject({ action: 'start', willAct: true, reason: expect.stringMatching(/never brought the box up.*failed start/) });
    expect(afterCooldown.reason).not.toMatch(/backing off/);
    // the same row WITHOUT the marker is still inside the backoff window (the marker is what changes the verdict)
    expect(plan({ capacityBlocked: true, spotStartFailures: 5, lastStartError: 'capacity', lastAction: null, lastActionAt: min(4) }).reason).toMatch(/backing off after 5/);
  });

  it('CRITICAL FIX: a capacity/quota-blocked VM PAST its backoff window → the worker RETRIES (willAct true)', () => {
    // codex blocker: blocked flags are failure OUTCOMES, not pre-gates — past backoff the worker re-issues
    const pastBackoff = new Date(NOW.getTime() - 60 * 60_000); // 1h ago > any cap
    expect(plan({ capacityBlocked: true, spotStartFailures: 3, lastStartError: 'capacity', lastActionAt: pastBackoff }))
      .toMatchObject({ action: 'start', willAct: true, reason: expect.stringMatching(/will START.*retrying a capacity-blocked start/) });
    expect(plan({ quotaBlocked: true, spotStartFailures: 0, lastStartError: 'quota', lastActionAt: pastBackoff }))
      .toMatchObject({ action: 'start', willAct: true, reason: expect.stringMatching(/retrying a quota-blocked start/) });
  });

  it('quota backoff shows the quota class (raise the limit) while inside the 30m poll', () => {
    expect(plan({ quotaBlocked: true, lastStartError: 'quota', lastActionAt: new Date(NOW.getTime() - 5 * 60_000) }).reason)
      .toMatch(/backing off.*quota exceeded — raise the vCPU\/cores quota/);
  });

  /**
   * DOMAIN §4: the spot failure modes are DISTINCT and must never be collapsed, because the operator's next step
   * differs in each — raise a bid, raise a quota, pick another size, or simply wait.
   *
   * Until 2026-09-19 this line read `quotaBlocked ? 'quota — raise the limit' : 'no spot capacity'`, so a box
   * blocked on PRICE or on an unavailable SKU was told to wait for capacity: the one action that cannot help it.
   * Nothing had ever rendered this string, which is why a defect this plain survived — the box screen now does.
   */
  it('names the REAL block class, so a price or SKU block is never reported as missing capacity', () => {
    /**
     * ONE MINUTE ago, not five — and the difference is the rule, not a detail. Capacity backoff is EXPONENTIAL
     * (1m, 2m, 4m, 8m…), so three failures put it 4 minutes out and a five-minute-old attempt is already past the
     * window: the plan correctly says "will START" and the class never appears. The operator-action classes
     * (quota, price, SKU) poll on a flat 30m, so they stay inside either way. This fixture was wrong on the first
     * run and the test said so — which is the test doing its job on its author.
     */
    const inWindow = new Date(NOW.getTime() - 60_000);
    const price = plan({ spotStartFailures: 6, lastStartError: 'spot_price_too_low', lastActionAt: inWindow }).reason;
    expect(price).toMatch(/above your max-price bid — raise the max-price/);
    expect(price).not.toMatch(/capacity/); // the remedy it used to print, and the wrong one

    const sku = plan({ spotStartFailures: 2, lastStartError: 'sku_region_unavailable', lastActionAt: inWindow }).reason;
    expect(sku).toMatch(/not offered in the selected region\/zone — choose another size or region/);
    expect(sku).not.toMatch(/capacity/);

    // …and the two that genuinely ARE about capacity and quota still say so, each in its own words.
    expect(plan({ spotStartFailures: 3, lastStartError: 'capacity', lastActionAt: inWindow }).reason).toMatch(/could not allocate spot capacity/);
    expect(plan({ spotStartFailures: 1, lastStartError: 'quota', lastActionAt: inWindow }).reason).toMatch(/quota exceeded/);

    // Every one of the four is a DIFFERENT sentence — the property the collapse destroyed.
    const said = (['capacity', 'quota', 'spot_price_too_low', 'sku_region_unavailable'] as const)
      .map((c) => plan({ spotStartFailures: 3, lastStartError: c, lastActionAt: inWindow }).reason);
    expect(new Set(said).size).toBe(4);
  });

  /**
   * Same-model falsification T7 (2026-09-22): an on-demand box has no SPOT capacity to wait for, and no bid. EVERY
   * spelling the mirror uses (DA2): 'on-demand' at create, 'ondemand' after the worker's first pass, 'regular' from
   * the seam. The first version of this test tried only the first, so the fix held until the first reconcile.
   */
  it.each(['on-demand', 'ondemand', 'regular', 'OnDemand'])('an ON-DEMAND box (%s) is never told about spot capacity or a max-price bid', (priority) => {
    const inWindow = new Date(NOW.getTime() - 60_000);
    const cap = plan({ priority, spotStartFailures: 3, lastStartError: 'capacity', lastActionAt: inWindow }).reason;
    expect(cap).toMatch(/backing off/);
    expect(cap).not.toMatch(/spot/i);
    expect(cap).toMatch(/no capacity for this size/);
    const pastBackoff = plan({ priority, spotStartFailures: 1, lastStartError: 'spot_price_too_low', lastActionAt: new Date(NOW.getTime() - 86_400_000) }).reason;
    expect(pastBackoff).not.toMatch(/max-price/);
  });

  /** Domain pass DA4 (2026-09-22): the worker's OTHER gates, which this dry-run used to know nothing about. */
  it('a box of unreadable type is HELD — the worker mirrors it and never powers it', () => {
    const p = plan({ priority: 'mystery' });
    expect(p).toMatchObject({ action: 'start', willAct: false });
    expect(p.reason).toMatch(/type .* could not be read/);
  });
  it('power switched off for the account → HELD, never "will START"', () => {
    const p = plan({ powerGate: 'off' });
    expect(p).toMatchObject({ action: 'start', willAct: false });
    expect(p.reason).toMatch(/power control is off/);
  });
  it('an account that could not be read → UNKNOWN, not a promise either way', () => {
    const p = plan({ powerGate: 'unknown' });
    expect(p.willAct).toBe(false);
    expect(p.reason).toMatch(/^unknown — /);
  });
  it('a box whose account is gone is HELD — the worker reaches boxes through accounts and never visits it', () => {
    const p = plan({ powerGate: 'no-account' });
    expect(p.willAct).toBe(false);
    expect(p.reason).toMatch(/no longer in this organization/);
  });
  /** Falsification F3/F4: boxes the worker never visits, and an account it is likely to skip. */
  it('a box still being created is not promised a stop (it used to say "will STOP" while Azure was creating it)', () => {
    const p = plan({ powerGate: 'creating', powerState: 'creating', desiredState: 'stopped' });
    expect(p).toMatchObject({ action: 'none', willAct: false });
    expect(p.reason).toMatch(/^being created/);
  });
  it('a quarantined box is neither steady nor acted on — it is not managed', () => {
    for (const powerState of ['running', 'deallocated']) {
      const p = plan({ powerGate: 'quarantined', powerState });
      expect(p).toMatchObject({ action: 'none', willAct: false });
      expect(p.reason).toMatch(/^not managed/);
    }
  });
  it('an account whose last sign-in or permission check failed → UNKNOWN, not "will START"', () => {
    const p = plan({ powerGate: 'failing' });
    expect(p.willAct).toBe(false);
    expect(p.reason).toMatch(/failed its last sign-in or permission check/);
  });

  it('a steady box stays steady whatever the gates say — there is nothing to hold', () => {
    expect(plan({ powerState: 'running', powerGate: 'off' }).reason).toMatch(/^steady/);
  });
  it('a price-blocked retry does not claim the price can never come down', () => {
    const r = plan({ spotStartFailures: 1, lastStartError: 'spot_price_too_low', lastActionAt: new Date(NOW.getTime() - 86_400_000) }).reason;
    expect(r).toMatch(/while the spot price stays above the bid/);
    expect(r).not.toMatch(/until the bid is raised/);
  });

  /** T8: past backoff, the retry names WHICH of the four blocks it is — never "no context", never a stale eviction. */
  it('past backoff, a price- or size-blocked retry says so — distinct from quota and capacity, never blamed on an eviction', () => {
    const past = new Date(NOW.getTime() - 86_400_000);
    const price = plan({ spotStartFailures: 1, lastStartError: 'spot_price_too_low', lastActionAt: past }).reason;
    const sku = plan({ spotStartFailures: 1, lastStartError: 'sku_region_unavailable', lastActionAt: past, evictedAt: new Date(NOW.getTime() - 5 * 86_400_000) }).reason;
    expect(price).toMatch(/max-price bid/);
    expect(sku).toMatch(/size is not offered/);
    expect(sku).not.toMatch(/eviction/);
    const said = (['capacity', 'quota', 'spot_price_too_low', 'sku_region_unavailable'] as const)
      .map((c) => plan({ spotStartFailures: 1, lastStartError: c, lastActionAt: past }).reason);
    expect(new Set(said).size).toBe(4);
  });
});
