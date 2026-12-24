/** Stripe charge/invoice/refund encodings; not payout eligibility or formatting. */
const ZERO_DECIMAL = new Set('BIF CLP DJF GNF JPY KMF KRW MGA PYG RWF VND VUV XAF XOF XPF'.split(' '));
// Presentment currencies from the source above; retain historical BGN invoice rendering.
const KNOWN_CURRENCIES = new Set((
  'USD AED AFN ALL AMD ANG AOA ARS AUD AWG AZN BAM BBD BDT BGN BIF BMD BND BOB BRL BSD BWP BYN BZD ' +
  'CAD CDF CHF CLP CNY COP CRC CVE CZK DJF DKK DOP DZD EGP ETB EUR FJD FKP GBP GEL GIP GMD GNF GTQ GYD ' +
  'HKD HNL HTG HUF IDR ILS INR ISK JMD JPY KES KGS KHR KMF KRW KYD KZT LAK LBP LKR LRD LSL MAD MDL MGA ' +
  'MKD MMK MNT MOP MUR MVR MWK MXN MYR MZN NAD NGN NIO NOK NPR NZD PAB PEN PGK PHP PKR PLN PYG QAR RON ' +
  'RSD RUB RWF SAR SBD SCR SEK SGD SHP SLE SOS SRD STD SZL THB TJS TOP TRY TTD TWD TZS UAH UGX UYU UZS ' +
  'VND VUV WST XAF XCD XCG XOF XPF YER ZAR ZMW'
).split(' '));

export function stripeCurrencyInfo(currency: unknown): { code: string; digits: number } | null {
  if (typeof currency !== 'string' || !/^[a-z]{3}$/i.test(currency)) return null;
  const code = currency.toUpperCase();
  if (!KNOWN_CURRENCIES.has(code)) return null;
  return { code, digits: ZERO_DECIMAL.has(code) ? 0 : 2 };
}

