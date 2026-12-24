import { describe, expect, it, jest } from '@jest/globals';
import { ARM_HOST, continuationLink, permissionPage, readDenyAssignments } from './azure-inventory';

/**
 * THE READ ITSELF, exercised — the test that did not exist when a reviewer found the paging over-grant.
 *
 * The rule every case here pins: a partial or failed read must NEVER present itself as "Azure returned no denies",
 * because that is what the resolver reads as `Allowed`. Only a COMPLETE list is `read`.
 */
const SCOPE = '/subscriptions/sub-1';
// A syntactically valid JWT whose payload carries an `oid`. Not signed — it is read for identification only.
const TOKEN = `x.${Buffer.from(JSON.stringify({ oid: 'me-oid' })).toString('base64url')}.y`;

const ok = (body: unknown): Response => ({ ok: true, status: 200, json: async () => body } as unknown as Response);
const status = (code: number): Response => ({ ok: false, status: code, json: async () => ({}) } as unknown as Response);

/**
 * The transport is the REAL global `fetch`, stubbed (round 17). `armFetch` no longer takes a transport parameter,
 * because a caller-supplied one could ignore the validated destination — so these tests drive the actual dispatch
 * path rather than a substitute for it.
 */
const realFetch = globalThis.fetch;
const stub = <T extends (...a: never[]) => unknown>(f: T): T => {
  globalThis.fetch = f as unknown as typeof fetch;
  return f;
};
afterEach(() => { globalThis.fetch = realFetch; });

const deny = { properties: { scope: SCOPE, permissions: [{ actions: ['*'] }], principals: [{ id: 'me-oid' }] } };

describe('readDenyAssignments — a complete list, or an honest "unavailable"', () => {
  it('a single complete page is a real read, and carries the principal oid', async () => {
    stub(jest.fn(async () => ok({ value: [deny] })));
    const out = await readDenyAssignments(SCOPE, TOKEN);
    // Narrow rather than cast: the union is the point of the type, and asserting across it would defeat it.
    expect(out?.status).toBe('read');
    if (out?.status !== 'read') throw new Error('unreachable — the assertion above already failed');
    expect(out).toMatchObject({ scope: SCOPE, principalObjectId: 'me-oid', principalGroupIds: null });
    expect(out.assignments).toHaveLength(1);
  });

  it('an EMPTY complete page is a real read — "Azure returned none" is a legitimate answer', async () => {
    stub(jest.fn(async () => ok({ value: [] })));
    expect(await readDenyAssignments(SCOPE, TOKEN)).toMatchObject({ status: 'read' });
  });

  it('FOLLOWS nextLink — the reviewer\'s reproduction: page 1 empty, the deny on page 2', async () => {
    // Stopping at page one classified this as "no denies" and answered Allowed. That is the whole finding.
    const pages: Response[] = [ok({ value: [], nextLink: 'https://management.azure.com/page2' }), ok({ value: [deny] })];
    const f = stub(jest.fn(async () => pages.shift()!));
    const out = await readDenyAssignments(SCOPE, TOKEN);
    expect(out?.status).toBe('read');
    if (out?.status !== 'read') throw new Error('unreachable — the assertion above already failed');
    expect(out.assignments).toHaveLength(1);
    expect(f).toHaveBeenCalledTimes(2);
  });

  it('a FAILED continuation is unavailable, never a partial list', async () => {
    const pages: Response[] = [ok({ value: [], nextLink: 'https://management.azure.com/page2' }), status(503)];
    stub(jest.fn(async () => pages.shift()!));
    expect(await readDenyAssignments(SCOPE, TOKEN)).toEqual({ status: 'unavailable' });
  });

  it('an unreadable continuation body is unavailable too', async () => {
    const pages: Response[] = [ok({ value: [], nextLink: 'https://management.azure.com/page2' }), ok({ value: null })];
    stub(jest.fn(async () => pages.shift()!));
    expect(await readDenyAssignments(SCOPE, TOKEN)).toEqual({ status: 'unavailable' });
  });

  it('a list that never stops paging is unavailable — a bound that silently truncated would be an over-grant', async () => {
    stub(jest.fn(async () => ok({ value: [], nextLink: 'https://management.azure.com/next' })));
    expect(await readDenyAssignments(SCOPE, TOKEN)).toEqual({ status: 'unavailable' });
  });

  it.each([[401], [403], [429], [500], [404]])('HTTP %i is unavailable', async (code) => {
    stub(jest.fn(async () => status(code)));
    expect(await readDenyAssignments(SCOPE, TOKEN)).toEqual({ status: 'unavailable' });
  });

  it.each([
    ['value: null', { value: null }],
    ['value missing', {}],
    ['value not an array', { value: 'nope' }],
    ['body not an object', 'nope'],
  ])('a 200 with %s is unavailable, NOT an empty list', async (_label, body) => {
    stub(jest.fn(async () => ok(body)));
    expect(await readDenyAssignments(SCOPE, TOKEN)).toEqual({ status: 'unavailable' });
  });

  it('a transport throw or timeout is unavailable', async () => {
    stub(jest.fn(async () => { throw new Error('ECONNRESET'); }));
    expect(await readDenyAssignments(SCOPE, TOKEN)).toEqual({ status: 'unavailable' });
    stub(jest.fn(async () => { const e = new Error('x'); e.name = 'TimeoutError'; throw e; }));
    expect(await readDenyAssignments(SCOPE, TOKEN)).toEqual({ status: 'unavailable' });
  });

  it('a malformed token yields a null principal — a covering deny then becomes uncertain, not inapplicable', async () => {
    stub(jest.fn(async () => ok({ value: [] })));
    expect(await readDenyAssignments(SCOPE, 'not-a-jwt')).toMatchObject({ principalObjectId: null });
  });

  it('asks for the scope it was given, and sends the token', async () => {
    const f = stub(jest.fn(async () => ok({ value: [] })));
    await readDenyAssignments(SCOPE, TOKEN);
    const [url, init] = (f as unknown as jest.Mock).mock.calls[0] as [string, RequestInit];
    expect(url).toContain(`${SCOPE}/providers/Microsoft.Authorization/denyAssignments`);
    // The header is attached by `armFetch` now, so it arrives as a `Headers` instance rather than a plain object.
    // The assertion is the same fact: this request carries the caller's token.
    expect(new Headers(init.headers as never).get('authorization')).toBe(`Bearer ${TOKEN}`);
  });
});

