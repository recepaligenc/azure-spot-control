import { describe, expect, it } from 'vitest';
import { formatMoney } from './money';

describe('formatMoney', () => {
  it('formats USD with a dollar sign and 2 decimals', () => {
    expect(formatMoney(63.85)).toBe('$63.85');
    expect(formatMoney(0)).toBe('$0.00');
  });
  it('formats other currencies with a code suffix', () => {
    expect(formatMoney(10, 'EUR')).toBe('10.00 EUR');
  });
  it('returns an em-dash for null/undefined/NaN', () => {
    expect(formatMoney(null)).toBe('—');
    expect(formatMoney(undefined)).toBe('—');
    expect(formatMoney(NaN)).toBe('—');
  });
});
