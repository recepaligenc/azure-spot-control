/**
 * Cert pre-issuance decision logic (design §4.2 / §5.2′ / §6) — all PURE (§3.6); the live CAA resolve + ACME order
 * are injected/mocked at the edge.
 *
 *  - CAA: a MANDATORY pre-issuance gate on EVERY order AND renew. Tree-walk to (but not into) the public suffix;
 *    `issuewild` governs the wildcard SAN (falling back to `issue`); FAIL-CLOSED on SERVFAIL/indeterminate.
 *  - SANs: a wildcard does NOT cover the bare apex (codex-r5) → an apex-routed domain's cert carries
 *    {<domain>, *.<domain>}; a subdomain-routed domain carries only *.<domain>.
 *  - Renew-due: auto-renew at ⅔ of the cert lifetime so a transient rate-limit has slack before expiry.
 */
import { canonicalizeDomain } from './host-canonical';

/** A single CAA record (RFC 8659). `value` of ';' on issue/issuewild forbids ALL issuance of that kind. */
export interface CaaRecord {
  name: string; // the owning name the record was found at
  tag: 'issue' | 'issuewild' | 'iodef';
  value: string;
}

export type CaaDecision = 'permitted' | 'forbidden' | 'indeterminate';

export interface DecideCaaInput {
  /** The CAA records found per name on the tree (name → records). An absent name = no CAA at that level. */
  chain: Record<string, CaaRecord[]>;
  domain: string; // the FQDN the cert is for
  wildcard: boolean; // is this the *.<domain> SAN (governed by issuewild)?
  ourCa: string; // our ACME CA's issuer domain (e.g. 'letsencrypt.org')
  lookupOk: boolean; // false = a SERVFAIL / timeout / DNSSEC-bogus occurred → indeterminate (fail-closed)
}

export interface CaaResult {
  decision: CaaDecision;
  category?: 'caa_forbidden' | 'caa_indeterminate';
}

// A small embedded public-suffix walk-stop set (mirrors host-canonical) — the tree walk stops AT the public suffix
// (RFC 8659), never into it.
const MULTI_LABEL_PUBLIC_SUFFIXES = new Set<string>([
  'co.uk', 'org.uk', 'gov.uk', 'ac.uk', 'com.au', 'net.au', 'org.au', 'co.nz', 'co.jp', 'com.br',
  'co.in', 'com.tr', 'net.tr', 'org.tr', 'co.za', 'com.sg', 'com.hk', 'com.mx',
]);

function publicSuffixLen(labels: string[]): number {
  if (labels.length >= 2 && MULTI_LABEL_PUBLIC_SUFFIXES.has(labels.slice(-2).join('.'))) return 2;
  return 1;
}

/** The names to consult, from the FQDN UP to (but not including) the public suffix (RFC 8659 tree walk). */
function treeWalkNames(domain: string): string[] {
  const labels = domain.split('.');
  const stopAt = publicSuffixLen(labels); // do not walk into the public suffix
  const names: string[] = [];
  for (let i = 0; i + stopAt < labels.length + 1 && labels.length - i > stopAt; i++) {
    names.push(labels.slice(i).join('.'));
  }
  return names;
}

/**
 * Decide whether issuance is authorized. Fail-closed: a failed lookup is `indeterminate` (no order). The CLOSEST
 * ancestor with a relevant CAA set governs; an explicit set that does not permit our CA forbids; a proven absence of
 * any CAA up the tree permits.
 */
export function decideCaa(input: DecideCaaInput): CaaResult {
  if (!input.lookupOk) return { decision: 'indeterminate', category: 'caa_indeterminate' };
  const domain = input.domain.replace(/^\*\./, ''); // the *.<domain> SAN is governed by <domain>'s CAA
  const wantTag: 'issue' | 'issuewild' = input.wildcard ? 'issuewild' : 'issue';

  for (const name of treeWalkNames(domain)) {
    const records = input.chain[name];
    if (!records || records.length === 0) continue; // no CAA at this level → keep walking up
    // the CLOSEST ancestor with ANY relevant property governs; issuewild falls back to issue (RFC 8659)
    let relevant = records.filter((r) => r.tag === wantTag);
    if (relevant.length === 0 && wantTag === 'issuewild') relevant = records.filter((r) => r.tag === 'issue');
    if (relevant.length === 0) continue; // this level has CAA but none of the governing kind → keep walking
    const permits = relevant.some((r) => r.value.trim().toLowerCase() === input.ourCa.toLowerCase());
    return permits ? { decision: 'permitted' } : { decision: 'forbidden', category: 'caa_forbidden' };
  }
  // a proven absence of any governing CAA up the whole tree authorizes issuance
  return { decision: 'permitted' };
}

/** The SAN set for a cert order. Apex → {<domain>, *.<domain>}; subdomain → {*.<domain>} (codex-r5). */
export function computeSans(domain: string, apexKind: 'apex' | 'subdomain'): string[] {
  const d = canonicalizeDomain(domain);
  return apexKind === 'apex' ? [d, `*.${d}`] : [`*.${d}`];
}

/** The auto-renew point: ⅔ of the way through the cert lifetime (design §4.2). */
export function renewDueAtMs(issuedAtMs: number, notAfterMs: number): number {
  return issuedAtMs + Math.round((notAfterMs - issuedAtMs) * (2 / 3));
}

/** True when `nowMs` has reached the renew-due point. */
export function isRenewDue(nowMs: number, issuedAtMs: number, notAfterMs: number): boolean {
  return nowMs >= renewDueAtMs(issuedAtMs, notAfterMs);
}
