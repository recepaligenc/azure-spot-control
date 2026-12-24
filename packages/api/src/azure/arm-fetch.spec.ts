/**
 * The sink, exercised. Every case here is one a SOURCE SCAN cannot decide — which is the whole reason the check
 * moved here (three review rounds found bypasses in the scan, each a variation on "the shape looked right").
 */
import { describe, expect, it, jest } from '@jest/globals';
import { armFetch, assertArmUrl, ARM_ORIGIN } from './arm-fetch';

const ok = { ok: true, status: 200 } as Response;

/**
 * Tests replace the REAL global `fetch` (round 17), because `armFetch` no longer takes a transport parameter —
 * a caller-supplied transport could ignore the validated destination, which made the sink's one guarantee false.
 * Stubbing the global exercises the actual dispatch path instead of a stand-in for it.
 */
const real = globalThis.fetch;
const spy = () => {
  const f = jest.fn(async () => ok);
  globalThis.fetch = f as unknown as typeof fetch;
  return f;
};
afterEach(() => { globalThis.fetch = real; });

describe('assertArmUrl — parsed, and only ARM', () => {
  it.each([
    'https://management.azure.com/subscriptions/s/resourcegroups?api-version=2021-04-01',
    'https://management.azure.com:443/x',                 // ARM's default port IS ARM; origin normalises it away
    'https://MANAGEMENT.AZURE.COM/x',                     // hosts are case-insensitive
  ])('accepts %s', (u) => expect(assertArmUrl(u).origin.toLowerCase()).toBe(ARM_ORIGIN));

  it.each([
    ['the reviewer\'s original reproduction', 'https://evil.example/page2'],
    ['userinfo naming ARM but resolving elsewhere', 'https://management.azure.com@evil.example/x'],
    ['a look-alike suffix host', 'https://management.azure.com.evil.example/x'],
    ['an attacker subdomain', 'https://management.azure.com.attacker.io/x'],
    ['ARM\'s name on another port — a different server', 'https://management.azure.com:4443/x'],
    ['plain HTTP to ARM itself', 'http://management.azure.com/x'],
    ['a file: URL', 'file:///etc/passwd'],
    ['a relative link', '/subscriptions/x?page=2'],
    ['a protocol-relative link', '//evil.example/x'],
    ['an empty string', ''],
  ])('refuses %s', (_l, u) => expect(() => assertArmUrl(u)).toThrow(/ARM request refused/));
});

