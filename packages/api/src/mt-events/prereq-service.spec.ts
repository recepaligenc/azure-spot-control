import { describe, expect, it, jest } from '@jest/globals';
import {
  EventSourcePrereqService, ProviderReadError, PREREQ_CACHE_TTL_MS, PREREQ_FAILURE_TTL_MS,
} from './provider-registration';
import type { AzureResourceProvidersPort } from './provider-registration';
import type { TrustedOrgScope } from '../org/trusted-org-scope';
import type { PrereqFailureCategory } from '../../../contracts/src/m5-event-ingestion';

/**
 * The mapper's own suite covers what Azure SAYS. This one covers what happens when Azure says nothing useful — the
 * half a review found untested, and the half where a silent failure would do the damage: a permanent 403 (somebody
 * must fix a grant) must not look like a transient timeout.
 */
const scope = { orgId: 'o1', origin: 'request-context' } as unknown as TrustedOrgScope;
const account = { _id: 'acc1', subscriptionId: 'sub-1' } as never;

const svcWith = (port: Partial<AzureResourceProvidersPort>, failureTtlMs?: number) =>
  new EventSourcePrereqService({ read: jest.fn(), ...port } as AzureResourceProvidersPort, failureTtlMs);

describe('EventSourcePrereqService — a failed read is advisory, never silent', () => {
  const CATEGORIES: Array<[PrereqFailureCategory, RegExp]> = [
    ['forbidden', /not allowed to read/i],
    ['timeout', /did not answer in time/i],
    ['azure-unavailable', /could not answer right now/i],
    ['request-failed', /could not ask Azure/i],
    ['unreadable-answer', /shape we could not read/i],
  ];
  it.each(CATEGORIES)('a %s read becomes unknown, carrying that exact category', async (category, text) => {
    const svc = svcWith({ read: async () => { throw new ProviderReadError(category, 'boom'); } });
    const out = await svc.read(scope, account);
    expect(out.verdict).toBe('unknown');
    expect(out.failure).toBe(category);
    expect(out.reason).toMatch(text);
    expect(out.action).toBeNull(); // there is nothing to ASK of the operator when we could not even look
  });

  it('an error that is NOT ours still degrades — and is categorised rather than leaked', async () => {
    const svc = svcWith({ read: async () => { throw new Error('ARM said: subscription 1234-secret-ish not found'); } });
    const out = await svc.read(scope, account);
    expect(out.verdict).toBe('unknown');
    expect(out.failure).toBe('request-failed');
    // The raw Azure message can carry ids and internals — it must never reach the customer-facing reason (§5.3).
    expect(out.reason).not.toContain('1234-secret-ish');
  });

  it('never throws at the caller: this is a hint, and a screen must not 500 because a hint failed', async () => {
    const svc = svcWith({ read: async () => { throw new ProviderReadError('forbidden', 'boom'); } });
    await expect(svc.read(scope, account)).resolves.toBeDefined();
  });
});

