import { stripeCurrencyInfo } from '@idlezero/contracts';

/** Parse an operator's decimal currency amount exactly, without floating point multiplication.
 * Empty/invalid input returns null; the form decides whether empty means an omitted attestation.
 * No locale guessing, grouping separators, signs, exponents or rounding. ISK/UGX retain Stripe's
 * two-decimal wire encoding but do not accept fractional currency units:
 * https://docs.stripe.com/currencies#special-cases
 */
export function parseStripeMoneyInput(value: string, currency: unknown): number | null {
  const info = stripeCurrencyInfo(currency);
  if (!info || value.length === 0 || value.length > 64 || !/^\d+(?:\.\d+)?$/.test(value)) return null;
  const [whole, fraction = ''] = value.split('.');
  if (fraction.length > info.digits) return null;
  if ((info.code === 'ISK' || info.code === 'UGX') && /[1-9]/.test(fraction)) return null;
  const amount = BigInt(whole) * (10n ** BigInt(info.digits)) + BigInt(fraction.padEnd(info.digits, '0') || '0');
  return amount <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(amount) : null;
}
