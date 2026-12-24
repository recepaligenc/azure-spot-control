import { rankPlacement, type PlacementRow } from './placement-rank';

const row = (region: string, level: PlacementRow['level'], extra: Partial<PlacementRow> = {}): PlacementRow =>
  ({ region, level, restricted: false, quotaAvailable: true, ...extra });

describe('rankPlacement — Azure\'s words, ranked; unknown is never low; restricted is its own state', () => {
  it('ranks High > Medium > Low > unknown > restricted, and the best is the first where capacity is likely', () => {
    const { scores, best } = rankPlacement([
      row('low', 'low'), row('none', null), row('restricted', 'high', { restricted: true }), row('med', 'medium'), row('high', 'high'),
    ]);
    expect(scores.map((s) => s.region)).toEqual(['high', 'med', 'low', 'none', 'restricted']);
    expect(best).toBe('high');
  });

  it('High and Medium are "likely"; Low, unknown and restricted are not', () => {
    const { scores } = rankPlacement([row('a', 'high'), row('b', 'medium'), row('c', 'low'), row('d', null), row('e', 'high', { restricted: true })]);
    expect(Object.fromEntries(scores.map((s) => [s.region, s.available]))).toEqual({ a: true, b: true, c: false, d: false, e: false });
  });

  it('no region where capacity is likely → best is null, never the least-bad one', () => {
    expect(rankPlacement([row('a', 'low'), row('b', null)]).best).toBeNull();
  });

  /**
   * Domain pass DA3 (2026-09-22) REVERSED what this test used to pin ("quota does not change the capacity rank"): a
   * region Azure says has NO spot quota was then recommended as "better odds", and the start failed on quota there.
   * Quota still travels as its own fact; it now also keeps a region from being recommended.
   */
  it('a region with NO quota is never recommended and sorts below every region that might work', () => {
    const { scores, best } = rankPlacement([row('a', 'high', { quotaAvailable: false }), row('b', 'medium'), row('c', null)]);
    expect(best).toBe('b');
    expect(scores.map((s) => s.region)).toEqual(['b', 'c', 'a']);
    expect(scores[2]).toMatchObject({ region: 'a', quotaAvailable: false, available: false, level: 'high' }); // its own facts kept
  });
  it('UNKNOWN quota is not a refusal — it does not demote', () => {
    expect(rankPlacement([row('a', 'high', { quotaAvailable: null }), row('b', 'medium')]).best).toBe('a');
  });
});
