/**
 * §5.1 Host/domain canonicalization — the deterministic grammar applied BEFORE any registry write or lookup, so the
 * homograph / trailing-dot / IDNA / wildcard ambiguity class is closed before a binding exists and M6's activator can
 * match the EXACT same canonical host (design §5.1, same as M6 §5.1).
 *
 * PURE domain logic — no DB/HTTP/DNS/SDK (§3.6). The only external is Node's built-in `URL`/`punycode` via the WHATWG
 * `domainToASCII` (IDNA-2008/UTS-46) — a deterministic string transform, not I/O.
 */
import { domainToASCII } from 'node:url';

/** A typed, sanitized canonicalization failure — maps to `bad_domain` (400) at the boundary, never echoes a secret. */
export class CanonicalError extends Error {
  constructor(
    readonly reason: string,
    message?: string,
  ) {
    super(message ?? reason);
    this.name = 'CanonicalError';
  }
}

// LDH (letter-digit-hyphen) label: a-z 0-9 '-', not leading/trailing '-', 1..63 chars. A normalized punycode label
// (xn--…) is LDH, so this also accepts IDNA output. Whitelist over blacklist (§5.1).
const LDH_LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/;
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * A SMALL embedded public-suffix subset (the ICANN multi-label suffixes the design names + the single-TLD rule).
 * This is intentionally a bounded whitelist, not the full PSL — enough that `co.uk` etc. are not treated as an
 * apex a tenant can own (design §5.1), without pulling a large dependency into the pure domain. The integration
 * stage may swap the lookup for a full `psl` table behind this SAME function (the seam is `publicSuffixOf`).
 */
const MULTI_LABEL_PUBLIC_SUFFIXES = new Set<string>([
  'co.uk', 'org.uk', 'gov.uk', 'ac.uk', 'me.uk', 'net.uk',
  'com.au', 'net.au', 'org.au', 'edu.au', 'gov.au',
  'co.nz', 'net.nz', 'org.nz',
  'co.jp', 'or.jp', 'ne.jp', 'go.jp',
  'com.br', 'net.br', 'org.br',
  'co.in', 'net.in', 'org.in',
  'com.tr', 'net.tr', 'org.tr', 'gov.tr',
  'co.za', 'org.za',
  'com.sg', 'com.hk', 'com.mx',
]);

/**
 * The public suffix of a dot-joined ASCII label list (the longest matching suffix). Returns the suffix labels.
 * - a known multi-label suffix wins (`co.uk`);
 * - otherwise the rightmost single label is the suffix (the effective TLD).
 */
function publicSuffixLabels(labels: string[]): string[] {
  if (labels.length >= 2) {
    const lastTwo = labels.slice(-2).join('.');
    if (MULTI_LABEL_PUBLIC_SUFFIXES.has(lastTwo)) return labels.slice(-2);
  }
  return labels.slice(-1);
}

/** Validate + lowercase + strip trailing dot + IDNA-normalize → the canonical ASCII domain. Throws CanonicalError. */
export function canonicalizeDomain(input: unknown): string {
  if (typeof input !== 'string' || input.length === 0) {
    throw new CanonicalError('empty', 'domain must be a non-empty string');
  }
  if (input.length > 1024) throw new CanonicalError('oversize', 'domain input too long'); // pre-bound (DoS)
  // strip a single trailing dot (the absolute-form FQDN dot), lowercase
  let s = input.replace(/\.$/, '').toLowerCase();
  if (s.includes('*')) throw new CanonicalError('wildcard', 'a wildcard is not a registrable domain');
  // IDNA/UTS-46 → ASCII (xn--…). domainToASCII returns '' on a name it cannot encode.
  const ascii = domainToASCII(s);
  if (!ascii) throw new CanonicalError('idna', 'domain is not encodable to a canonical form');
  s = ascii;
  if (Buffer.byteLength(s, 'utf8') > 253) throw new CanonicalError('oversize', 'domain exceeds 253 bytes');

  const labels = s.split('.');
  if (labels.length < 2) throw new CanonicalError('bare_tld', 'a bare TLD is not a registrable domain');
  for (const label of labels) {
    if (DANGEROUS_KEYS.has(label)) throw new CanonicalError('dangerous', 'forbidden label');
    if (!LDH_LABEL.test(label)) throw new CanonicalError('charset', 'a label is not LDH or out of range');
  }
  // a public suffix itself (co.uk, dev) is not a tenant-ownable registrable domain
  const suffix = publicSuffixLabels(labels);
  if (labels.length === suffix.length) {
    throw new CanonicalError('public_suffix', 'the public suffix itself is not a registrable domain');
  }
  return s;
}

/**
 * Apex vs subdomain — public-suffix-aware (design §5.1 / §6). The REGISTRABLE domain is `suffix + 1 label`
 * (the "eTLD+1"); equal to it ⇒ apex (needs ALIAS/A, cannot CNAME); deeper ⇒ subdomain (CNAME). Input is
 * canonicalized first so the decision is deterministic.
 */
export function detectApexKind(input: string): 'apex' | 'subdomain' {
  const domain = canonicalizeDomain(input);
  const labels = domain.split('.');
  const registrableLen = publicSuffixLabels(labels).length + 1;
  return labels.length === registrableLen ? 'apex' : 'subdomain';
}

/** A single LDH label (the box `sub` grammar — covered by exactly one wildcard label, §6). No dot, no wildcard.
 *  Case-insensitive (DNS labels are): the canonical lower-cased form is what's validated + stored. */
export function isCanonicalSub(sub: unknown): boolean {
  return typeof sub === 'string' && !sub.includes('.') && LDH_LABEL.test(sub.toLowerCase());
}

/** Build the canonical fully-qualified host `<sub>.<domain>` (both canonicalized). Throws on a bad sub/domain. */
export function canonicalizeHost(sub: unknown, domain: string): string {
  if (!isCanonicalSub(sub)) throw new CanonicalError('bad_sub', 'sub must be a single LDH label');
  return `${(sub as string).toLowerCase()}.${canonicalizeDomain(domain)}`;
}