/**
 * Round-6 finding, and the THIRD appearance of one shape: a falsy malformed value read as "absent".
 * It was `condition: 0` in the module last week and `nextLink: 0` here. A continuation link is absent or a
 * non-empty string; anything else means we cannot tell whether the list was complete.
 */
describe('readDenyAssignments — a malformed nextLink cannot make a page look complete', () => {
  const ok2 = (body: unknown): Response => ({ ok: true, status: 200, json: async () => body } as unknown as Response);

  it.each([[0], [false], [''], ['   '], [{}], [42], [[]]])(
    'nextLink of %p is unavailable, never a "complete" empty list',
    async (bad) => {
      stub(jest.fn(async () => ok2({ value: [], nextLink: bad })));
      expect(await readDenyAssignments(SCOPE, TOKEN)).toEqual({ status: 'unavailable' });
    },
  );

  it('a genuinely absent nextLink still means complete — the fix must not make every page unreadable', async () => {
    stub(jest.fn(async () => ok2({ value: [] })));
    expect(await readDenyAssignments(SCOPE, TOKEN)).toMatchObject({ status: 'read' });
    stub(jest.fn(async () => ok2({ value: [], nextLink: null })));
    expect(await readDenyAssignments(SCOPE, TOKEN)).toMatchObject({ status: 'read' });
  });

  it('a malformed nextLink on a CONTINUATION page is caught too, not just the first', async () => {
    const pages: Response[] = [
      ok2({ value: [], nextLink: 'https://management.azure.com/page2' }),
      ok2({ value: [], nextLink: 0 }),
    ];
    stub(jest.fn(async () => pages.shift()!));
    expect(await readDenyAssignments(SCOPE, TOKEN)).toEqual({ status: 'unavailable' });
  });
});

/**
 * Round-7 finding, and the mirror of the deny reader's own guard: exhausting the page bound leaves an INCOMPLETE
 * list, and on the permissions path an incomplete list reads as "the grant is absent" — a false denial.
 *
 * `continuationLink` is the shared rule both readers use, so it is tested here as the one place that decides
 * whether a page was the last.
 */
describe('continuationLink — the single rule both paged readers share', () => {
  it('absent means complete', () => {
    expect(continuationLink(undefined)).toBeNull();
    expect(continuationLink(null)).toBeNull();
  });

  it('a non-empty string is a link', () => {
    expect(continuationLink('https://management.azure.com/next')).toBe('https://management.azure.com/next');
  });

  it.each([[0], [false], [''], ['  '], [{}], [42], [[]], [true]])(
    'a %p is UNREADABLE — it must never be mistaken for "no more pages"',
    (bad) => { expect(() => continuationLink(bad)).toThrow(/unreadable nextLink/i); },
  );
});

