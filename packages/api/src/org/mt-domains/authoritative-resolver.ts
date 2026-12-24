/**
 * UI-F-015 Part B — the LIVE authoritative DNS resolver behind `DNS_RESOLVER` (owner GATE-P-UI-F-015, 2026-12-06; plan
 * design/ui-redesign-2026-12/UI-F-015-PLAN.md Part B, plan review READY). Selected only when `DOMAINS_LIVE_DNS=true`;
 * otherwise the module keeps `safeNoAnswerResolver`.
 *
 * What it does: iterative resolution from the pinned IANA root addresses down to the zone that is authoritative for the
 * exact name asked, over TCP ONLY (an off-path attacker cannot complete the handshake, so cannot forge an answer), never
 * through the system's recursive resolver. Only an answer with the AA bit set counts.
 *
 * What it does NOT do (disclosed, owner decision DNSSEC=SONRA → item API-F-003): DNSSEC validation. An attacker ON the
 * network path between this server and the domain's nameservers could still forge an answer, as with any DNS lookup
 * without DNSSEC. `ok:false` therefore never means "DNSSEC-bogus" here; it means indeterminate (timeout, SERVFAIL,
 * refused, budget exhausted, a non-authoritative or malformed answer).
 *
 * Trust boundary (global §5): the domain name comes from a customer, and so do the nameserver names and glue addresses a
 * referral returns. Every address this resolver is about to connect to — root, glue, or a resolved nameserver name, IPv4
 * or IPv6, on every try — must pass `isPublicUnicast`; a rejected target is skipped before any socket opens (SSRF guard).
 * The socket connects to the validated literal address, so there is no second, unchecked resolution.
 *
 * Bounds (plan Part B step 5): per call ≤16 queries, ≤6 targets tried per zone, 3 s per query, 10 s wall time, referral
 * depth ≤10; any bound reached → `ok:false`. The per-org / per-domain budgets live in `DnsCheckBudget`.
 *
 * Debug mode (global §1.22): `DOMAINS_DNS_DEBUG=true` logs every query (target, name, type, rcode, AA, ms) and every
 * decision; off by default. Nothing secret passes through here (challenge values are public TXT data).
 */
import { Logger } from '@nestjs/common';
import { Socket } from 'node:net';
import { randomInt } from 'node:crypto';
import * as dnsPacket from 'dns-packet';
import ipaddr from 'ipaddr.js';
import type { DnsResolver, ResolverAnswer } from './ports';
import type { CaaRecord } from './cert-decision';

/** The IANA root server IPv4 addresses (root-servers.org; b-root renumbered 2023-11-27). Pinned: never looked up. */
export const ROOT_SERVERS_V4: readonly string[] = [
  '198.41.0.4', '170.247.170.2', '192.33.4.12', '199.7.91.13', '192.203.230.10', '192.5.5.241', '192.112.36.4',
  '198.97.190.53', '192.36.148.17', '192.58.128.30', '193.0.14.129', '199.7.83.42', '202.12.27.33',
];

export interface ResolverLimits {
  maxQueries: number;
  maxTargetsPerZone: number;
  queryTimeoutMs: number;
  totalMs: number;
  maxDepth: number;
}
export const DEFAULT_LIMITS: ResolverLimits = { maxQueries: 16, maxTargetsPerZone: 6, queryTimeoutMs: 3000, totalMs: 10_000, maxDepth: 10 };

/** Ranges never connected to (plan Part B step 4), on top of requiring ipaddr.js range `unicast`. */
const BLOCKED_CIDRS: ReadonlyArray<[ipaddr.IPv4 | ipaddr.IPv6, number]> = [
  '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12', '192.0.0.0/24',
  '192.0.2.0/24', '192.168.0.0/16', '198.18.0.0/15', '198.51.100.0/24', '203.0.113.0/24', '224.0.0.0/4', '240.0.0.0/4',
  '255.255.255.255/32',
  '::/128', '::1/128', '64:ff9b::/96', '100::/64', '2001:db8::/32', 'fc00::/7', 'fe80::/10', 'ff00::/8',
].map((c) => ipaddr.parseCIDR(c));

