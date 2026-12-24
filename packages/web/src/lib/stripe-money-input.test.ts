import { describe, expect, it } from 'vitest';
import { parseStripeMoneyInput } from './stripe-money-input';

describe('exact outside-refund amount input', () => {
  it.each([
    ['12.34', 'usd', 1234], ['0.29', 'USD', 29], ['12.3', 'eur', 1230],
    ['0', 'usd', 0], ['0.00', 'usd', 0], ['00012.34', 'gbp', 1234],
    ['4900', 'jpy', 4900], ['0', 'JPY', 0], ['5', 'isk', 500], ['5.00', 'ugx', 500],
    ['10.45', 'huf', 1045], ['800.45', 'twd', 80045],
    ['90071992547409.91', 'usd', Number.MAX_SAFE_INTEGER],
    ['9007199254740991', 'jpy', Number.MAX_SAFE_INTEGER],
  ])('%s %s is stored as exactly %s API units', (input, currency, expected) => {
    expect(parseStripeMoneyInput(input, currency)).toBe(expected);
  });

  it.each([
    ['', 'usd'], [' ', 'usd'], [' 1', 'usd'], ['1 ', 'usd'], ['1,23', 'usd'],
    ['1,000.00', 'usd'], ['1e2', 'usd'], ['+1', 'usd'], ['-0', 'usd'], ['-1', 'usd'],
    ['.01', 'usd'], ['1.', 'usd'], ['1.001', 'usd'], ['1.230', 'usd'], ['1.1', 'jpy'],
    ['5.01', 'isk'], ['5.10', 'ugx'], ['NaN', 'usd'], ['Infinity', 'usd'],
    ['90071992547409.92', 'usd'], ['9007199254740992', 'jpy'], ['9'.repeat(65), 'usd'],
  ])('refuses ambiguous, fractional or unsafe input %s %s', (input, currency) => {
    expect(parseStripeMoneyInput(input, currency)).toBeNull();
  });

  it.each([null, undefined, '', 'XYZ', 'KWD', 'BHD', ' usd '])('refuses an unknown charge encoding %s', currency => {
    expect(parseStripeMoneyInput('12', currency)).toBeNull();
  });
});
