// Pure IPv4 CIDR math (§3.6 — no I/O, unit-tested) for validating a Bastion subnet prefix against the VNet
// BEFORE a billable live deploy, so a bad prefix is a clear pre-flight error, not an opaque mid-cascade ARM
// failure (review M1).

export function isValidCidr(cidr: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(cidr);
  if (!m) return false;
  const octets = [m[1], m[2], m[3], m[4]].map(Number);
  if (octets.some((o) => o > 255)) return false;
  const bits = Number(m[5]);
  return bits >= 0 && bits <= 32;
}

function ipToInt(ip: string): number {
  return ip.split('.').reduce((acc, o) => (acc << 8) + Number(o), 0) >>> 0;
}

/** [networkAddress, broadcastAddress] as unsigned ints for a well-formed CIDR. */
export function cidrRange(cidr: string): [number, number] {
  const [ip, bitsStr] = cidr.split('/');
  const bits = Number(bitsStr);
  const base = ipToInt(ip);
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  const network = (base & mask) >>> 0;
  const broadcast = (network | (~mask >>> 0)) >>> 0;
  return [network, broadcast];
}

/** Is `inner` fully contained within `outer`? (used: is the chosen prefix inside a VNet address space). */
export function cidrContains(outer: string, inner: string): boolean {
  if (!isValidCidr(outer) || !isValidCidr(inner)) return false;
  const [o1, o2] = cidrRange(outer);
  const [i1, i2] = cidrRange(inner);
  return i1 >= o1 && i2 <= o2;
}

/** Do the two CIDR ranges overlap at all? (used: does the chosen prefix clash with an existing subnet). */
export function cidrsOverlap(a: string, b: string): boolean {
  if (!isValidCidr(a) || !isValidCidr(b)) return false;
  const [a1, a2] = cidrRange(a);
  const [b1, b2] = cidrRange(b);
  return a1 <= b2 && b1 <= a2;
}

/** The prefix length (e.g. 26 from "10.0.0.0/26"), or null if malformed. */
export function prefixLength(cidr: string): number | null {
  return isValidCidr(cidr) ? Number(cidr.split('/')[1]) : null;
}
