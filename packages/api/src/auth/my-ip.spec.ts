import { isPrivateIp, normalizeEgressIp } from './auth.controller';

/** The create-box "SSH allowed from" autofill source (§4.8 assist): the server names the caller's egress IP. */
describe('normalizeEgressIp', () => {
  it('unwraps the IPv6-mapped IPv4 the dual-stack socket reports', () => {
    expect(normalizeEgressIp('::ffff:203.0.113.7')).toBe('203.0.113.7');
  });
  it('passes a plain IPv4 and a real IPv6 through unchanged (the client decides autofill-ability)', () => {
    expect(normalizeEgressIp('203.0.113.7')).toBe('203.0.113.7');
    expect(normalizeEgressIp('2001:db8::1')).toBe('2001:db8::1');
  });
  it('null/undefined → null (never a fabricated address)', () => {
    expect(normalizeEgressIp(undefined)).toBeNull();
    expect(normalizeEgressIp('')).toBeNull();
  });
});

describe('isPrivateIp — a LAN/bridge address must never autofill an Azure NSG source (owner bug 2026-07-05)', () => {
  it('flags RFC1918 / loopback / link-local / CGNAT as private', () => {
    for (const ip of ['10.1.2.3', '172.22.0.1', '192.168.1.5', '127.0.0.1', '169.254.9.9', '100.64.0.1', '::1', 'fd00::1', 'fe80::2']) {
      expect(isPrivateIp(ip)).toBe(true);
    }
  });
  it('leaves real public addresses unflagged', () => {
    for (const ip of ['203.0.113.7', '172.15.0.1', '172.32.0.1', '100.63.0.1', '8.8.8.8', '2001:db8::1']) {
      expect(isPrivateIp(ip)).toBe(false);
    }
  });
});