/**
 * PURE: true only for a literal global unicast address outside every blocked range. An IPv4-mapped IPv6 address is
 * judged as the IPv4 address it carries. Anything unparsable is false.
 */
export function isPublicUnicast(literal: string): boolean {
  if (!ipaddr.isValid(literal)) return false;
  let addr: ipaddr.IPv4 | ipaddr.IPv6 = ipaddr.parse(literal);
  if (addr.kind() === 'ipv6' && (addr as ipaddr.IPv6).isIPv4MappedAddress()) addr = (addr as ipaddr.IPv6).toIPv4Address();
  if (addr.range() !== 'unicast') return false;
  for (const [net, bits] of BLOCKED_CIDRS) {
    if (net.kind() === addr.kind() && addr.match(net, bits)) return false;
  }
  return true;
}

/** Thrown when a per-call bound is reached; the public methods turn it into `ok:false`. */
class BudgetExhausted extends Error {}

interface ResolverBudget { queries: number; deadline: number }

/** One TCP DNS exchange: the transport seam, so tests can serve a fake hierarchy without a network. */
export type TcpExchange = (ip: string, message: Buffer, timeoutMs: number) => Promise<Buffer>;

/** The real transport: connect to the LITERAL address on port 53, send the length-prefixed message, read one reply. */
export const tcpExchange: TcpExchange = (ip, message, timeoutMs) => new Promise<Buffer>((resolve, reject) => {
  const sock = new Socket();
  const chunks: Buffer[] = [];
  let got = 0;
  let want = -1;
  const done = (err: Error | null, buf?: Buffer) => { sock.destroy(); if (err) reject(err); else resolve(buf!); };
  sock.setTimeout(timeoutMs, () => done(new Error('timeout')));
  sock.on('error', (e) => done(e));
  sock.on('data', (d: Buffer) => {
    chunks.push(d); got += d.length;
    const all = Buffer.concat(chunks, got);
    if (want < 0 && all.length >= 2) want = all.readUInt16BE(0);
    if (want >= 0 && all.length >= 2 + want) done(null, all.subarray(2, 2 + want));
  });
  sock.on('end', () => done(new Error('closed before a full reply')));
  const prefix = Buffer.alloc(2); prefix.writeUInt16BE(message.length, 0);
  sock.connect({ host: ip, port: 53 }, () => sock.write(Buffer.concat([prefix, message])));
});

const lower = (n: string) => n.replace(/\.$/, '').toLowerCase();
/** The record's data as text (A, AAAA, NS, CNAME carry a string; an OPT record carries none). */
const dataOf = (a: dnsPacket.Answer): string => ('data' in a ? String(a.data) : '');
/** `name` equals `zone` or sits under it ('' = the root). */
const within = (name: string, zone: string) => zone === '' || name === zone || name.endsWith(`.${zone}`);
const RCODE_NOERROR = 0;
const RCODE_NXDOMAIN = 3;

type Outcome =
  | { kind: 'answer'; records: dnsPacket.Answer[] }
  | { kind: 'negative' } // AA NXDOMAIN, or AA NOERROR with no record of that type and an SOA in authority
  | { kind: 'fail'; why: string };

export class TcpAuthoritativeResolver implements DnsResolver {
  readonly live = true;
  private readonly log = new Logger('DomainsDns');
  private readonly debug = process.env.DOMAINS_DNS_DEBUG === 'true';

  constructor(
    private readonly exchange: TcpExchange = tcpExchange,
    private readonly limits: ResolverLimits = DEFAULT_LIMITS,
    private readonly roots: readonly string[] = ROOT_SERVERS_V4,
    private readonly now: () => number = Date.now,
  ) {}

