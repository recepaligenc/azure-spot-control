import { parseHolidays } from './now';

describe('parseHolidays', () => {
  it('parses a comma list of YYYY-MM-DD dates', () => {
    const h = parseHolidays('2026-12-25, 2027-01-01 ,2026-07-04');
    expect(h.has('2026-12-25')).toBe(true);
    expect(h.has('2027-01-01')).toBe(true);
    expect(h.size).toBe(3);
  });

  it('DROPS shape- AND semantically-invalid entries (a typo must not reach the config surface)', () => {
    const h = parseHolidays('2026-12-25, not-a-date, 12/25/2026, 2026-13-40, 2026-02-30');
    expect(h.has('2026-12-25')).toBe(true);
    expect(h.has('2026-13-40')).toBe(false); // matches the regex but is not a real date (month 13) — dropped (codex)
    expect(h.has('2026-02-30')).toBe(false); // Feb 30 → not real → dropped
    expect(h.size).toBe(1); // only the genuine date survives
  });

  it('empty string → empty set', () => {
    expect(parseHolidays('').size).toBe(0);
  });
});