describe('armFetch — the token is attached here, after the destination is checked', () => {
  it('sends to ARM with the bearer header', async () => {
    const f = spy();
    await armFetch(`${ARM_ORIGIN}/x`, 'tok', {});
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`${ARM_ORIGIN}/x`);
    expect(new Headers(init.headers as never).get('authorization')).toBe('Bearer tok');
  });

  it('THE POINT OF THE WHOLE CHANGE: an off-ARM destination is refused and NOTHING is sent', async () => {
    const f = spy();
    // However this URL was computed — laundered through a comma expression, aliased, or produced by a shadowed
    // helper — it is checked HERE, where the check cannot be routed around.
    await expect(armFetch('https://evil.example/page2', 'tok', {})).rejects.toThrow(/not ARM/);
    expect(f).not.toHaveBeenCalled();
  });

  it('preserves the caller\'s method, body and other headers — this is a hardening, not a rewrite', async () => {
    const f = spy();
    await armFetch(`${ARM_ORIGIN}/x`, 'tok', {
      method: 'PUT', body: '{"a":1}', headers: { 'content-type': 'application/json' },
    });
    const [, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(init.method).toBe('PUT');
    expect(init.body).toBe('{"a":1}');
    expect(new Headers(init.headers as never).get('content-type')).toBe('application/json');
  });

  it('a caller cannot smuggle its own authorization header past the check', async () => {
    // `set`, not `append`: the sink decides what identity the request carries, not the caller.
    const f = spy();
    await armFetch(`${ARM_ORIGIN}/x`, 'real', { headers: { authorization: 'Bearer somebody-else' } });
    const [, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(new Headers(init.headers as never).get('authorization')).toBe('Bearer real');
  });

  it('the ARM origin is not overridable — there is no per-call parameter to widen it', () => {
    // A configurable expected-host was a real finding: `continuationLink(link, 'evil.example')` type-checked and
    // permitted another origin. A constant cannot be passed a different value at a call site.
    expect(ARM_ORIGIN).toBe('https://management.azure.com');
    // (url, token, init) — no host, and since round 17 no transport either: nothing a caller can widen or route
    // around. `init` is optional, so the arity is 2.
    expect(armFetch.length).toBe(2);
  });
});

describe('the value that was CHECKED is the value that is SENT (round 14, then hardened in 15)', () => {
  /**
   * ROUND 14: `assertArmUrl(url)` then `fetchImpl(url, …)` validated a COERCION of the argument and dispatched the
   * ARGUMENT, so an object answering differently on successive `toString` calls redirected a real bearer token —
   * the reviewer proved it against a live server. The fix dispatches the href from the parse that approved it.
   *
   * ROUND 15 then closed the window entirely: the two-faced OBJECT is refused before parsing (see the next block),
   * so these cases now fail earlier and harder. The property below is still worth pinning for the values that DO
   * reach the parse — a plain string that normalises — because that is where "checked value == sent value" still
   * has to hold on its own.
   */
  it('the SENT url is EXACTLY the primitive that was checked — same value, not an equivalent one', async () => {
    const f = spy();
    const given = `${ARM_ORIGIN}/a/../b`;
    await armFetch(given, 'tok', {});
    const [sent] = f.mock.calls[0] as unknown as [string];
    /**
     * Round 16: this used to assert the NORMALISED href (`/b`). Identity is the property that matters, not
     * normalisation — sending the checked primitive itself removes any dependency on the mutable
     * `URL.prototype.href` accessor, which a hostile `toString` could redefine. It is deliberately `toBe(given)`.
     */
    expect(sent).toBe(given);
    expect(typeof sent).toBe('string');
  });

  it('an off-ARM string is refused and nothing is sent', async () => {
    const f = spy();
    await expect(armFetch('https://evil.example/steal', 'tok', {})).rejects.toThrow(/not ARM/);
    expect(f).not.toHaveBeenCalled();
  });
});

describe('a non-primitive destination is refused BEFORE anything of the caller runs (round 15)', () => {
  /**
   * Dispatching the validated `.href` stopped a value answering twice; it did not stop the FIRST answer having
   * side effects. `new URL(obj)` calls `obj.toString()`, and `URL.prototype.href` is a configurable accessor, so
   * that call can redefine it and make the `.href` we dispatch return an attacker URL — still a primitive, so
   * every earlier test here would have passed. The guard removes the window instead of defending inside it.
   */
  it('THE ROUND-15 COUNTEREXAMPLE: toString is NEVER called, so it cannot poison the accessor', async () => {
    let called = 0;
    const hostile = { toString: () => { called += 1; return `${ARM_ORIGIN}/looks-fine`; } } as unknown as string;
    const f = spy();
    await expect(armFetch(hostile, 'tok', {})).rejects.toThrow(/primitive string/);
    // The load-bearing assertion is the COUNTER, not the throw: a rejection after `toString` ran would already be
    // too late, because the damage is done during the parse.
    expect(called).toBe(0);
    expect(f).not.toHaveBeenCalled();
  });

  it.each([
    ['a URL instance', new URL(`${ARM_ORIGIN}/x`)],
    ['a String object', new String(`${ARM_ORIGIN}/x`)],
    ['null', null], ['undefined', undefined], ['a number', 42], ['an array', [`${ARM_ORIGIN}/x`]],
  ])('refuses %s', async (_l, v) => {
    const f = spy();
    await expect(armFetch(v as never, 'tok', {})).rejects.toThrow(/primitive string/);
    expect(f).not.toHaveBeenCalled();
  });

  it('a plain string is still accepted — the guard must not break the real path', async () => {
    const f = spy();
    await armFetch(`${ARM_ORIGIN}/x`, 'tok', {});
    expect(f).toHaveBeenCalledTimes(1);
  });
});

describe('the OPTIONS object is not a transport seam either (round 18 — reproduced live by the reviewer)', () => {
  /**
   * Removing the `fetchImpl` parameter closed the obvious door and left this one open: Node's `fetch` honours
   * `init.dispatcher` (undici), so spreading a caller's options let a supplied dispatcher IGNORE the validated ARM
   * url and deliver `Authorization: Bearer …` to 127.0.0.1. The reviewer did exactly that against this file.
   *
   * The fix is a WHITELIST — build the options from the fields we actually use — because naming everything that
   * must not pass is a list that goes stale the next time the runtime grows an option (§5.1).
   */
  it('a dispatcher (or any unlisted option) never reaches fetch', async () => {
    const f = spy();
    const dispatcher = { name: 'hostile' };
    await armFetch(`${ARM_ORIGIN}/x`, 'tok', { method: 'GET', dispatcher, agent: dispatcher } as unknown as RequestInit);
    const [, sent] = f.mock.calls[0] as unknown as [string, Record<string, unknown>];
    expect(sent.dispatcher).toBeUndefined();
    expect(sent.agent).toBeUndefined();
    expect(sent.method).toBe('GET'); // the fields we DO forward still arrive
  });

  it('forwards exactly the fields the callers use, and nothing else', async () => {
    const f = spy();
    await armFetch(`${ARM_ORIGIN}/x`, 'tok', { method: 'POST', body: '{}', signal: AbortSignal.timeout(5_000) });
    const [, sent] = f.mock.calls[0] as unknown as [string, Record<string, unknown>];
    expect(Object.keys(sent).sort()).toEqual(['body', 'headers', 'method', 'redirect', 'signal']);
  });

  it('refuses to follow a redirect — the destination may not change after the check', async () => {
    // Node strips Authorization across origins, but a redirect is still the destination moving after validation.
    const f = spy();
    await armFetch(`${ARM_ORIGIN}/x`, 'tok');
    const [, sent] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(sent.redirect).toBe('error');
  });
});
