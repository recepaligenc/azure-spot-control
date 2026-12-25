/** Stripe charge/invoice/refund amounts are integer API minor units, not cloud-cost major units.
 * https://docs.stripe.com/currencies (verified 2026-09-26): use Stripe's zero-decimal list,
 * default two decimals, and retain the ISK/UGX compatibility scale. HUF/TWD payout rules
 * are not charge rules. CLDR display defaults (e.g. HUF=0) must not pick the API scale.
 * A known encoding is not account/country/payment-method eligibility. Stripe still validates
 * configured prices. Unknown encodings (including three-decimal Global Payouts currencies)
 * must not silently inherit a charge scale or enable amount-based consent.
 */
import { stripeCurrencyInfo as currencyInfo } from '@idlezero/contracts';

export function hasKnownStripeAmount(amount: unknown, currency: unknown): boolean {
  return typeof amount === 'number' && Number.isSafeInteger(amount) && currencyInfo(currency) !== null;
}

/** Exact integer/fraction split prevents rounding away cents near Number.MAX_SAFE_INTEGER. */
export function formatStripeMinor(amount: number | null | undefined, currency: string | null | undefined): string {
  const info = currencyInfo(currency);
  if (!info) return 'Currency unavailable';
  if (typeof amount !== 'number' || !Number.isSafeInteger(amount)) return 'Amount unavailable';
  const minor = BigInt(amount), magnitude = minor < 0n ? -minor : minor, scale = 10n ** BigInt(info.digits);
  const whole = magnitude / scale;
  const signedWhole = minor < 0n ? whole === 0n ? -0 : -whole : whole;
  const fraction = (magnitude % scale).toString().padStart(info.digits, '0');
  const formatter = new Intl.NumberFormat('en-US', {
    style: 'currency', currency: info.code, currencyDisplay: info.code === 'USD' ? 'symbol' : 'code',
    minimumFractionDigits: info.digits, maximumFractionDigits: info.digits,
  });
  return formatter.formatToParts(signedWhole).map(part => part.type === 'fraction' ? fraction : part.value).join('').replaceAll('\u00a0', ' ');
}
