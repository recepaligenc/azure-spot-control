import { ipAllowed, isValidCidr, validateAllowlistChange } from './ip-allowlist';

describe('auth/ip-allowlist (pure CIDR matching)', () => {
  it('an EMPTY allowlist is unrestricted (opt-in)', () => {
    expect(ipAllowed('203.0.113.5', [])).toBe(true);
  });

  it('matches IPv4 inside / outside a CIDR', () => {
    expect(ipAllowed('203.0.113.5', ['203.0.113.0/24'])).toBe(true);
    expect(ipAllowed('203.0.114.5', ['203.0.113.0/24'])).toBe(false);
    expect(ipAllowed('10.0.0.7', ['10.0.0.0/8', '192.168.0.0/16'])).toBe(true);
  });

  it('matches IPv6 + treats an IPv4-mapped IPv6 as IPv4', () => {
    expect(ipAllowed('2001:db8::1', ['2001:db8::/32'])).toBe(true);
    expect(ipAllowed('2001:dead::1', ['2001:db8::/32'])).toBe(false);
    expect(ipAllowed('::ffff:203.0.113.5', ['203.0.113.0/24'])).toBe(true); // mapped → v4 compare
  });

  it('FAILS CLOSED: a non-empty list denies an unparseable IP or a no-match, and an IPv4 client never matches a v6 range', () => {
    expect(ipAllowed('not-an-ip', ['203.0.113.0/24'])).toBe(false);
    expect(ipAllowed('203.0.113.5', ['2001:db8::/32'])).toBe(false); // kind mismatch → no match
    expect(ipAllowed('8.8.8.8', ['203.0.113.0/24'])).toBe(false);
  });

  it('ignores a malformed STORED cidr (never widens access)', () => {
    expect(ipAllowed('203.0.113.5', ['garbage', '203.0.113.0/24'])).toBe(true);
    expect(ipAllowed('8.8.8.8', ['garbage'])).toBe(false);
  });

  it('isValidCidr accepts v4/v6 CIDRs, rejects junk', () => {
    expect(isValidCidr('203.0.113.0/24')).toBe(true);
    expect(isValidCidr('2001:db8::/32')).toBe(true);
    expect(isValidCidr('203.0.113.5')).toBe(false); // bare IP, no prefix
    expect(isValidCidr('nope')).toBe(false);
  });

  describe('validateAllowlistChange — self-lockout pre-gate', () => {
    it('rejects a change that would lock the admin out (their IP not in the new set)', () => {
      expect(validateAllowlistChange(['10.0.0.0/8'], '203.0.113.5')).toEqual({ ok: false, error: 'self-lockout' });
    });
    it('allows a change that keeps the admin in', () => {
      expect(validateAllowlistChange(['203.0.113.0/24'], '203.0.113.5')).toEqual({ ok: true });
    });
    it('allows clearing the allowlist entirely (empty = unrestricted)', () => {
      expect(validateAllowlistChange([], '203.0.113.5')).toEqual({ ok: true });
    });
    it('rejects an invalid CIDR before checking lockout', () => {
      expect(validateAllowlistChange(['203.0.113.0/24', 'bad'], '203.0.113.5')).toEqual({ ok: false, error: 'invalid-cidr', invalid: 'bad' });
    });
  });
});
