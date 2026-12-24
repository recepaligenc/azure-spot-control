import { describe, expect, it } from 'vitest';
import { ago } from './time';

describe('ago', () => {
  it('formats backward relative time; "never" for no value; an unparseable value comes back as it was', () => {
    expect(ago(new Date(Date.now() - 4 * 60_000).toISOString())).toBe('4m ago');
    expect(ago(new Date(Date.now() - 3 * 86_400_000).toISOString())).toBe('3d ago');
    expect(ago(null)).toBe('never');
    expect(ago('not a time')).toBe('not a time'); // never "NaNd ago"
  });
});