  async resolveTxtAuthoritative(name: string): Promise<ResolverAnswer> {
    const r = await this.lookup(name, 'TXT');
    if (r.kind === 'answer') {
      const txt = r.records.filter((a): a is dnsPacket.TxtAnswer => a.type === 'TXT').map((a) => txtToString(a.data));
      return { txt, ok: true };
    }
    if (r.kind === 'negative') return { txt: [], ok: true };
    return { txt: [], ok: false };
  }

  async resolveNs(domain: string): Promise<{ ns: string[]; ok: boolean }> {
    const r = await this.lookup(domain, 'NS');
    if (r.kind === 'answer') return { ns: r.records.filter((a) => a.type === 'NS').map((a) => lower(dataOf(a))), ok: true };
    if (r.kind === 'negative') return { ns: [], ok: true };
    return { ns: [], ok: false };
  }

  /**
   * Not wired in this item: CAA is read only by certificate issuance, which is not built (plan "Not done"). Fail-closed —
   * `ok:false` means "could not be determined", so nothing can ever treat it as a permit.
   */
  resolveCaaTree(): Promise<{ chain: Record<string, CaaRecord[]>; ok: boolean }> {
    return Promise.resolve({ chain: {}, ok: false });
  }

  /** One bounded resolution; every failure mode becomes `fail` (never a thrown error out of the public methods). */
  private async lookup(name: string, type: 'TXT' | 'NS'): Promise<Outcome> {
    const started = this.now();
    const budget: ResolverBudget = { queries: this.limits.maxQueries, deadline: started + this.limits.totalMs };
    let out: Outcome;
    try {
      out = await this.resolve(lower(name), type, budget, 0);
    } catch (e) {
      out = { kind: 'fail', why: e instanceof BudgetExhausted ? `budget: ${e.message}` : `error: ${(e as Error).message}` };
    }
    if (this.debug) this.log.log(`lookup ${type} ${name} → ${out.kind}${out.kind === 'fail' ? ` (${out.why})` : ''} in ${this.now() - started} ms, ${this.limits.maxQueries - budget.queries} queries`);
    return out;
  }

  /** Iterative resolution from the roots down to the zone authoritative for `qname`. */
  private async resolve(qname: string, type: 'TXT' | 'NS' | 'A', budget: ResolverBudget, depth: number): Promise<Outcome> {
    let zone = '';
    let servers: string[] = [...this.roots];
    for (let hop = 0; hop <= this.limits.maxDepth; hop++) {
      const resp = await this.askZone(servers, qname, type, budget);
      if (!resp) return { kind: 'fail', why: `no usable reply for zone "${zone || '.'}"` };
      const rcode = (resp.flags ?? 0) & 0xf;
      if (resp.flag_aa && rcode === RCODE_NXDOMAIN) return { kind: 'negative' };
      if (rcode !== RCODE_NOERROR) return { kind: 'fail', why: `rcode ${rcode} from zone "${zone || '.'}"` };

      if (resp.flag_aa) {
        const own = (resp.answers ?? []).filter((a) => lower(a.name) === qname);
        const hits = own.filter((a) => a.type === type);
        if (hits.length > 0) return { kind: 'answer', records: hits };
        if (own.some((a) => a.type === 'CNAME')) return { kind: 'fail', why: 'CNAME at the asked name (not supported)' };
        if ((resp.authorities ?? []).some((a) => a.type === 'SOA')) return { kind: 'negative' };
        return { kind: 'fail', why: 'authoritative reply with neither the record nor an SOA' };
      }

      // a referral: NS records for a zone strictly below the current one that still contains qname
      const ns = (resp.authorities ?? []).filter((a) => a.type === 'NS'
        && within(qname, lower(a.name)) && lower(a.name) !== zone && within(lower(a.name), zone));
      if (ns.length === 0) return { kind: 'fail', why: `not authoritative and no downward referral from zone "${zone || '.'}"` };
      const child = lower(ns[0].name);
      const nsNames = [...new Set(ns.filter((a) => lower(a.name) === child).map((a) => lower(dataOf(a))))];
      // glue only from inside the zone that sent the referral (bailiwick) — anything else could be planted
      const glue = (resp.additionals ?? [])
        .filter((a) => (a.type === 'A' || a.type === 'AAAA') && nsNames.includes(lower(a.name)) && within(lower(a.name), zone))
        .sort((a, b) => (a.type === b.type ? 0 : a.type === 'A' ? -1 : 1))
        .map((a) => dataOf(a));
      let next = glue;
      if (next.length === 0) {
        // glueless delegation: resolve up to two nameserver names ourselves, within the same budget
        if (depth >= 2) return { kind: 'fail', why: 'glueless delegation nested too deep' };
        next = [];
        for (const n of nsNames.slice(0, 2)) {
          const a = await this.resolve(n, 'A', budget, depth + 1);
          if (a.kind === 'answer') next.push(...a.records.filter((r) => r.type === 'A').map((r) => dataOf(r)));
          if (next.length > 0) break;
        }
        if (next.length === 0) return { kind: 'fail', why: `no address for the nameservers of "${child}"` };
      }
      if (this.debug) this.log.log(`referral "${zone || '.'}" → "${child}" (${nsNames.length} ns, ${next.length} addresses)`);
      zone = child;
      servers = next;
    }
    return { kind: 'fail', why: 'referral depth exceeded' };
  }

