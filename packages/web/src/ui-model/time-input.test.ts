import { describe, expect, it } from 'vitest';
import { normalizeTimeInput, timeKeep } from './time-input';

// §4.8 for times: blur-normalization (a grouped mask would mangle "9:30" — see masked-input.ts note).
describe('normalizeTimeInput — canonicalize a typed 24h time to HH:MM', () => {
  it('accepts every natural typing shape', () => {
    expect(normalizeTimeInput('9:30')).toBe('09:30');
    expect(normalizeTimeInput('09:30')).toBe('09:30');
    expect(normalizeTimeInput('9.30')).toBe('09:30');
    expect(normalizeTimeInput('9,5')).toBe('09:05');
    expect(normalizeTimeInput('930')).toBe('09:30');
    expect(normalizeTimeInput('0930')).toBe('09:30');
    expect(normalizeTimeInput('9')).toBe('09:00');
    expect(normalizeTimeInput('23:59')).toBe('23:59');
    expect(normalizeTimeInput(' 8:05 ')).toBe('08:05');
  });

  it('returns null for impossible or unparseable times — normalization never invents a value', () => {
    expect(normalizeTimeInput('24:00')).toBeNull();
    expect(normalizeTimeInput('12:60')).toBeNull();
    expect(normalizeTimeInput('2460')).toBeNull();
    expect(normalizeTimeInput('')).toBeNull();
    expect(normalizeTimeInput('abc')).toBeNull();
    expect(normalizeTimeInput('12345')).toBeNull();
  });
});

describe('timeKeep — while-typing filter', () => {
  it('keeps digits and the understood separators — NO length cap (truncation would launder an invalid paste into a valid time)', () => {
    expect(timeKeep('9x:3z0')).toBe('9:30');
    expect(timeKeep('123456789')).toBe('123456789'); // stays visible → submit names it
    expect(timeKeep('12:345')).toBe('12:345'); // NOT silently 12:34
    expect(timeKeep('9.30')).toBe('9.30');
  });
});
