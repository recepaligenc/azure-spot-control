/**
 * Per-org IP allowlist check — a FAITHFUL COPY of the api's pure `auth/ip-allowlist.ts` semantics (empty =
 * unrestricted; non-empty fails closed; kind-aware IPv4/IPv6 matching; IPv4-mapped tolerance). Copied, not
 * imported: the gateway must not import api internals (§4.0 bidirectional isolation) and @idlezero/contracts is
 * type-only. Recorded as PLAN debt: lift into a shared runtime util package if a third consumer appears (§1.4).
 */
import ipaddr from 'ipaddr.js';

function parseClientIp(ip: string): ipaddr.IPv4 | ipaddr.IPv6 | null {
  try {
    let addr = ipaddr.parse(ip.trim());
    if (addr.kind() === 'ipv6' && (addr as ipaddr.IPv6).isIPv4MappedAddress()) {
      addr = (addr as ipaddr.IPv6).toIPv4Address();
    }
    return addr;
  } catch {
    return null;
  }
}

export function ipAllowed(ip: string, cidrs: string[] | undefined): boolean {
  if (!cidrs || cidrs.length === 0) return true; // opt-in: empty/absent = unrestricted
  const addr = parseClientIp(ip);
  if (!addr) return false; // fail closed on a bad client IP
  for (const cidr of cidrs) {
    try {
      const range = ipaddr.parseCIDR(cidr.trim());
      if (addr.kind() === range[0].kind() && addr.match(range)) return true;
    } catch {
      // a malformed stored CIDR is ignored (never widens access); validity is enforced on save (api side)
    }
  }
  return false;
}