  /** Ask up to `maxTargetsPerZone` validated targets until one gives a reply that matches the question. */
  private async askZone(servers: string[], qname: string, type: string, budget: ResolverBudget): Promise<dnsPacket.DecodedPacket | null> {
    let tried = 0;
    for (const ip of servers) {
      if (tried >= this.limits.maxTargetsPerZone) break;
      if (!isPublicUnicast(ip)) {
        if (this.debug) this.log.log(`refused target ${ip} (not public unicast) for ${type} ${qname}`);
        continue; // SSRF guard: no socket is opened
      }
      tried++;
      if (budget.queries <= 0) throw new BudgetExhausted(`${this.limits.maxQueries} queries`);
      const left = budget.deadline - this.now();
      if (left <= 0) throw new BudgetExhausted(`${this.limits.totalMs} ms`);
      budget.queries--;
      const id = randomInt(0, 0x10000);
      const query = dnsPacket.encode({ type: 'query', id, flags: 0, questions: [{ type: type as 'TXT', name: qname, class: 'IN' }] });
      const t0 = this.now();
      try {
        const raw = await this.exchange(ip, query, Math.min(this.limits.queryTimeoutMs, left));
        const resp = dnsPacket.decode(raw);
        const q = resp.questions?.[0];
        const matches = resp.id === id && resp.flag_qr && !resp.flag_tc && q !== undefined && lower(q.name) === qname && q.type === type;
        if (this.debug) this.log.log(`query ${ip} ${type} ${qname} → rcode ${(resp.flags ?? 0) & 0xf} aa=${resp.flag_aa} match=${matches} ${this.now() - t0} ms`);
        if (!matches) continue;
        const rcode = (resp.flags ?? 0) & 0xf;
        if (rcode !== RCODE_NOERROR && rcode !== RCODE_NXDOMAIN) continue; // SERVFAIL / REFUSED: try the next server
        return resp;
      } catch (e) {
        if (this.debug) this.log.log(`query ${ip} ${type} ${qname} failed after ${this.now() - t0} ms: ${(e as Error).message}`);
      }
    }
    return null;
  }
}

/** A TXT record's character-strings joined (RFC 7208 §3.3 style) into one value. */
function txtToString(data: dnsPacket.TxtData): string {
  const parts = Array.isArray(data) ? data : [data];
  return parts.map((p) => (Buffer.isBuffer(p) ? p.toString('utf8') : String(p))).join('');
}
