import { afterEach, describe, expect, it } from '@jest/globals';
import { AzureResourceProviders, ProviderReadError, retryAfterMs } from './provider-registration';
import type { TrustedOrgScope } from '../org/trusted-org-scope';

/**
 * THE ADAPTER'S CATEGORISATION, tested directly.
 *
 * A reviewer found two miscategorisations here — a token failure reported as `forbidden` (which tells the operator
 * to grant Reader, wrong advice for an expired secret) and a 429 reported as a generic failure (so Azure's own
 * backoff was ignored) — and named exactly why they had survived: every existing test threw an ALREADY-categorised
 * error at the service, so nothing ever exercised the code that assigns the category. This suite is that gap closed.
 */
const scope = { orgId: 'o1', origin: 'request-context' } as unknown as TrustedOrgScope;
const account = { _id: 'acc1', subscriptionId: 'sub-1', azureTenantId: 't', source: 'sp-secret' } as never;

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

const adapterWith = (opts: { token?: () => Promise<string>; }) =>
  new AzureResourceProviders(
    { getManagementToken: opts.token ?? (async () => 'tok') } as never,
    { toAccountRef: async () => ({ subscriptionId: 'sub-1' }) } as never,
  );

const respond = (status: number, body: unknown = {}, headers: Record<string, string> = {}) => {
  globalThis.fetch = (async () => ({
    status,
    ok: status >= 200 && status < 300,
    headers: { get: (n: string) => headers[n.toLowerCase()] ?? null },
    json: async () => body,
  })) as never;
};

const read = (a: AzureResourceProviders) =>
  a.read({ scope, account, namespace: 'Microsoft.EventGrid', signal: AbortSignal.timeout(1_000) });

async function categoryOf(p: Promise<unknown>): Promise<string> {
  const e: unknown = await p.then(() => null, (x: unknown) => x);
  expect(e).toBeInstanceOf(ProviderReadError);
  return (e as ProviderReadError).category;
}

describe('AzureResourceProviders — every failure gets the RIGHT category', () => {
  it('a token that cannot be obtained is credential-failed, NOT forbidden', async () => {
    // The distinction the review caught: ARM refused nothing here — we never got far enough to ask it, so telling
    // the operator to grant Reader would send them to fix the wrong thing.
    const a = adapterWith({ token: async () => { throw new Error('client secret has expired'); } });
    expect(await categoryOf(read(a))).toBe('credential-failed');
  });

  it('a token acquisition that TIMES OUT is a timeout, not a credential problem', async () => {
    const a = adapterWith({ token: async () => { const e = new Error('x'); e.name = 'TimeoutError'; throw e; } });
    expect(await categoryOf(read(a))).toBe('timeout');
  });

  it.each([[401], [403]])('HTTP %i from ARM is forbidden — this one really is a grant problem', async (status) => {
    respond(status);
    expect(await categoryOf(read(adapterWith({})))).toBe('forbidden');
  });

  it('HTTP 429 is throttled, so the caller can back off instead of retrying straight into the wall', async () => {
    respond(429, {}, { 'retry-after': '30' });
    expect(await categoryOf(read(adapterWith({})))).toBe('throttled');
  });

  it.each([[500], [502], [503]])('HTTP %i is azure-unavailable', async (status) => {
    respond(status);
    expect(await categoryOf(read(adapterWith({})))).toBe('azure-unavailable');
  });

  it('any other non-OK status is request-failed', async () => {
    respond(404);
    expect(await categoryOf(read(adapterWith({})))).toBe('request-failed');
  });

  it('a 200 whose body is not JSON is unreadable-answer, never a silent empty reading', async () => {
    globalThis.fetch = (async () => ({
      status: 200, ok: true, headers: { get: () => null },
      json: async () => { throw new SyntaxError('Unexpected token <'); },
    })) as never;
    expect(await categoryOf(read(adapterWith({})))).toBe('unreadable-answer');
  });

  it('a transport failure is request-failed; an aborted one is a timeout', async () => {
    globalThis.fetch = (async () => { throw new Error('ECONNRESET'); }) as never;
    expect(await categoryOf(read(adapterWith({})))).toBe('request-failed');
    globalThis.fetch = (async () => { const e = new Error('aborted'); e.name = 'AbortError'; throw e; }) as never;
    expect(await categoryOf(read(adapterWith({})))).toBe('timeout');
  });

  it('refuses a namespace that could escape the URL path, before any call is made', async () => {
    let called = false;
    globalThis.fetch = (async () => { called = true; throw new Error('should not run'); }) as never;
    const a = adapterWith({});
    await expect(
      a.read({ scope, account, namespace: '../../evil', signal: AbortSignal.timeout(1_000) }),
    ).rejects.toBeInstanceOf(ProviderReadError);
    expect(called).toBe(false);
  });

  it('returns the parsed body on success', async () => {
    respond(200, { registrationState: 'Registered' });
    await expect(read(adapterWith({}))).resolves.toEqual({ registrationState: 'Registered' });
  });
});

describe('retryAfterMs — Azure decides how long, within a bound WE decide', () => {
  const h = (v: string | null) => ({ headers: { get: () => v } });
  it('reads seconds', () => expect(retryAfterMs(h('30'))).toBe(30_000));
  it('ignores an absent header', () => expect(retryAfterMs(h(null))).toBeUndefined());
  // The hostile rows: a header is attacker-adjacent input and an absurd value must not park the answer for hours.
  it.each([['', undefined], ['abc', undefined], ['0', undefined], ['-5', undefined], ['NaN', undefined]])(
    'ignores %p', (v, expected) => expect(retryAfterMs(h(v as string))).toBe(expected),
  );
  it('caps an absurd value at five minutes', () => expect(retryAfterMs(h('99999'))).toBe(300_000));
});
