/**
 * §5.5 — the THIRD token-bearing paging path, found by review round 10 (2026-08-29).
 *
 * WHAT THIS LOCKS OUT. `listAllResourceGroups` follows `nextLink` while sending the customer's ARM bearer token in
 * the Authorization header. It assigned `body.nextLink` straight to the loop variable, so an ARM response — or
 * anything able to shape one — carrying `nextLink: "https://evil.example/page2"` made the reader POST that customer's
 * live Azure credential to a third party. Same class as round 9, one function further down the same file.
 *
 * AND THE PROCESS FINDING, recorded because it is the more useful half: round 9 named two readers, I fixed the two
 * readers, and the sweep that should have found this one never ran. A finding is a defect SHAPE; closing it means
 * searching for every instance of the shape, and my closure evidence claimed a sweep that was really a re-read of
 * the two sites already named.
 */
import { describe, expect, it, jest } from '@jest/globals';

const getToken = jest.fn(async () => ({ token: 'arm-bearer-token', expiresOnTimestamp: Date.now() + 3_600_000 }));
jest.mock('../../azure/azure-credential', () => ({
  ARM_SCOPE: 'https://management.azure.com/.default',
  credentialFor: () => ({ getToken }),
}));

// A plain import is correct here: `jest.mock` above is hoisted above the imports, so the credential module is
// already replaced by the time this binding resolves. The earlier `require` was working around a problem that
// does not exist.
import { AzureInventory } from './azure-inventory';

const SUB = '11111111-1111-1111-1111-111111111111';
const ACCT = { provider: 'azure', accountScopeId: SUB, orgScopeId: 'org-1', accountRecordId: 'a-1', azureTenantId: 't', azureSpClientId: 'sp' } as const;

const page = (names: string[], nextLink?: unknown): Response =>
  ({ ok: true, status: 200, json: async () => ({ value: names.map((name) => ({ name })), ...(nextLink === undefined ? {} : { nextLink }) }) } as unknown as Response);

/** Records every URL the reader actually requests, so "it never contacted the attacker" is measured, not argued. */
function harness(pages: Response[]) {
  const calls: string[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: unknown) => {
    calls.push(typeof input === 'string' ? input : String((input as { url?: string })?.url ?? input));
    const next = pages.shift();
    if (!next) throw new Error('the reader made MORE requests than the test supplied — it followed something it should not have');
    return next;
  }) as typeof fetch;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const inv = new AzureInventory({ listManagedVmRefsWithTags: async () => [] } as any);
  return { calls, restore: () => { globalThis.fetch = real; }, run: () => inv.listAllResourceGroups(ACCT as never) };
}

describe('listAllResourceGroups — a continuation link may only ever point at ARM', () => {
  it('the ROUND-10 REPRODUCTION: an off-ARM nextLink throws, and the attacker host is NEVER contacted', async () => {
    const h = harness([page(['rg-a'], 'https://evil.example/page2')]);
    try {
      await expect(h.run()).rejects.toThrow(/refused: the destination is not ARM/);
      // The load-bearing assertion. Throwing afterwards would be no defence if the request had already left.
      expect(h.calls.some((c) => c.includes('evil.example'))).toBe(false);
      expect(h.calls).toHaveLength(1);
    } finally { h.restore(); }
  });

  it('still PAGES normally against a real ARM link — the pin must not break the feature it guards', async () => {
    const h = harness([page(['rg-a'], `https://management.azure.com/subscriptions/${SUB}/resourcegroups?$skipToken=x`), page(['rg-b'])]);
    try {
      await expect(h.run()).resolves.toEqual(['rg-a', 'rg-b']);
      expect(h.calls).toHaveLength(2);
    } finally { h.restore(); }
  });

  it('ARM\'s DEFAULT port is ARM — :443 normalises away rather than being special-cased', async () => {
    const h = harness([page(['rg-a'], `https://management.azure.com:443/subscriptions/${SUB}/resourcegroups?p=2`), page(['rg-b'])]);
    try {
      await expect(h.run()).resolves.toEqual(['rg-a', 'rg-b']);
      expect(h.calls).toHaveLength(2);
    } finally { h.restore(); }
  });

  it('an ABSENT nextLink ends the walk — the ordinary single-page case', async () => {
    const h = harness([page(['rg-a', 'rg-b'])]);
    try {
      await expect(h.run()).resolves.toEqual(['rg-a', 'rg-b']);
      expect(h.calls).toHaveLength(1);
    } finally { h.restore(); }
  });

  it.each([
    ['a look-alike suffix host', 'https://management.azure.com.evil.example/p'],
    ['an attacker subdomain', 'https://management.azure.com.attacker.io/p'],
    ['userinfo pointing the real host elsewhere', 'https://management.azure.com@evil.example/p'],
    ['plain HTTP to ARM itself', 'http://management.azure.com/p'],
    ['a file: link', 'file:///etc/passwd'],
    ['a relative link', '/subscriptions/x/resourcegroups?page=2'],
    ['a protocol-relative link', '//evil.example/p'],
    ['an EMPTY string — unreadable, NOT "no more pages"', ''],
    ['a numeric 0 — the falsy-means-absent trap', 0],
    // Round 11: an ARM-NAMED host on a port nothing here talks to is a different server. Pinning the hostname alone
    // let this through, which is why the check compares the ORIGIN.
    ['an alternate port on ARM\'s own hostname', 'https://management.azure.com:4443/page2'],
    ['a high port on ARM\'s own hostname', 'https://management.azure.com:8443/page2'],
  ])('refuses %s without issuing a second request', async (_label, link) => {
    const h = harness([page(['rg-a'], link)]);
    try {
      await expect(h.run()).rejects.toThrow();
      expect(h.calls).toHaveLength(1);
    } finally { h.restore(); }
  });
});
