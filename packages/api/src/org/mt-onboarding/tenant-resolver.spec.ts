/**
 * THE DEFECT THIS CLOSES, reproduced by a reviewer end to end.
 *
 * `start` accepts a directory reference that may be a GUID **or a verified domain** — the domain deliberately,
 * because it is the one reference a customer can supply without hunting a GUID out of a portal. It stored whatever
 * it was given as `expectedTenantId`. Microsoft always returns the **GUID** in the consent callback, and
 * `verifyConsentCallback` compares the two literally, so a customer who supplied a domain finished the whole
 * approval and was then told `tenant-mismatch`. The one input that made the flow usable without a GUID was the one
 * input that could not complete it.
 */
import { jest } from '@jest/globals';
import { TenantResolver } from './tenant-resolver';
import { MSA_CONSUMERS_TENANT } from './express-signin';

const GUID = '22222222-2222-2222-2222-222222222222';
const reply = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
const ok = (body: unknown) => (async () => reply(body)) as typeof fetch;
const status = (code: number) => (async () => new Response('{}', { status: code })) as typeof fetch;
const issuerDoc = { issuer: `https://login.microsoftonline.com/${GUID}/v2.0` };

describe('TenantResolver — a reference the customer can read becomes the GUID Microsoft will send back', () => {
  it('resolves a verified domain to its tenant GUID', async () => {
    await expect(new TenantResolver().toTenantId('contoso.onmicrosoft.com', ok(issuerDoc))).resolves.toBe(GUID);
  });

  it('a GUID resolves to itself WITHOUT a network call — asking Microsoft to confirm what we were given is waste', async () => {
    let called = 0;
    const counting = (async () => { called += 1; return reply(issuerDoc); }) as typeof fetch;
    await expect(new TenantResolver().toTenantId(GUID, counting)).resolves.toBe(GUID.toLowerCase());
    expect(called).toBe(0);
  });

  it('CACHES a resolved domain — a directory GUID does not change', async () => {
    let called = 0;
    const counting = (async () => { called += 1; return reply(issuerDoc); }) as typeof fetch;
    const r = new TenantResolver();
    await r.toTenantId('contoso.onmicrosoft.com', counting);
    await r.toTenantId('CONTOSO.ONMICROSOFT.COM', counting); // and case does not make it a different directory
    expect(called).toBe(1);
  });

  it.each([
    ['an unknown directory (Microsoft answers 400)', status(400)],
    ['Microsoft unreachable', (async () => { throw new Error('ECONNRESET'); }) as unknown as typeof fetch],
    ['a body that is not JSON', (async () => new Response('{')) as typeof fetch],
    ['no issuer at all', ok({})],
    ['a non-string issuer', ok({ issuer: 7 })],
    ['an issuer on ANOTHER host', ok({ issuer: `https://evil.example/${GUID}/v2.0` })],
    ['an issuer whose id is not a GUID', ok({ issuer: 'https://login.microsoftonline.com/not-a-guid/v2.0' })],
    ['a GUID merely mentioned somewhere in an unexpected document', ok({ issuer: `see ${GUID} for details` })],
    ['the consumer pseudo-directory', ok({ issuer: `https://login.microsoftonline.com/${MSA_CONSUMERS_TENANT}/v2.0` })],
  ])('FAILS CLOSED on %s — never a guess', async (_l, f) => {
    await expect(new TenantResolver().toTenantId('contoso.onmicrosoft.com', f)).resolves.toBeNull();
  });

  it.each([
    ['a path escape', '../../evil'],
    ['a slash', 'contoso/evil'],
    ['a scheme', 'https://evil.example'],
    ['empty', ''],
    ['whitespace', '   '],
    ['common authority alias', 'common'],
    ['organizations authority alias', 'organizations'],
    ['consumers authority alias', 'consumers'],
    ['consumer directory ID', MSA_CONSUMERS_TENANT.toUpperCase()],
  ])('refuses %s before any request is made — the reference becomes a URL path segment', async (_l, bad) => {
    let called = 0;
    const counting = (async () => { called += 1; return reply(issuerDoc); }) as typeof fetch;
    await expect(new TenantResolver().toTenantId(bad, counting)).resolves.toBeNull();
    expect(called).toBe(0);
  });
});

describe('the cached mapping EXPIRES — a domain can move between directories (review 2026-08-30)', () => {
  /**
   * My first version cached forever, on the reasoning that "a directory GUID never changes". The GUID does not —
   * but the MAPPING does: a verified custom domain can be removed from one tenant and verified in another, and a
   * permanent cache would keep sending that customer's approval to the directory that used to own their domain.
   */
  it('re-asks Microsoft once the entry is older than the TTL', async () => {
    const OTHER = '44444444-4444-4444-4444-444444444444';
    let call = 0;
    const moving = (async () => {
      call += 1;
      return reply({ issuer: `https://login.microsoftonline.com/${call === 1 ? GUID : OTHER}/v2.0` });
    }) as unknown as typeof fetch;
    const r = new TenantResolver();
    const spy = jest.spyOn(Date, 'now');
    spy.mockReturnValue(1_000_000);
    await expect(r.toTenantId('moves.example', moving)).resolves.toBe(GUID);
    spy.mockReturnValue(1_000_000 + 61 * 60 * 1000); // an hour and a minute later
    await expect(r.toTenantId('moves.example', moving)).resolves.toBe(OTHER);
    spy.mockRestore();
  });

  it('…but still serves a FRESH entry without a round trip', async () => {
    let call = 0;
    const counting = (async () => { call += 1; return reply(issuerDoc); }) as typeof fetch;
    const r = new TenantResolver();
    await r.toTenantId('contoso.onmicrosoft.com', counting);
    await r.toTenantId('contoso.onmicrosoft.com', counting);
    expect(call).toBe(1);
  });
});

describe('directory metadata stays on the Microsoft host with bounded storage', () => {
  it('normalizes only the path segment and disallows redirects at fetch', async () => {
    const fetcher = jest.fn<typeof fetch>().mockImplementation(async () => reply(issuerDoc));
    await expect(new TenantResolver().toTenantId(' CONTOSO.ONMICROSOFT.COM ', fetcher)).resolves.toBe(GUID);
    expect(fetcher).toHaveBeenCalledWith('https://login.microsoftonline.com/contoso.onmicrosoft.com/v2.0/.well-known/openid-configuration',
      expect.objectContaining({ redirect: 'error', signal: expect.any(AbortSignal) }));
  });

  it('refuses a chunked oversized document before retaining its complete body', async () => {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new Uint8Array(32_768)); controller.enqueue(new Uint8Array(32_769)); },
      cancel() { cancelled = true; },
    });
    const fetcher = (async () => new Response(stream)) as typeof fetch;
    await expect(new TenantResolver().toTenantId('contoso.onmicrosoft.com', fetcher)).resolves.toBeNull();
    expect(cancelled).toBe(true);
  });

  it('caps domain entries and re-resolves an evicted mapping', async () => {
    const resolver = new TenantResolver();
    const fetcher = jest.fn<typeof fetch>().mockImplementation(async () => reply(issuerDoc));
    for (let i = 0; i < 1001; i++) await resolver.toTenantId(`directory-${i}.example`, fetcher);
    expect((resolver as unknown as { cache: Map<string, unknown> }).cache.size).toBe(1000);
    await resolver.toTenantId('directory-0.example', fetcher);
    expect(fetcher).toHaveBeenCalledTimes(1002);
  });
});
