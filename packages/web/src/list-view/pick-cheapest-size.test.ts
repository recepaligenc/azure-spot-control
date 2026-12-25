import { describe, expect, it } from 'vitest';
import type { LiveVmSizeV1 } from '@idlezero/contracts';
import { pickCheapestSpotSize, type SizeSpotPrice } from './pick-cheapest-size';

// Minimal LiveVmSizeV1 factory — only the fields the picker reads matter; the rest carry honest defaults.
const sz = (name: string, over: Partial<LiveVmSizeV1> = {}): LiveVmSizeV1 => ({
  name,
  category: 'general-purpose',
  vCpus: 2,
  ramGiB: 8,
  gpus: 0,
  maxDataDisks: 4,
  spotCapable: true,
  restricted: false,
  ...over,
});
const prices = (m: Record<string, number | null>): Map<string, SizeSpotPrice> =>
  new Map(Object.entries(m).map(([k, v]) => [k, { spotHourly: v }]));

describe('pickCheapestSpotSize', () => {
  it('returns the lowest spot $/hr among valid, priced sizes', () => {
    const sizes = [sz('a'), sz('b'), sz('c')];
    const pick = pickCheapestSpotSize(sizes, prices({ a: 0.05, b: 0.02, c: 0.09 }));
    expect(pick?.name).toBe('b');
  });

  it('EXCLUDES a restricted size even when it is the cheapest (the create-fails bug)', () => {
    const sizes = [sz('cheap-restricted', { restricted: true }), sz('ok')];
    const pick = pickCheapestSpotSize(sizes, prices({ 'cheap-restricted': 0.01, ok: 0.08 }));
    expect(pick?.name).toBe('ok'); // never defaults to a size Azure won't deploy here
  });

  it('EXCLUDES a non-spot-capable size even when it is the cheapest (spot-only product)', () => {
    const sizes = [sz('cheap-ondemand', { spotCapable: false }), sz('spot')];
    const pick = pickCheapestSpotSize(sizes, prices({ 'cheap-ondemand': 0.01, spot: 0.08 }));
    expect(pick?.name).toBe('spot');
  });

  it('a size with an UNKNOWN spot price (null) never wins the price contest', () => {
    const sizes = [sz('unpriced'), sz('priced')];
    const pick = pickCheapestSpotSize(sizes, prices({ unpriced: null, priced: 0.5 }));
    expect(pick?.name).toBe('priced');
  });

  it('breaks a price tie deterministically by vCPU asc then name asc', () => {
    const sizes = [sz('big', { vCpus: 8 }), sz('small-z', { vCpus: 2 }), sz('small-a', { vCpus: 2 })];
    const pick = pickCheapestSpotSize(sizes, prices({ big: 0.1, 'small-z': 0.1, 'small-a': 0.1 }));
    expect(pick?.name).toBe('small-a'); // same vCPU → name wins
  });

  it('when NO valid size is priced yet, returns the preferred size if it is valid here', () => {
    const sizes = [sz('Standard_D2as_v5'), sz('other', { vCpus: 4 })];
    const pick = pickCheapestSpotSize(sizes, prices({}), 'Standard_D2as_v5');
    expect(pick?.name).toBe('Standard_D2as_v5'); // creatable fallback before prices warm in
  });

  it('when the preferred size is RESTRICTED, falls back to the first valid size by spec order', () => {
    const sizes = [sz('pref', { restricted: true, vCpus: 2 }), sz('valid-big', { vCpus: 8 }), sz('valid-small', { vCpus: 2 })];
    const pick = pickCheapestSpotSize(sizes, prices({}), 'pref');
    expect(pick?.name).toBe('valid-small'); // preferred is not creatable → smallest valid instead
  });

  it('when no preferred is given and nothing is priced, returns the first valid by spec order', () => {
    const sizes = [sz('big', { vCpus: 8 }), sz('small', { vCpus: 2 })];
    const pick = pickCheapestSpotSize(sizes, prices({}));
    expect(pick?.name).toBe('small');
  });

  it('sorts an unknown (null) vCPU last in the fallback, never as if it were 0', () => {
    const sizes = [sz('unknown-vcpu', { vCpus: null }), sz('has-vcpu', { vCpus: 4 })];
    const pick = pickCheapestSpotSize(sizes, prices({}));
    expect(pick?.name).toBe('has-vcpu');
  });

  it('returns null when every size is restricted', () => {
    const sizes = [sz('a', { restricted: true }), sz('b', { restricted: true })];
    expect(pickCheapestSpotSize(sizes, prices({ a: 0.01, b: 0.02 }))).toBeNull();
  });

  it('returns null for an empty catalog', () => {
    expect(pickCheapestSpotSize([], prices({}))).toBeNull();
  });
});