/**
 * Round-8 finding: `Array.isArray(value)` says only that the CONTAINER is a list. `{ value: ["unreadable"] }` passed
 * it, the matcher saw an entry with no `actions`, and that read as "the grant is absent" — a confident, false
 * `NotAllowed`. On this path the harm is the opposite of the deny reader's: a false denial, not an over-grant.
 */
describe('permissionPage — a malformed page is unreadable, not empty-handed', () => {
  it('accepts a well-formed page', () => {
    const page = [{ actions: ['Microsoft.Compute/*'], notActions: [] }, { dataActions: ['x/y'] }, {}];
    expect(permissionPage(page)).toHaveLength(3);
  });

  it.each([['a string element', ['unreadable']], ['a number element', [42]], ['a null element', [null]], ['a nested array', [[]]]])(
    'rejects %s rather than treating it as a grantless row',
    (_label, page) => { expect(() => permissionPage(page)).toThrow(/unreadable entry/i); },
  );

  it.each([
    ['actions not an array', [{ actions: 'nope' }]],
    ['actions holding a non-string', [{ actions: [42] }]],
    ['notActions holding a non-string', [{ actions: ['x'], notActions: [null] }]],
    ['dataActions not an array', [{ dataActions: 7 }]],
  ])('rejects %s — the matcher would otherwise throw or mis-read it', (_label, page) => {
    expect(() => permissionPage(page as unknown[])).toThrow(/unreadable/i);
  });

  it.each([[null], [undefined], ['nope'], [42], [{}]])('rejects a non-array container (%p)', (v) => {
    expect(() => permissionPage(v)).toThrow(/no readable value array/i);
  });

  it('an EMPTY page is legitimate — Azure can genuinely return no sets on a page', () => {
    expect(permissionPage([])).toEqual([]);
  });
});


/**
 * ROUND 9 — the finding that mattered most, and it is a CREDENTIAL LEAK rather than a correctness nit.
 *
 * Both readers follow `nextLink` with the customer's ARM bearer token in the Authorization header. While any
 * non-empty string was accepted, a response body could name ANY host and we would send that token to it. The
 * reviewer reproduced it with `https://evil.example/page2`: the read completed, answered confidently, and the token
 * left for a third party.
 *
 * §5.1 says input is hostile until proven otherwise — and a URL arriving INSIDE a trusted response is still input.
 * These are §5.5 negative tests: each asserts the refusal, so the leak cannot come back quietly.
 */
describe('continuationLink — a page link points INTO ARM, never out of it', () => {
  it('accepts an ARM https link and returns it', () => {
    expect(continuationLink(`https://${ARM_HOST}/subscriptions/x/page2`)).toBe(`https://${ARM_HOST}/subscriptions/x/page2`);
  });

  it('REFUSES an off-host link — the reviewer\'s exact reproduction', () => {
    expect(() => continuationLink('https://evil.example/page2')).toThrow(/refused: the destination is not ARM/i);
  });

  it.each([
    ['a look-alike suffix host', 'https://management.azure.com.evil.example/page2'],
    ['a look-alike prefix host', 'https://evil-management.azure.com/page2'],
    ['a subdomain of the attacker', 'https://management.azure.com.attacker.co/page2'],
  ])('refuses %s — a startsWith check would have waved it through', (_l, url) => {
    expect(() => continuationLink(url)).toThrow(/refused: the destination is not ARM/i);
  });

  it('refuses USERINFO that makes the real host look like ARM', () => {
    // `https://management.azure.com@evil.example/` has hostname evil.example — the classic reading trap.
    expect(() => continuationLink(`https://${ARM_HOST}@evil.example/page2`)).toThrow(/credentials|off ARM/i);
  });

  it('refuses a non-HTTPS scheme, so the token can never cross the wire in clear', () => {
    expect(() => continuationLink(`http://${ARM_HOST}/page2`)).toThrow(/not HTTPS/i);
  });

  it.each([['file:///etc/passwd'], ['ftp://management.azure.com/x'], ['javascript:alert(1)']])(
    'refuses the scheme in %p', (url) => { expect(() => continuationLink(url)).toThrow(); },
  );

  it('refuses a protocol-relative or relative link — neither names an origin we verified', () => {
    expect(() => continuationLink('//evil.example/page2')).toThrow(/not a URL/i);
    expect(() => continuationLink('/subscriptions/x/page2')).toThrow(/not a URL/i);
  });

  it('a port on the right host is still the right host, but a wrong host with ARM in the path is not', () => {
    expect(continuationLink(`https://${ARM_HOST}:443/page2`)).toContain(ARM_HOST);
    expect(() => continuationLink(`https://evil.example/${ARM_HOST}/page2`)).toThrow(/refused: the destination is not ARM/i);
  });

  it('is case-insensitive about the host, because DNS is', () => {
    expect(continuationLink(`https://MANAGEMENT.AZURE.COM/page2`)).toContain('management.azure.com');
  });
});

