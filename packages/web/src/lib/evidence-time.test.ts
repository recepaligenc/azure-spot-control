import { describe, expect, it } from 'vitest';
import { evidenceTime } from './evidence-time';

// Day-honest evidence marks: a previous-day probe time must carry its day, never render as today's HH:MM.
describe('evidenceTime', () => {
  const now = new Date('2026-07-04T18:00:00');

  it('same-day evidence keeps the compact HH:MM', () => {
    expect(evidenceTime('2026-07-04T16:18:00', now)).toMatch(/16:18|4:18/); // locale 24h/12h tolerant
    expect(evidenceTime('2026-07-04T16:18:00', now)).not.toMatch(/Jul|Tem/);
  });

  it('a PREVIOUS-day mark carries its calendar day (the honesty fix)', () => {
    const out = evidenceTime('2026-07-03T16:18:00', now);
    expect(out).toMatch(/3/); // the day is visible
    expect(out).toMatch(/16:18|4:18/);
  });

  it('a previous-YEAR mark carries the year too', () => {
    expect(evidenceTime('2025-12-31T09:00:00', now)).toMatch(/2025/);
  });

  it('midnight boundary: 23:59 yesterday is NOT today even 1 minute later', () => {
    const justPastMidnight = new Date('2026-07-04T00:00:30');
    expect(evidenceTime('2026-07-03T23:59:00', justPastMidnight)).toMatch(/3/);
  });

  it('garbage input degrades to an honest em-dash, never NaN text', () => {
    expect(evidenceTime('not-a-date', now)).toBe('—');
  });
});
