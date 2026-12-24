import { classifyProviderError } from './provider-error';
import { AzurePowerError } from './azure/azure-power-control';

/**
 * `classifyProviderError` (seam-rewire-DESIGN §3) — reads the typed `category` from a seam error (the adapter's
 * authoritative classification, made on the RAW SDK error at the boundary, never the sanitized message), and falls
 * back to text-parsing ONLY for an untyped/raw error (preserving the direct, not-yet-rewired path).
 */
describe('classifyProviderError', () => {
  describe('typed provider seam error → reads the authoritative err.category (NOT the sanitized message)', () => {
    // The key behavior the §3 BLOCKER is about: a typed error whose MESSAGE would text-parse to `unknown` must still
    // return its real `category`, because the adapter already classified the raw error before sanitizing the message.
    it.each([
      ['capacity'],
      ['quota'],
      ['spot_price_too_low'],
      ['sku_region_unavailable'],
      ['auth_failed'],
      ['forbidden'],
      ['not_found'],
      ['network'],
    ])('an AzurePowerError(category=%s) with a sanitized message → returns %s', (category) => {
      // a message that, if re-parsed, would fall through to `unknown` — proving we DON'T re-parse it.
      const err = new AzurePowerError(category, 'start', 'Azure operation failed');
      expect(classifyProviderError(err)).toBe(category);
    });

    it('matches STRUCTURALLY any Error subclass carrying a category (cloud-agnostic — not a single concrete class)', () => {
      const awsLikeError = Object.assign(new Error('sanitized'), { category: 'capacity', name: 'AwsPowerError' });
      expect(classifyProviderError(awsLikeError)).toBe('capacity');
    });
  });

  describe('a plain POJO carrying a category is NOT trusted (must be an Error instance — codex review)', () => {
    // A raw SDK error classifies via code/statusCode/name, never a `category` field; a stray plain object that
    // happens to carry `category` must NOT short-circuit the typed branch — it falls back to text-parsing so the
    // direct (not-yet-rewired) path keeps its exact behavior.
    it('a non-Error object with a category + a capacity-shaped message → text-parsed to capacity, NOT the POJO category', () => {
      const pojo = { category: 'forbidden', message: 'Allocation failed: no capacity' };
      expect(classifyProviderError(pojo)).toBe('capacity'); // text-parse wins; the untrusted POJO category is ignored
    });

    it('a non-Error object with a category but no classifiable message → unknown (still not the POJO category)', () => {
      expect(classifyProviderError({ category: 'capacity', message: 'whatever' })).toBe('unknown');
    });
  });

  describe('untyped / raw error → falls back to text-parsing (the direct path is unchanged)', () => {
    it('a raw capacity SDK error (no category field) → text-parsed to capacity', () => {
      expect(classifyProviderError(new Error('Allocation failed: no capacity'))).toBe('capacity');
    });

    it('a raw 403 SDK error → text-parsed to forbidden', () => {
      expect(classifyProviderError(Object.assign(new Error('forbidden'), { statusCode: 403 }))).toBe('forbidden');
    });

    it('a raw QuotaExceeded SDK error → text-parsed to quota', () => {
      expect(classifyProviderError(Object.assign(new Error('QuotaExceeded'), { code: 'QuotaExceeded' }))).toBe('quota');
    });

    it('a genuinely unclassifiable raw error → unknown', () => {
      expect(classifyProviderError(new Error('something weird happened'))).toBe('unknown');
    });

    it('a non-Error value (null / string / number) → unknown (never throws)', () => {
      expect(classifyProviderError(null)).toBe('unknown');
      expect(classifyProviderError('boom')).toBe('unknown');
      expect(classifyProviderError(42)).toBe('unknown');
    });
  });

  describe('boundary cases — an EMPTY or non-string `category` is NOT treated as a typed error', () => {
    it('a category of "" falls back to text-parsing (an empty category is not authoritative)', () => {
      const err = Object.assign(new Error('Allocation failed: no capacity'), { category: '' });
      expect(classifyProviderError(err)).toBe('capacity'); // text-parsed, not the empty category
    });

    it('a non-string category falls back to text-parsing', () => {
      const err = Object.assign(new Error('forbidden'), { statusCode: 403, category: 123 });
      expect(classifyProviderError(err)).toBe('forbidden');
    });
  });
});
