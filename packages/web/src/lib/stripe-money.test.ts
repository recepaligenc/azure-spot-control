import { describe, expect, it } from 'vitest';
import { formatStripeMinor, hasKnownStripeAmount } from './stripe-money';

describe('Stripe charge/invoice/refund minor amounts', () => {
  it.each([
    [4900, 'usd', '$49.00'], [0, 'USD', '$0.00'], [-1, 'usd', '-$0.01'],
    [-12345, 'usd', '-$123.45'], [4900, 'jpy', 'JPY 4,900'], [-1, 'JPY', '-JPY 1'],
    [500, 'isk', 'ISK 5.00'], [500, 'ugx', 'UGX 5.00'],
    [1045, 'huf', 'HUF 10.45'], [80045, 'twd', 'TWD 800.45'],
    [1234, 'mga', 'MGA 1,234'], [1234, 'eur', 'EUR 12.34'],
    [Number.MAX_SAFE_INTEGER, 'usd', '$90,071,992,547,409.91'],
    [-Number.MAX_SAFE_INTEGER, 'usd', '-$90,071,992,547,409.91'],
  ])('renders %s %s exactly as %s', (amount, currency, expected) => {
    expect(formatStripeMinor(amount, currency)).toBe(expected);
    expect(hasKnownStripeAmount(amount, currency)).toBe(true);
  });

  it.each([null, undefined, '', 'ZZZ', 'US', 'USDD', ' usd ', 'KWD', 'BHD', 'TND'])('does not guess an encoding for %s', currency => {
    expect(formatStripeMinor(4900, currency)).toBe('Currency unavailable');
    expect(hasKnownStripeAmount(4900, currency)).toBe(false);
  });

  it.each([null, undefined, NaN, Infinity, -Infinity, 12.5, Number.MAX_SAFE_INTEGER + 1])('does not round or coerce invalid amount %s', amount => {
    expect(formatStripeMinor(amount, 'usd')).toBe('Amount unavailable');
    expect(hasKnownStripeAmount(amount, 'usd')).toBe(false);
  });
});
