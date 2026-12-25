import { resolveBillingInterval } from '@idlezero/contracts';

/**
 * §2 core 2 (commercial integrity): the invariant test for the period rule the owner set on 2026-09-24 —
 * the billing period may lengthen, never shorten.
 *
 * The whole table is enumerated rather than the two happy rows, because the defect this closes was exactly an
 * unenumerated cell: nobody had said what "interval not specified" means for a customer already on a year.
 */
describe('resolveBillingInterval — the period lengthens or stays, never shortens', () => {
  const shortening: Array<[string, Parameters<typeof resolveBillingInterval>[0], Parameters<typeof resolveBillingInterval>[1]]> = [
    ['a yearly customer asking for monthly', 'year', 'month'],
    ['an unknown period asking for monthly', null, 'month'],
    ['an unknown period asking for nothing (the old code assumed monthly here)', null, undefined],
    ['an absent period asking for monthly', undefined, 'month'],
    ['an absent period asking for nothing', undefined, undefined],
  ];
  it.each(shortening)('REFUSES %s', (_name, current, requested) => {
    const d = resolveBillingInterval(current, requested);
    expect(d.ok).toBe(false);
    expect(d.ok === false && d.reason.length).toBeGreaterThan(20); // a refusal a customer can act on, not a code
  });

  const allowed: Array<[string, Parameters<typeof resolveBillingInterval>[0], Parameters<typeof resolveBillingInterval>[1], 'month' | 'year']> = [
    ['monthly stays monthly when nothing is asked', 'month', undefined, 'month'],
    ['monthly stays monthly when monthly is asked', 'month', 'month', 'month'],
    ['monthly LENGTHENS to yearly on request', 'month', 'year', 'year'],
    ['yearly stays yearly when nothing is asked', 'year', undefined, 'year'],
    ['yearly stays yearly when yearly is asked', 'year', 'year', 'year'],
    ['an unknown period may still be set to yearly — lengthening can shorten nothing', null, 'year', 'year'],
    ['an absent period may still be set to yearly', undefined, 'year', 'year'],
  ];
  it.each(allowed)('ALLOWS %s', (_name, current, requested, expected) => {
    expect(resolveBillingInterval(current, requested)).toEqual({ ok: true, interval: expected });
  });

  it('a stored value that is NEITHER month NOR year is refused, not treated as monthly', () => {
    // The type says it cannot happen; the value comes out of a database, which the type does not govern. The
    // fail-closed branch is what catches it, and this row is here so a future "tidy up the else" cannot remove it.
    for (const corrupt of ['weekly', '', 'YEAR', 0, false, {}] as unknown as Array<'month' | 'year'>) {
      expect(resolveBillingInterval(corrupt, undefined).ok).toBe(false);
      expect(resolveBillingInterval(corrupt, 'month').ok).toBe(false);
      expect(resolveBillingInterval(corrupt, 'year')).toEqual({ ok: true, interval: 'year' }); // still cannot shorten
    }
  });

  it('never returns a period that is shorter than the current one — the whole table, asserted as one invariant', () => {
    const rank = { month: 1, year: 2 } as const;
    for (const current of ['month', 'year', null, undefined] as const) {
      for (const requested of ['month', 'year', undefined] as const) {
        const d = resolveBillingInterval(current, requested);
        if (d.ok && current) expect(rank[d.interval]).toBeGreaterThanOrEqual(rank[current]);
      }
    }
  });
});
