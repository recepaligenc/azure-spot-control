import * as dnsPacket from 'dns-packet';
import { TcpAuthoritativeResolver, isPublicUnicast, type TcpExchange } from './authoritative-resolver';
import { safeNoAnswerResolver } from './ports';
import { selectDnsResolver } from './mt-domains.module';

/**
 * UI-F-015 Part B (plan step 9, happy path): a recorded root → TLD → zone referral chain served by an in-process fake
 * transport. The zone's referral lists a PRIVATE glue address first: the resolver must skip it without connecting (SSRF
 * guard, acceptance A5c) and still reach the public nameserver.
 */
const ROOT = '198.41.0.4';
const COM = '192.5.6.30';
const PRIVATE_NS = '10.0.0.5';
const PUBLIC_NS = '93.184.216.34';
const NAME = '_spot-verify.example.com';

type Q = dnsPacket.DecodedPacket;
const reply = (q: Q, flags: number, parts: Pick<dnsPacket.Packet, 'answers' | 'authorities' | 'additionals'>) =>
  dnsPacket.encode({ type: 'response', id: q.id, flags, questions: q.questions, ...parts });

const servers: Record<string, (q: Q) => Buffer> = {
  [ROOT]: (q) => reply(q, 0, {
    authorities: [{ type: 'NS', name: 'com', ttl: 60, data: 'a.gtld-servers.net' }],
    additionals: [{ type: 'A', name: 'a.gtld-servers.net', ttl: 60, data: COM }],
  }),
  [COM]: (q) => reply(q, 0, {
    authorities: [
      { type: 'NS', name: 'example.com', ttl: 60, data: 'ns1.example.com' },
      { type: 'NS', name: 'example.com', ttl: 60, data: 'ns2.example.com' },
    ],
    additionals: [
      { type: 'A', name: 'ns1.example.com', ttl: 60, data: PRIVATE_NS },
      { type: 'A', name: 'ns2.example.com', ttl: 60, data: PUBLIC_NS },
    ],
  }),
  [PUBLIC_NS]: (q) => reply(q, dnsPacket.AUTHORITATIVE_ANSWER, {
    answers: [{ type: 'TXT', name: NAME, ttl: 60, data: ['spot-verify=', 'abc123'] }],
  }),
};

describe('TcpAuthoritativeResolver (UI-F-015 Part B)', () => {
  it('happy: follows root → com → example.com over the fake transport, skips the private glue, returns the authoritative TXT', async () => {
    const asked: string[] = [];
    const exchange: TcpExchange = async (ip, message) => {
      asked.push(ip);
      const handler = servers[ip];
      if (!handler) throw new Error(`no server at ${ip}`);
      return handler(dnsPacket.decode(message));
    };
    const resolver = new TcpAuthoritativeResolver(exchange, undefined, [ROOT]);

    expect(await resolver.resolveTxtAuthoritative(NAME)).toEqual({ txt: ['spot-verify=abc123'], ok: true });
    expect(asked).toEqual([ROOT, COM, PUBLIC_NS]); // the private nameserver was never connected to
    expect(asked).not.toContain(PRIVATE_NS);
    expect(resolver.live).toBe(true);
  });

  it('isPublicUnicast: a public address passes; private, loopback, link-local, mapped-private and documentation ranges do not', () => {
    expect(isPublicUnicast(PUBLIC_NS)).toBe(true);
    expect(isPublicUnicast('2606:4700:4700::1111')).toBe(true);
    for (const ip of ['10.0.0.5', '127.0.0.1', '169.254.169.254', '192.168.1.1', '100.64.0.1', '203.0.113.7', '::1', 'fe80::1', 'fd00::1', '::ffff:10.0.0.1', 'not-an-ip']) {
      expect([ip, isPublicUnicast(ip)]).toEqual([ip, false]);
    }
  });

  it('selectDnsResolver: live only on DOMAINS_LIVE_DNS=true, the safe stub otherwise', () => {
    expect(selectDnsResolver({ DOMAINS_LIVE_DNS: 'true' }).live).toBe(true);
    expect(selectDnsResolver({})).toBe(safeNoAnswerResolver);
  });
});
