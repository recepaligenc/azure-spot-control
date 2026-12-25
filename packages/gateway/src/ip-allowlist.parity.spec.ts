/**
 * GW-5 — the gateway's IP-allowlist check is a FAITHFUL COPY of the api's, and nothing kept the two in step.
 *
 * Same shape as GW-2 (one security rule, two implementations, no gate) — caught here BEFORE it drifted: the shared
 * part is byte-identical today. The GW-2 fix (lift into `@idlezero/contracts`, both derive) does NOT transfer, because
 * `contracts` has **zero dependencies** by deliberate design (§4.0 "dependency-light") and this rule needs
 * `ipaddr.js`. Moving it there would trade a drift risk for a design property that exists for a reason, and a new
 * shared runtime package is disproportionate for one 20-line function.
 *
 * So the gate targets the actual failure mode — SILENT DIVERGENCE — rather than the duplication itself: both
 * implementations are exercised over the same adversarial table and must return the SAME verdict. The copy is
 * allowed to exist; it is not allowed to disagree.
 *
 * Behaviour parity, not source parity, deliberately: the api's module also holds save-time helpers
 * (`isValidCidr`, `validateAllowlistChange`) the gateway has no business carrying, so the files SHOULD differ.
 */
import { ipAllowed as gatewayIpAllowed } from './ip-allowlist';
import { ipAllowed as apiIpAllowed } from '../../api/src/auth/ip-allowlist';

/**
 * Each row carries its EXPECTED verdict, not just the demand that both agree (codex GW5-R1-3): two copies can
 * agree on the WRONG answer, and an agreement-only table would bless that. Both implementations are checked
 * against the expectation AND against each other.
 */
const TABLE: Array<[string, string, string[] | undefined, boolean]> = [
  ['empty allowlist = unrestricted', '203.0.113.5', [], true],
  ['absent allowlist = unrestricted', '203.0.113.5', undefined, true],
  ['ipv4 inside the range', '203.0.113.5', ['203.0.113.0/24'], true],
  ['ipv4 outside the range', '198.51.100.9', ['203.0.113.0/24'], false],
  ['ipv4 exact /32', '203.0.113.5', ['203.0.113.5/32'], true],
  ['ipv4 network address', '203.0.113.0', ['203.0.113.0/24'], true],
  ['ipv4 broadcast address', '203.0.113.255', ['203.0.113.0/24'], true],
  ['the address just OUTSIDE the range', '203.0.114.0', ['203.0.113.0/24'], false],
  ['ipv6 inside', '2001:db8::1', ['2001:db8::/32'], true],
  ['ipv6 outside', '2001:db9::1', ['2001:db8::/32'], false],
  ['ipv6 exact /128', '2001:db8::1', ['2001:db8::1/128'], true],
  ['ipv6 /0 matches everything of its kind', '2001:db8::1', ['::/0'], true],
  ['ipv4-mapped ipv6 INSIDE an ipv4 range', '::ffff:203.0.113.5', ['203.0.113.0/24'], true],
  ['ipv4-mapped ipv6 OUTSIDE an ipv4 range', '::ffff:198.51.100.9', ['203.0.113.0/24'], false],
  ['ipv6 client against an ipv4 range (kind mismatch)', '2001:db8::1', ['203.0.113.0/24'], false],
  ['ipv4 client against an ipv6 range (kind mismatch)', '203.0.113.5', ['2001:db8::/32'], false],
  ['malformed client ip fails closed', 'not-an-ip', ['203.0.113.0/24'], false],
  ['empty client ip fails closed', '', ['203.0.113.0/24'], false],
  ['whitespace is tolerated on both sides', '  203.0.113.5  ', ['  203.0.113.0/24  '], true],
  ['a malformed CIDR never widens', '198.51.100.9', ['garbage/99'], false],
  ['an empty stored CIDR never widens', '198.51.100.9', [''], false],
  ['a whitespace-only stored CIDR never widens', '198.51.100.9', ['   '], false],
  ['malformed CIDR BEFORE a matching one', '203.0.113.5', ['garbage/99', '203.0.113.0/24'], true],
  ['malformed CIDR AFTER a matching one', '203.0.113.5', ['203.0.113.0/24', 'garbage/99'], true],
  ['malformed CIDR with a valid NON-matching one', '198.51.100.9', ['garbage/99', '203.0.113.0/24'], false],
  ['valid non-matching BEFORE a malformed one', '198.51.100.9', ['203.0.113.0/24', 'garbage/99'], false],
  ['multiple ranges, second matches', '198.51.100.9', ['203.0.113.0/24', '198.51.100.0/24'], true],
  ['ipv4 /0 matches everything of its kind', '203.0.113.5', ['0.0.0.0/0'], true],
];

describe('GW-5 — the api and gateway IP-allowlist checks must never disagree', () => {
  it.each(TABLE)('%s', (_label, ip, cidrs, expected) => {
    expect(gatewayIpAllowed(ip, cidrs)).toBe(expected); // the ORACLE — not merely agreement
    expect(apiIpAllowed(ip, cidrs)).toBe(expected);
  });

  it('the shared property both must hold: an empty list is unrestricted, a non-empty one fails closed', () => {
    // Pinned separately so a future edit cannot make BOTH agree on the wrong thing — agreement alone is not enough.
    for (const impl of [gatewayIpAllowed, apiIpAllowed]) {
      expect(impl('203.0.113.5', [])).toBe(true);
      expect(impl('203.0.113.5', undefined)).toBe(true);
      expect(impl('203.0.113.5', ['198.51.100.0/24'])).toBe(false);
      expect(impl('not-an-ip', ['203.0.113.0/24'])).toBe(false);
    }
  });
});
