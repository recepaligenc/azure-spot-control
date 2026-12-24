import { isValidCidr, cidrContains, cidrsOverlap, prefixLength } from './cidr';

describe('cidr (pure IPv4)', () => {
  it('isValidCidr accepts well-formed, rejects junk and out-of-range octets/bits', () => {
    expect(isValidCidr('10.0.0.0/16')).toBe(true);
    expect(isValidCidr('10.0.255.0/26')).toBe(true);
    expect(isValidCidr('garbage')).toBe(false);
    expect(isValidCidr('10.0.0.0')).toBe(false); // no /bits
    expect(isValidCidr('256.0.0.0/8')).toBe(false); // octet > 255
    expect(isValidCidr('10.0.0.0/33')).toBe(false); // bits > 32
  });

  it('cidrContains: a /26 inside a /16 is contained; outside is not', () => {
    expect(cidrContains('10.0.0.0/16', '10.0.255.0/26')).toBe(true);
    expect(cidrContains('10.0.0.0/16', '10.1.0.0/26')).toBe(false);
    expect(cidrContains('10.0.0.0/16', '10.0.0.0/16')).toBe(true); // equal contains
    expect(cidrContains('10.0.255.0/26', '10.0.0.0/16')).toBe(false); // inner bigger than outer
  });

  it('cidrsOverlap: overlapping ranges true, disjoint false, adjacent-but-disjoint false', () => {
    expect(cidrsOverlap('10.0.255.0/24', '10.0.255.0/26')).toBe(true); // /26 inside the /24
    expect(cidrsOverlap('10.0.0.0/24', '10.0.255.0/26')).toBe(false); // disjoint
    expect(cidrsOverlap('10.0.0.0/25', '10.0.0.128/25')).toBe(false); // adjacent halves, no overlap
    expect(cidrsOverlap('10.0.0.0/25', '10.0.0.64/26')).toBe(true); // second is inside the first half
  });

  it('malformed inputs are treated as non-containing / non-overlapping (never throw)', () => {
    expect(cidrContains('bad', '10.0.0.0/26')).toBe(false);
    expect(cidrsOverlap('10.0.0.0/26', 'bad')).toBe(false);
  });

  it('prefixLength extracts the bits, null on junk', () => {
    expect(prefixLength('10.0.255.0/26')).toBe(26);
    expect(prefixLength('nope')).toBeNull();
  });
});
