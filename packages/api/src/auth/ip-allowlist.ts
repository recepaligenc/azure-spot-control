/**
 * Per-org IP allowlist (PURE, §3.6 — no I/O). An org admin sets allowed CIDR ranges; members may only
 * authenticate / use the API for that org from those IPs (DOMAIN-BILLING.md §5). IPv4 + IPv6 via ipaddr.js.
 * Empty list = no restriction (opt-in). The self-lockout pre-gate prevents an admin removing their own access.
 */
import ipaddr from 'ipaddr.js';

/** Validate a single CIDR string (e.g. "203.0.113.0/24" or "2001:db8::/32"). */
export function isValidCidr(cidr: string): boolean {
  try {
    ipaddr.parseCIDR(cidr.trim());
    return true;
  } catch {
    return false;
  }
}

/** Parse a client IP, tolerating an IPv4-mapped IPv6 (::ffff:203.0.113.5 → 203.0.113.5). null if unparseable. */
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

/**
 * Is `ip` allowed by `cidrs`? An EMPTY allowlist means "no restriction" → always true (opt-in). A non-empty
 * list FAILS CLOSED: an unparseable IP, or one matching no range, is denied. Matching is kind-aware (an IPv4
 * client is only compared against IPv4 ranges, and vice-versa).
 */
export function ipAllowed(ip: string, cidrs: string[] | undefined): boolean {
  if (!cidrs || cidrs.length === 0) return true; // opt-in: empty/absent = unrestricted
  const addr = parseClientIp(ip);
  if (!addr) return false; // fail closed on a bad client IP
  for (const cidr of cidrs) {
    try {
      const range = ipaddr.parseCIDR(cidr.trim());
      if (addr.kind() === range[0].kind() && addr.match(range)) return true;
    } catch {
      // a malformed stored CIDR is ignored (never widens access); validity is enforced on save
    }
  }
  return false;
}

export type AllowlistChangeError = 'invalid-cidr' | 'self-lockout';
export interface AllowlistChangeResult {
  ok: boolean;
  error?: AllowlistChangeError;
  invalid?: string;
}

/**
 * The SELF-LOCKOUT pre-gate (codex): a save is rejected unless every CIDR is valid AND the admin's CURRENT
 * request IP is inside the NEW set (you cannot lock yourself out in one move). An empty new set is allowed
 * (clearing the restriction). Break-glass for an already-locked-out org is a separate platform-operator path.
 */
export function validateAllowlistChange(newCidrs: string[], currentIp: string): AllowlistChangeResult {
  for (const cidr of newCidrs) {
    if (!isValidCidr(cidr)) return { ok: false, error: 'invalid-cidr', invalid: cidr };
  }
  if (newCidrs.length > 0 && !ipAllowed(currentIp, newCidrs)) return { ok: false, error: 'self-lockout' };
  return { ok: true };
}
