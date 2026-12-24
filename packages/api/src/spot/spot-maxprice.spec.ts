import { maxPriceError } from './spot-maxprice';

describe('maxPriceError — the spot max-price (bid ceiling) domain rule (shared single-tenant + MT)', () => {
  it('accepts -1 (up to on-demand) and realistic positive caps incl. FRACTIONAL $/hr', () => {
    expect(maxPriceError(-1)).toBeNull();
    expect(maxPriceError(0.5)).toBeNull(); // the @IsInt bug used to block this
    expect(maxPriceError(0.001)).toBeNull(); // the minimum sane cap
    expect(maxPriceError(1000)).toBeNull();
  });

  it('rejects 0 and a sub-$0.001 cap (guarantees immediate eviction — un-runnable)', () => {
    expect(maxPriceError(0)).toMatch(/immediate eviction/i);
    expect(maxPriceError(0.0005)).toMatch(/immediate eviction/i);
  });

  it('rejects out-of-range and non-finite bids', () => {
    expect(maxPriceError(-2)).toMatch(/-1.*on-demand|positive cap/i); // -1 is the only valid negative
    expect(maxPriceError(1001)).toMatch(/up to 1000/i);
    expect(maxPriceError(NaN)).toMatch(/required/i);
    expect(maxPriceError(Infinity)).toMatch(/required/i);
  });
});
