import {
  canonicalizeDomain,
  canonicalizeHost,
  detectApexKind,
  isCanonicalSub,
  CanonicalError,
} from './host-canonical';

// §5.1 Host/domain canonicalization — deterministic, BEFORE any registry write or lookup (same grammar M6 §5.1
// requires). The homograph/trailing-dot/IDNA/wildcard ambiguity class is closed HERE so a binding can never exist
// on an ambiguous host and M6's activator matches the exact same canonical host. Pure — no I/O.

describe('canonicalizeDomain — deterministic canonical form (design §5.1)', () => {
  it('lowercases and strips a trailing dot', () => {
    expect(canonicalizeDomain('ACME.Dev.')).toBe('acme.dev');
  });

  it('IDNA/punycode-normalizes a unicode label to its ASCII (xn--) form', () => {
    // bücher.example → xn--bcher-kva.example  (the canonical ASCII form is what is stored/compared)
    expect(canonicalizeDomain('bücher.example')).toBe('xn--bcher-kva.example');
  });

  it('treats two homograph spellings as the SAME canonical domain (no homograph split)', () => {
    expect(canonicalizeDomain('BÜCHER.example')).toBe(canonicalizeDomain('bücher.example.'));
  });

  it('rejects a wildcard/* in a registered domain (whitelist over blacklist)', () => {
    expect(() => canonicalizeDomain('*.acme.dev')).toThrow(CanonicalError);
  });

  it('rejects an oversized name (>253 bytes)', () => {
    const huge = Array.from({ length: 60 }, () => 'abcd').join('.') + '.dev';
    expect(() => canonicalizeDomain(huge)).toThrow(CanonicalError);
  });

  it('rejects a label >63 bytes', () => {
    expect(() => canonicalizeDomain('a'.repeat(64) + '.dev')).toThrow(CanonicalError);
  });

  it('rejects a non-LDH label (underscore / control char)', () => {
    expect(() => canonicalizeDomain('bad_label.dev')).toThrow(CanonicalError);
    expect(() => canonicalizeDomain('x\u0000y.dev')).toThrow(CanonicalError);
  });

  it('rejects a bare TLD / a public suffix itself as a registrable domain', () => {
    expect(() => canonicalizeDomain('dev')).toThrow(CanonicalError);
    expect(() => canonicalizeDomain('co.uk')).toThrow(CanonicalError); // public suffix — not a tenant-ownable apex
  });

  it('rejects empty / dangerous-key input (injection guard)', () => {
    expect(() => canonicalizeDomain('')).toThrow(CanonicalError);
    expect(() => canonicalizeDomain('__proto__.dev')).toThrow(CanonicalError);
  });
});

describe('detectApexKind — public-suffix-aware apex vs subdomain (design §5.1 / §6)', () => {
  it('classifies a registrable apex (acme.dev) as apex → ALIAS/A, never CNAME', () => {
    expect(detectApexKind('acme.dev')).toBe('apex');
  });

  it('classifies a label under the apex (box.acme.dev) as subdomain → CNAME', () => {
    expect(detectApexKind('box.acme.dev')).toBe('subdomain');
  });

  it('is public-suffix-aware: acme.co.uk is the apex (co.uk is the suffix, not the apex)', () => {
    expect(detectApexKind('acme.co.uk')).toBe('apex');
    expect(detectApexKind('box.acme.co.uk')).toBe('subdomain');
  });
});

describe('canonicalizeHost + isCanonicalSub — the box-mapping host grammar (design §5.1 / wildcard one-label rule)', () => {
  it('builds the canonical <sub>.<domain> host', () => {
    expect(canonicalizeHost('Box', 'ACME.dev')).toBe('box.acme.dev');
  });

  it('accepts a single-label sub (covered by *.<domain>)', () => {
    expect(isCanonicalSub('box')).toBe(true);
  });

  it('rejects a multi-label/deep sub (NOT covered by a single-label wildcard — §6 gotcha)', () => {
    // y.x under *.acme.dev is NOT covered → the deep sub is rejected as a single-label sub
    expect(isCanonicalSub('y.x')).toBe(false);
  });

  it('rejects a wildcard or empty sub', () => {
    expect(isCanonicalSub('*')).toBe(false);
    expect(isCanonicalSub('')).toBe(false);
    expect(() => canonicalizeHost('*', 'acme.dev')).toThrow(CanonicalError);
  });

  it('rejects an underscore/control-char sub (LDH-only)', () => {
    expect(isCanonicalSub('bad_sub')).toBe(false);
  });
});
