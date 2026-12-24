import { AllExceptionsFilter } from './all-exceptions.filter';
import type { InboundRejection, InboundRejectionObserver } from './inbound-rejection.port';

/**
 * A PUBLISHED REJECTION MUST NOT ALIAS THE REQUEST — values included.
 *
 * The first version froze the header object shallowly. Node headers can legitimately be ARRAYS (`set-cookie`,
 * repeated headers), and a shallow freeze leaves that array the SAME object the request holds: an observer
 * mutating it changes the live request too. That is the capability leak this port exists to prevent, wearing a
 * smaller hat — the reviewer reopened its own earlier finding to say so (2026-08-31).
 */
describe('the published rejection copies the request rather than pointing at it', () => {
  function capture(headers: Record<string, unknown>): InboundRejection {
    let seen: InboundRejection | undefined;
    const observer: InboundRejectionObserver = { onRejected: (r) => { seen = r; } };
    const filter = new AllExceptionsFilter([observer]);
    const req = { method: 'POST', originalUrl: '/api/x', headers };
    filter.catch(new Error('boom'), {
      switchToHttp: () => ({ getRequest: () => req, getResponse: () => ({ status: () => ({ json: () => undefined }) }) }),
    } as never);
    // The publish is a microtask; drain it.
    return new Promise<InboundRejection>((res) => queueMicrotask(() => res(seen as InboundRejection))) as never;
  }

  it('an ARRAY header value is a frozen COPY, not the request’s own array', async () => {
    const live = ['a=1', 'b=2'];
    const rejection = await (capture({ 'set-cookie': live }) as unknown as Promise<InboundRejection>);
    const published = rejection.headers['set-cookie'] as readonly string[];
    expect(published).toEqual(live);
    expect(published).not.toBe(live);                       // a copy, not the same object…
    expect(() => (published as string[]).push('c=3')).toThrow(); // …and frozen, so a subscriber is refused
    expect(live).toHaveLength(2);                           // the request's own array is untouched
  });

  it('publishes AT MOST ONCE per request, however often the filter runs', () => {
    /**
     * Two publications become two rows in any subscriber that writes one, and each write mints its own id, so
     * nothing downstream could deduplicate them. No ordinary Nest path publishes twice — but "I could not find
     * one" is not a mechanism, and a duplicated observer registration would be enough (review, 2026-08-31).
     *
     * The mark means DISPATCH ATTEMPTED, deliberately: not queued, not persisted. A mark meaning "persisted",
     * set before durable admission, would suppress a retry and lose the attempt — the inverse of the fault.
     */
    let calls = 0;
    const filter = new AllExceptionsFilter([{ onRejected: () => { calls += 1; } }]);
    const req = { method: 'POST', originalUrl: '/api/x', headers: {} };
    const host = {
      switchToHttp: () => ({ getRequest: () => req, getResponse: () => ({ status: () => ({ json: () => undefined }) }) }),
    } as never;
    filter.catch(new Error('one'), host);
    filter.catch(new Error('two'), host); // the same request reaching the filter again
    return new Promise<void>((res) => queueMicrotask(() => { expect(calls).toBe(1); res(); }));
  });

  it('a THROWING observer does not stop the ones after it, and nothing is retried', () => {
    /**
     * The reviewer's test, written because the mark is set BEFORE dispatch: a genuine dispatch failure is
     * therefore never retried. That is the deliberate choice — retrying the whole loop would re-deliver to every
     * observer that already succeeded, and duplicating a durable write is worse than losing one best-effort
     * notification. What must NOT happen is one throwing subscriber costing the others their call.
     *
     * So the contract is exactly: each observer is called ONCE, failures are per-observer and contained, and a
     * subscriber that throws loses THAT rejection. Reliable per-subscriber delivery would need an outbox with a
     * stable key — recorded as not done rather than implied.
     */
    const order: string[] = [];
    const filter = new AllExceptionsFilter([
      { onRejected: () => { order.push('throws'); throw new Error('subscriber is broken'); } },
      { onRejected: () => { order.push('records'); } },
    ]);
    const req = { method: 'POST', originalUrl: '/api/x', headers: {} };
    const host = {
      switchToHttp: () => ({ getRequest: () => req, getResponse: () => ({ status: () => ({ json: () => undefined }) }) }),
    } as never;
    filter.catch(new Error('boom'), host);
    filter.catch(new Error('again'), host); // the same request again — must not re-dispatch
    return new Promise<void>((res) => queueMicrotask(() => {
      expect(order).toEqual(['throws', 'records']); // the throw did not abort the loop…
      res();                                        // …and there is exactly one of each: no retry
    }));
  });

  it('an observer returning a REJECTED PROMISE is contained too, not only a synchronous throw', async () => {
    /**
     * The `void` return type let a subscriber hand back a rejected promise that nothing observed — an
     * unhandled rejection, which is a process warning at best and a crash under some Node settings. A `try`
     * around the call cannot see it: the throw happens later (review, 2026-08-31).
     *
     * The contract is `void | Promise<void>` now and the dispatcher normalises whatever comes back.
     */
    const unhandled: unknown[] = [];
    const onUnhandled = (r: unknown) => unhandled.push(r);
    process.on('unhandledRejection', onUnhandled);
    try {
      const after: string[] = [];
      const filter = new AllExceptionsFilter([
        { onRejected: () => Promise.reject(new Error('a broken subscriber')) },
        { onRejected: () => { after.push('still called'); } },
      ]);
      filter.catch(new Error('boom'), {
        switchToHttp: () => ({ getRequest: () => ({ method: 'POST', originalUrl: '/api/x', headers: {} }), getResponse: () => ({ status: () => ({ json: () => undefined }) }) }),
      } as never);
      await new Promise((r) => setTimeout(r, 50)); // let the microtask and any rejection settle
      expect(after).toEqual(['still called']);      // the broken one did not cost the next its call
      expect(unhandled).toHaveLength(0);            // …and its rejection reached nobody's global handler
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('a repeatedly broken subscriber is REPORTED but cannot flood the log', async () => {
    /**
     * Swallowing silently is not an operational contract — a subscriber broken for a week would be invisible.
     * Logging every failure is not one either: a permanently broken one floods the log, costs money, and can add
     * the very latency this dispatcher exists to avoid (review, 2026-08-31). A count always, a warning at most
     * once a minute, carrying how many were suppressed.
     */
    const filter = new AllExceptionsFilter([{ onRejected: () => { throw new Error('always broken'); } }]);
    const warn = jest.spyOn((filter as never as { logger: { warn: (m: string) => void } }).logger, 'warn')
      .mockImplementation(() => undefined);
    const host = {
      switchToHttp: () => ({ getRequest: () => ({ method: 'POST', originalUrl: '/api/x', headers: {} }), getResponse: () => ({ status: () => ({ json: () => undefined }) }) }),
    } as never;
    for (let i = 0; i < 5; i++) filter.catch(new Error('boom'), host); // five DIFFERENT requests
    await new Promise((r) => setTimeout(r, 30));
    expect(warn).toHaveBeenCalledTimes(1);                       // reported once, not five times
    expect(warn.mock.calls[0][0]).toContain('always broken');    // …and it says WHAT broke
    warn.mockRestore();
  });

  it('the observer list is a FROZEN COPY — the DI provider cannot change membership afterwards', () => {
    /**
     * `readonly` protects the property binding, not the array the provider still holds. Without a defensive
     * copy the accumulation inventory's `static-table` classification would be a hope rather than a fact
     * (review, 2026-08-31).
     */
    const provided: InboundRejectionObserver[] = [{ onRejected: () => undefined }];
    const filter = new AllExceptionsFilter(provided);
    const held = (filter as never as { observers: readonly InboundRejectionObserver[] }).observers;
    provided.push({ onRejected: () => undefined });        // the provider mutates its own array…
    expect(held).toHaveLength(1);                          // …and the filter's membership does not move
    expect(() => (held as InboundRejectionObserver[]).push({ onRejected: () => undefined })).toThrow();
  });

  it('the header object itself is frozen too', async () => {
    const rejection = await (capture({ 'x-a': '1' }) as unknown as Promise<InboundRejection>);
    expect(() => { (rejection.headers as Record<string, string>)['x-b'] = '2'; }).toThrow();
  });
});

/**
 * A SUBSCRIBER THAT COMPUTES ON THE RESPONSE PATH IS NAMED (finding `inbound-rejection-latency-isolation`).
 *
 * The port tells subscribers they "MUST NOT block the event loop" and then says, honestly, that nothing enforces
 * it: the dispatcher contains exceptions, it cannot contain CPU. So a synchronous subscriber delayed every other
 * request on the loop, and nothing anywhere would have said so. (Not the rejected request's own response — that
 * is written first, measured in all-exceptions.filter.latency.spec.ts.)
 *
 * The recorded closure condition for this finding was "a bounded queue off the response path" and it was WRONG —
 * the port's own analysis refutes it: draining a queue on the same event loop MOVES the stall rather than
 * removing it. What the port actually asks for is "a rule against synchronous subscribers that something
 * actually enforces". This measures it. It does not prevent it; preventing needs a worker thread, and that half
 * stays open.
 */
describe('a subscriber that holds the event loop is reported', () => {
  function run(observers: InboundRejectionObserver[], budgetMs?: string): Promise<string[]> {
    const prior = process.env.INBOUND_OBSERVER_SYNC_BUDGET_MS;
    if (budgetMs === undefined) delete process.env.INBOUND_OBSERVER_SYNC_BUDGET_MS;
    else process.env.INBOUND_OBSERVER_SYNC_BUDGET_MS = budgetMs;
    const filter = new AllExceptionsFilter(observers);
    if (prior === undefined) delete process.env.INBOUND_OBSERVER_SYNC_BUDGET_MS;
    else process.env.INBOUND_OBSERVER_SYNC_BUDGET_MS = prior;

    const warnings: string[] = [];
    (filter as never as { logger: { warn: (m: string) => void; error: (m: string) => void } }).logger = {
      warn: (m: string) => { warnings.push(m); },
      error: () => undefined,
    };
    filter.catch(new Error('boom'), {
      switchToHttp: () => ({
        getRequest: () => ({ method: 'POST', originalUrl: '/api/x', headers: {} }),
        getResponse: () => ({ status: () => ({ json: () => undefined }) }),
      }),
    } as never);
    return new Promise((res) => queueMicrotask(() => res(warnings)));
  }

  /** Burn real CPU synchronously — the only honest way to produce the condition being measured. */
  class Blocking { onRejected(): void { const until = Date.now() + 12; while (Date.now() < until) { /* spin */ } } }


  it('names the blocking subscriber, with its measured cost and the budget', async () => {
    const warnings = await run([new Blocking()], '1');
    const line = warnings.find((w) => w.includes('held the event loop'));
    expect(line).toContain('Blocking');
    expect(line).toContain('budget 1.0ms');
  });

  /**
   * A subscriber can hold the loop WITHOUT burning CPU — a synchronous wait (execSync, a sync file read, Atomics.wait).
   * That must be reported: it is exactly as harmful to every other request. Pinned because a CPU-based bill was tried
   * and hid it (measured: a 50ms wait billed 0.1ms).
   */
  it('a subscriber that WAITS synchronously (no CPU) is reported too — the loop is held all the same', async () => {
    class Waiting { onRejected(): void { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20); } }
    const warnings = await run([new Waiting()], '1');
    const line = warnings.find((w) => w.includes('held the event loop'));
    expect(line).toContain('Waiting');
  });

  /**
   * A subscriber that blocks and THEN THROWS held the loop just as long — and was billed nothing, because the cost was
   * read after the call and the throw jumped over it (independent pass S-F4, 2026-09-24). The failure was logged, the
   * blocking was not: a subscriber that blocks for seconds and then throws was invisible to the mechanism built to make
   * blocking visible.
   */
  it('a subscriber that blocks and then THROWS is still billed for what it held', async () => {
    class BlockingThenThrows {
      onRejected(): void {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
        throw new Error('boom');
      }
    }
    const warnings = await run([new BlockingThenThrows()], '1');
    const line = warnings.find((w) => w.includes('held the event loop'));
    expect(line).toContain('BlockingThenThrows');
  });

  it('an ASYNC subscriber that hands off slow work is NOT blamed for latency it does not cause', async () => {
    // This is the distinction that makes the measurement worth having: the timed interval is the part before the
    // subscriber yields, not how long its database write takes. Blaming the latter would flag every correct
    // subscriber in the system and the warning would be ignored within a week.
    //
    // THE TEST MUST OUTLIVE THE HANDOFF, and the first version did not — it asserted "no warning" while the 30ms
    // work was still in flight, so it passed under an implementation that measured TOTAL duration too. Measured:
    // that mutation left it green. Waiting for the handoff to COMPLETE is what makes the absence mean something.
    let done!: () => void;
    const finished = new Promise<void>((r) => { done = r; });
    class Handoff {
      onRejected(): Promise<void> { return new Promise((r) => setTimeout(() => { r(); done(); }, 30)); }
    }
    // BUDGET 5ms, not 1ms (2026-09-22). This asserts the ATTRIBUTION — the 30ms of async work is not billed — so the
    // budget has to sit well below 30ms (the mutation that bills total duration still reports) and well above what a
    // loaded test process adds to the few-microsecond synchronous part: under a full parallel run that part measured
    // 2.4ms and failed a 1ms budget. The production default stays 1ms; this test is not about the default.
    const warnings = await run([new Handoff()], '5');
    await finished;                                        // 30ms of ASYNC work, six times the budget…
    await new Promise((r) => setTimeout(r, 10));           // …and a beat for any post-settlement report to land
    expect(warnings.filter((w) => w.includes('held the event loop'))).toEqual([]);
  });

  it('the measurement never changes what the dispatcher does — the subscriber still runs and still gets the event', async () => {
    let seen: InboundRejection | undefined;
    class Watcher { onRejected(r: InboundRejection): void { seen = r; } }
    await run([new Watcher()], '1');
    expect(seen?.method).toBe('POST');
  });
});