describe('readDenyAssignments — an off-host continuation is unavailable, and the token is NOT sent to it', () => {
  const ok3 = (body: unknown): Response => ({ ok: true, status: 200, json: async () => body } as unknown as Response);

  it('refuses to follow the attacker page, and never calls it', async () => {
    const calls: string[] = [];
    stub(jest.fn(async (url: unknown) => {
      calls.push(String(url));
      return ok3({ value: [], nextLink: 'https://evil.example/page2' });
    }));
    expect(await readDenyAssignments(SCOPE, TOKEN)).toEqual({ status: 'unavailable' });
    /**
     * The load-bearing assertion is WHERE the calls went, not how many. Since 2026-08-30 a failed read is retried
     * unfiltered, so there are two — both to ARM. Pinning the count instead would fail on a behaviour change while
     * proving nothing about the token's destination, which is the property this test exists for.
     */
    expect(calls.every((c) => c.startsWith(`https://${ARM_HOST}/`))).toBe(true);
    expect(calls.some((c) => c.includes('evil.example'))).toBe(false);
  });
});

describe('the group closure is answered by AZURE, or not answered at all (2026-08-30)', () => {
  /**
   * Until now every group-targeted deny read `uncertain`, because this identity's transitive group membership needs
   * a Microsoft Graph permission the product deliberately does not ask a customer for. ARM's own
   * `$filter=assignedTo('{oid}')` answers it — the assignments where the principal is the target OR is in a group
   * that is the target. The question is answered by Azure, about Azure.
   */
  it('ASKS Azure to resolve membership, and says so in the result', async () => {
    const calls: string[] = [];
    stub(jest.fn(async (u: string) => { calls.push(u); return ok({ value: [deny] }); }));
    const out = await readDenyAssignments(SCOPE, TOKEN);
    expect(calls[0]).toContain("assignedTo('me-oid')");
    expect(out).toMatchObject({ status: 'read', principalResolvedByAzure: true });
  });

  it('FALLS BACK to the unfiltered read when the filter is refused — and then claims nothing', async () => {
    /**
     * The fallback is what makes trying the filter safe: on any failure the answer is exactly what it was before,
     * so this is an improvement or a no-op, never a regression. `principalResolvedByAzure` must be ABSENT here —
     * carrying it over would assert Azure answered a question it just refused.
     */
    const calls: string[] = [];
    stub(jest.fn(async (u: string) => {
      calls.push(u);
      return u.includes('assignedTo') ? status(400) : ok({ value: [deny] });
    }));
    const out = await readDenyAssignments(SCOPE, TOKEN);
    expect(calls).toHaveLength(2);
    expect(calls[1]).not.toContain('assignedTo');
    expect(out).toMatchObject({ status: 'read', principalGroupIds: null });
    expect((out as { principalResolvedByAzure?: boolean }).principalResolvedByAzure).toBeUndefined();
  });

  it('BOTH reads failing is still unavailable — a fallback that also fails is not an empty list', async () => {
    stub(jest.fn(async () => status(500)));
    expect(await readDenyAssignments(SCOPE, TOKEN)).toEqual({ status: 'unavailable' });
  });

  it('an unreadable token skips the filter entirely rather than sending a broken one', async () => {
    // No `oid` means no principal to filter on. Asking Azure to resolve membership for nobody is not a question.
    const calls: string[] = [];
    stub(jest.fn(async (u: string) => { calls.push(u); return ok({ value: [] }); }));
    const out = await readDenyAssignments(SCOPE, 'not.a.jwt');
    expect(calls).toHaveLength(1);
    expect(calls[0]).not.toContain('assignedTo');
    expect(out).toMatchObject({ status: 'read', principalObjectId: null });
  });

  it('the filtered path still PAGES — a filter that loses page two loses a deny', async () => {
    const pages = [ok({ value: [], nextLink: `https://${ARM_HOST}/page2` }), ok({ value: [deny] })];
    stub(jest.fn(async () => pages.shift()!));
    const out = await readDenyAssignments(SCOPE, TOKEN);
    expect(out?.status).toBe('read');
    if (out?.status !== 'read') throw new Error('unreachable');
    expect(out.assignments).toHaveLength(1);
  });
});