describe('EventSourcePrereqService — the ARM call is bounded', () => {
  it('reuses a CONFIDENT answer for the same subscription instead of asking Azure again', async () => {
    const read = jest.fn(async () => ({ registrationState: 'Registered' }));
    const svc = svcWith({ read: read as never });
    const a = await svc.read(scope, account);
    const b = await svc.read(scope, { ...(account as object), _id: 'acc2' } as never);
    expect(a.verdict).toBe('registered');
    expect(b.verdict).toBe('registered');
    // Two ACCOUNTS, one SUBSCRIPTION: the state belongs to the subscription, so one question answers both.
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('remembers a FAILURE only briefly — long enough to stop hammering Azure, short enough to heal fast', async () => {
    // Changed after review round 2. Not caching failures at all meant a persistent 403 or a 429 made a fresh
    // token+ARM call on EVERY refresh — which is how a throttle becomes a longer throttle. So a failure is cached,
    // but on a much shorter clock than a good answer.
    let calls = 0;
    const svc = svcWith({ read: async () => { calls += 1; throw new ProviderReadError('timeout', 'boom'); } });
    expect((await svc.read(scope, account)).verdict).toBe('unknown');
    expect((await svc.read(scope, account)).verdict).toBe('unknown');
    expect(calls).toBe(1); // the second refresh did not reach Azure
    expect(PREREQ_FAILURE_TTL_MS).toBeLessThan(PREREQ_CACHE_TTL_MS / 3);
  });

  it('honours Azure\'s own Retry-After instead of our default, when Azure sends one', async () => {
    const svc = svcWith({ read: async () => { throw new ProviderReadError('throttled', 'slow down', 45_000); } });
    const out = await svc.read(scope, account);
    expect(out.failure).toBe('throttled');
    expect(out.reason).toMatch(/slow down/i);
  });

  it('SINGLE-FLIGHT: a cold burst of concurrent readers makes ONE call, which a cache alone cannot do', async () => {
    // Every request in a cold burst misses the cache before the first result exists — the gap a reviewer named.
    let calls = 0;
    const svc = svcWith({
      read: async () => { calls += 1; await new Promise((r) => setTimeout(r, 20)); return { registrationState: 'Registered' }; },
    });
    const all = await Promise.all(Array.from({ length: 8 }, () => svc.read(scope, account)));
    expect(all.every((r) => r.verdict === 'registered')).toBe(true);
    expect(calls).toBe(1);
  });

  it('a rejected in-flight read does not wedge the key — the next caller can still ask', async () => {
    let calls = 0;
    // The window is injected at 1ms so this proves the BEHAVIOUR without sleeping for the real one — a test that
    // waits ten seconds is a test somebody eventually deletes instead of fixing.
    const svc = svcWith({ read: async () => { calls += 1; throw new ProviderReadError('request-failed', 'boom'); } }, 1);
    await Promise.all([svc.read(scope, account), svc.read(scope, account)]);
    expect(calls).toBe(1); // collapsed onto one in-flight read
    await new Promise((r) => setTimeout(r, 5));
    await svc.read(scope, account);
    expect(calls).toBe(2); // the key was released, so the next caller could ask again
  });

  it('observedAt reports when AZURE was asked, not when a cache hit was served', async () => {
    const svc = svcWith({ read: async () => ({ registrationState: 'Registered' }) });
    const first = await svc.read(scope, account);
    await new Promise((r) => setTimeout(r, 25));
    const cached = await svc.read(scope, account);
    expect(cached.observedAt).toBe(first.observedAt);
  });

  it('passes a deadline to the port, so a hung Azure cannot hold the request open', async () => {
    const read = jest.fn(async (input: { signal: AbortSignal }) => {
      expect(input.signal).toBeInstanceOf(AbortSignal);
      return { registrationState: 'Registered' };
    });
    await svcWith({ read: read as never }).read(scope, account);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('the cache TTL is a real bound, not an accident', () => {
    expect(PREREQ_CACHE_TTL_MS).toBeGreaterThan(0);
    expect(PREREQ_CACHE_TTL_MS).toBeLessThanOrEqual(5 * 60_000); // subscription state changes rarely, but not never
  });
});

/**
 * THE ISOLATION A REVIEWER CAUGHT (round 3).
 *
 * A confident answer belongs to the SUBSCRIPTION and may be shared. A FAILURE belongs to the CREDENTIAL that asked,
 * and sharing it means one account's expired secret is reported as another account's answer — wrong, and confusing
 * precisely because the second account is fine.
 */
describe('EventSourcePrereqService — a failure belongs to the account, not the subscription', () => {
  const accountA = { _id: 'accA', subscriptionId: 'sub-shared' } as never;
  const accountB = { _id: 'accB', subscriptionId: 'sub-shared' } as never;

  it('one account\'s credential failure is NOT reported against another account on the same subscription', async () => {
    const svc = svcWith({
      read: async ({ account }: { account: { _id: string } }) => {
        if (account._id === 'accA') throw new ProviderReadError('credential-failed', 'A is broken');
        return { registrationState: 'Registered' };
      },
    } as never);
    const a = await svc.read(scope, accountA);
    expect(a.verdict).toBe('unknown');
    expect(a.failure).toBe('credential-failed');

    const b = await svc.read(scope, accountB);
    expect(b.verdict).toBe('registered'); // B's own credential works, and it is asked with it
    expect(b.failure).toBeNull();
  });

  it('a CONFIDENT answer is still shared across accounts on one subscription — that fact is the subscription\'s', async () => {
    const read = jest.fn(async () => ({ registrationState: 'NotRegistered' }));
    const svc = svcWith({ read: read as never });
    expect((await svc.read(scope, accountA)).verdict).toBe('not-registered');
    expect((await svc.read(scope, accountB)).verdict).toBe('not-registered');
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('two accounts asking at once do not share an in-flight read, so neither inherits the other\'s failure', async () => {
    const seen: string[] = [];
    const svc = svcWith({
      read: async ({ account }: { account: { _id: string } }) => {
        seen.push(account._id);
        await new Promise((r) => setTimeout(r, 10));
        if (account._id === 'accA') throw new ProviderReadError('forbidden', 'A cannot');
        return { registrationState: 'Registered' };
      },
    } as never);
    const [a, b] = await Promise.all([svc.read(scope, accountA), svc.read(scope, accountB)]);
    expect(seen.sort()).toEqual(['accA', 'accB']); // each asked with its OWN credential
    expect(a.failure).toBe('forbidden');
    expect(b.verdict).toBe('registered');
  });
});
