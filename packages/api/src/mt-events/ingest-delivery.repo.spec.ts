import { IngestDeliveryRepo, InvalidPagingError, LIST_MAX_TIME_MS, DELIVERY_LOG_TTL_DAYS } from './ingest-delivery.repo';
import { coerceCorrelationId, isCorrelationId, newCorrelationId } from './ingest-delivery-log';

describe('the delivery log can be narrowed — and says what narrowing hides (2026-08-31)', () => {
  /**
   * It returned the newest 50 across the whole org and nothing else, so a screen offering "deliveries for this
   * source" had to filter what it was given — and for a quiet source whose rows had fallen off the end of those 50
   * that produces a confident "nothing arrived" when things did arrive. A design review caught the promise before
   * it was built.
   *
   * WHAT THE VIEW COVERS is now said rather than implied. Every row is tenant-attributed; a delivery matching no
   * source at all lives in the platform's own collection and never appears here, filtered or not — it has no
   * defensible tenant owner, and showing one would mean showing a tenant somebody else's traffic. An earlier
   * version reported a single `excludesUnattributed` flag that actually meant "a filter was applied", which is a
   * different claim from the one its name made.
   */
  // Ids are the shape `_id` REALLY holds ('evt-' + 24 hex), not a readable stand-in — a fixture of a shape the
  // column cannot hold is how a cursor-type bug survives a green suite (review, 2026-08-31).
  const cid = (n: number) => `evt-${String(n).padStart(24, '0')}`;
  const rows = (n: number, endpointId: string) => Array.from({ length: n }, (_, i) => ({
    _id: cid(i), orgId: 'o1', endpointId, receivedAt: new Date(Date.now() - i * 1000),
  }));

  function repo(all: Array<Record<string, unknown>>) {
    const captured: Array<Record<string, unknown>> = [];
    const indexes: Array<Record<string, unknown>> = [];
    const maxTimes: number[] = [];
    const indexOpts: Array<[unknown, unknown]> = [];
    const coll = {
      createIndex: async (k: Record<string, unknown>, o?: unknown) => { indexes.push(k); if (o !== undefined) indexOpts.push([k, o]); },
      updateOne: async () => undefined,
      find: (f: Record<string, unknown>) => {
        captured.push(f);
        let out = all.filter((d) => !f.endpointId || d.endpointId === f.endpointId);
        // Mirror the KEYSET cursor: time, or the same time with a smaller id — the tie-break is the point.
        const or = f.$or as Array<Record<string, never>> | undefined;
        if (or) {
          out = out.filter((d) => or.some((c) => {
            const rc = c.receivedAt as unknown;
            if (rc && typeof rc === 'object' && '$lt' in (rc as object)) return (d.receivedAt as Date) < (rc as { $lt: Date }).$lt;
            const idc = c._id as { $lt?: string } | undefined;
            return (d.receivedAt as Date).getTime() === (rc as Date).getTime()
              && (idc?.$lt === undefined || (typeof d._id === typeof idc.$lt && (d._id as string) < idc.$lt));
          }));
        }
        /**
         * The fake HONOURS the sort it is handed and does NOT launder `_id` through `String()` (review, 2026-08-31).
         *
         * Stringifying every id made the fake agree with a wrong-typed cursor: real Mongo brackets comparisons by
         * BSON type, so `{_id: {$lt: '<string>'}}` matches no ObjectId at all, while `String(objectId) < s` happily
         * compares. A fake that coerces cannot fail on the one bug the cursor can have. Ignoring the sort argument
         * was the smaller version of the same fault: the ordering was asserted by the fake, not by the code.
         */
        return { sort: (spec: Record<string, number>) => {
          const keys = Object.keys(spec);
          out = [...out].sort((a, b) => {
            for (const k of keys) {
              const av = a[k] as unknown; const bv = b[k] as unknown;
              if (av === bv) continue;
              // Same-type comparison only — mirroring Mongo's type bracketing rather than papering over it.
              if (typeof av !== typeof bv) throw new Error(`sort compared ${typeof av} with ${typeof bv} on ${k}`);
              const d = av instanceof Date ? av.getTime() - (bv as Date).getTime() : ((av as never) < (bv as never) ? -1 : 1);
              if (d !== 0) return spec[k] < 0 ? -d : d;
            }
            return 0;
          });
          return { limit: (n: number) => ({ maxTimeMS: (ms: number) => { maxTimes.push(ms); return { toArray: async () => out.slice(0, n) }; } }) };
        } };
      },
    };
    const orgStore = { for: () => ({ collection: () => coll }) };
    return { repo: new IngestDeliveryRepo(orgStore as never, {} as never), captured, indexes, maxTimes, indexOpts };
  }

  const ctx = { orgId: 'o1' } as never;

  it('both read paths are INDEXED for the compound sort the cursor depends on', async () => {
    /**
     * The cursor orders on `receivedAt` AND `_id`, so an index on time alone does not serve it: the org-wide read
     * would sort in memory, which is fine at three rows and is not fine at the size a log reaches. The per-source
     * read needs its own compound index for the same reason, one key further left.
     */
    const { repo: r, indexes } = repo(rows(1, 'ev-a'));
    await r.record({ _id: cid(0), orgId: 'o1', endpointId: 'ev-a', receivedAt: new Date() } as never);
    expect(indexes).toContainEqual({ receivedAt: -1, _id: -1 });
    expect(indexes).toContainEqual({ endpointId: 1, receivedAt: -1, _id: -1 });
  });

  it('…and the READ path ensures them too, not only the write path', async () => {
    /**
     * They were ensured only when a delivery was RECORDED. A tenant holding old rows that had received no new
     * delivery since deploy would then be queried with no index at all — and that is the tenant whose log is
     * long enough for it to matter. Found by a reviewer; the first fix shipped with nothing asserting it, which
     * a mutation run exposed by deleting the call and watching the suite stay green.
     */
    const { repo: r, indexes } = repo(rows(1, 'ev-a'));
    await r.listForOrg(ctx);
    expect(indexes).toContainEqual({ receivedAt: -1, _id: -1 });
    expect(indexes).toContainEqual({ endpointId: 1, receivedAt: -1, _id: -1 });
  });

  it('recording a row whose id CANNOT serve as a cursor is reported — and still written', async () => {
    /**
     * `_id` is the cursor's second half, so a foreign-shaped id breaks paging at a tie: Mongo brackets
     * comparisons by BSON type, and such a row is skipped SILENTLY rather than loudly. The check reports it
     * instead of writing an invisible fault.
     *
     * It does NOT refuse the row. Refusing would trade a pathological paging edge for certain data loss on a
     * path that is not supposed to happen, and `record()` is documented never to throw — a logging failure must
     * not make Event Grid retry a delivery that was accepted.
     */
    const { repo: r } = repo([]);
    const err = jest.spyOn((r as never as { logger: { error: (m: string) => void } }).logger, 'error')
      .mockImplementation(() => undefined);
    await expect(r.record({ _id: 'not-a-correlation-id', orgId: 'o1', receivedAt: new Date() } as never))
      .resolves.toBeUndefined();                        // never throws, per its contract
    expect(err).toHaveBeenCalledWith(expect.stringContaining('not a correlation id'));
    err.mockClear();
    await r.record({ _id: cid(7), orgId: 'o1', receivedAt: new Date() } as never);
    expect(err).not.toHaveBeenCalled();                 // and a conforming id is silent
  });

  it('the SORT KEYS are immutable — a re-recorded delivery cannot move under a live cursor', async () => {
    /**
     * The highest-value paging question, and it is not about the cursor at all (review, round 3). If `receivedAt`
     * or `_id` could CHANGE for an existing row, a page already served could be served again (the row moved below
     * the cursor) or a row never served could be skipped (it moved above). No cursor design survives a moving
     * sort key.
     *
     * The write is `$setOnInsert` under an upsert: on a second `record()` of the same `_id` NOTHING is written.
     * That is what makes the keys immutable, and it was true by construction with nothing asserting it.
     */
    const ops: Array<Record<string, unknown>> = [];
    const coll = {
      createIndex: async () => undefined,
      updateOne: async (f: unknown, u: Record<string, unknown>, o: unknown) => { ops.push({ f, u, o }); },
      find: () => ({ sort: () => ({ limit: () => ({ maxTimeMS: () => ({ toArray: async () => [] }) }) }) }),
    };
    const r = new IngestDeliveryRepo({ for: () => ({ collection: () => coll }) } as never, {} as never);
    await r.record({ _id: cid(1), orgId: 'o1', endpointId: 'ev-a', receivedAt: new Date(1) } as never);
    await r.record({ _id: cid(1), orgId: 'o1', endpointId: 'ev-a', receivedAt: new Date(999) } as never);
    for (const op of ops) {
      expect(Object.keys(op.u as object)).toEqual(['$setOnInsert']); // no $set: an existing row is never rewritten
      expect(op.o).toEqual({ upsert: true });
    }
  });

  it('a malformed id is NORMALISED at the write boundary, deterministically, so paging cannot dead-end', async () => {
    /**
     * Logging and writing it anyway was the weaker call. A malformed id landing as the LAST row of a page makes
     * the caller's next cursor invalid and pagination STOPS — the log becomes unreadable past that point, which
     * is far worse than the one-row-at-a-tie I first assumed.
     *
     * The derived id is a DIGEST, not a fresh random one, because `_id` also carries idempotency: the same
     * delivery retried must land on the same row. Minting randomly would insert a duplicate per retry — trading
     * a paging fault for a double-counted delivery.
     */
    const written: Array<Record<string, unknown>> = [];
    const coll = {
      createIndex: async () => undefined,
      updateOne: async (f: Record<string, unknown>, u: Record<string, unknown>) => {
        written.push((u as { $setOnInsert: Record<string, unknown> }).$setOnInsert);
      },
      find: () => ({ sort: () => ({ limit: () => ({ maxTimeMS: () => ({ toArray: async () => [] }) }) }) }),
    };
    const r = new IngestDeliveryRepo({ for: () => ({ collection: () => coll }) } as never, {} as never);
    jest.spyOn((r as never as { logger: { error: () => void } }).logger, 'error').mockImplementation(() => undefined);
    await r.record({ _id: 'not-an-id', orgId: 'o1', receivedAt: new Date() } as never);
    await r.record({ _id: 'not-an-id', orgId: 'o1', receivedAt: new Date() } as never);
    expect(isCorrelationId(written[0]._id)).toBe(true);        // usable as a cursor half
    expect(written[1]._id).toBe(written[0]._id);               // and STABLE, so the retry is still idempotent
    expect(written[0].malformedSourceId).toBe('not-an-id');    // the original is kept, not thrown away
  });

  it('a lookup finds a row stored under its DERIVED id — normalising only the write would orphan it', async () => {
    /**
     * `record(x)` normalises a malformed string id; if `getForOrg(x)` did not, the row became unreachable by the
     * very id the app log printed — a behavioural regression introduced by the fix, not present before it.
     */
    let asked: unknown;
    const coll = {
      createIndex: async () => undefined,
      findOne: async (f: Record<string, unknown>) => { asked = f._id; return null; },
    };
    const r = new IngestDeliveryRepo({ for: () => ({ collection: () => coll }) } as never, {} as never);
    await r.getForOrg(ctx, 'not-an-id');
    expect(asked).toBe(coerceCorrelationId('not-an-id'));
    const good = newCorrelationId();
    await r.getForOrg(ctx, good);
    expect(asked).toBe(good); // …and a conforming id is passed through, not re-derived
  });

  it('the backoff table evicts by AGE, never wholesale — one overflow must not free every org at once', async () => {
    /**
     * `clear()` on overflow discarded the suppression of EVERY failing org, so past MEMO_MAX failing tenants the
     * backoff barely existed. Unlike the memo beside it, an entry here controls an external side effect.
     */
    const { repo: r } = repo(rows(1, 'ev-a'));
    const table = (r as never as { backoff: Map<string, { at: number; failures: number }> }).backoff;
    const remember = (r as never as { rememberBackoff: (o: string) => void }).rememberBackoff.bind(r);
    for (let i = 0; i < 512; i++) remember(`org-${i}`);
    expect(table.size).toBe(512);
    remember('org-overflow');
    expect(table.size).toBe(512);            // bounded
    expect(table.has('org-overflow')).toBe(true);
    expect(table.has('org-511')).toBe(true);  // …and the newest survivors are still suppressed, not all freed
  });

  it('a CONCURRENT burst across many orgs is bounded too — not just a sequential one', async () => {
    /**
     * The reviewer's sharpest catch of the whole review. My first bound was a timestamp only a COMPLETED failure
     * could move, so 513 simultaneous reads all saw an open circuit and all launched before the first rejection
     * arrived. The test proved sequential steady-state suppression and said nothing about the concurrent case.
     *
     * The attempts here are held UNRESOLVED while every read is launched, which is exactly the window the old
     * design left open.
     */
    const { repo: r } = repo(rows(1, 'ev-a'));
    let attempts = 0;
    let release: () => void = () => undefined;
    const held = new Promise<void>((res) => { release = res; });
    (r as never as { orgStore: { for: () => { collection: () => { createIndex: () => Promise<void> } } } })
      .orgStore.for().collection().createIndex = () => { attempts++; return held.then(() => { throw new Error('no'); }); };
    jest.spyOn((r as never as { logger: { warn: () => void } }).logger, 'warn').mockImplementation(() => undefined);
    const reads = Array.from({ length: 513 }, (_, i) => r.listForOrg({ orgId: `org-${i}` } as never));
    await Promise.resolve(); // let every read reach its decision point while all attempts are still in flight
    expect(attempts).toBeLessThanOrEqual(32); // the burst ceiling — not 513
    release();
    await Promise.all(reads);
  });

  it('the WRITE path is not token-gated, so a new tenant is indexed by its first delivery', async () => {
    /**
     * This is what makes the small read-path budget safe, and it was worth pinning rather than asserting: an
     * onboarding wave does not compete for those tokens at all, because a tenant's indexes are built when its
     * collection comes into existence. The read-path ensure is a BACKSTOP for the one case the write path cannot
     * cover — old rows, no delivery since deploy (review, round 7, on whether onboarding starves).
     */
    const { repo: r, indexes } = repo(rows(1, 'ev-a'));
    (r as never as { attemptTokens: number }).attemptTokens = 0; // bucket empty: a READ would be denied
    await r.record({ _id: cid(1), orgId: 'o1', endpointId: 'ev-a', receivedAt: new Date() } as never);
    expect(indexes).toContainEqual({ receivedAt: -1, _id: -1 });
  });

  it('a denied read allocates NOTHING — the in-flight map is bounded by the bucket, not by callers', async () => {
    // Space complexity is O(admitted attempts), not O(concurrent distinct orgs): the token is taken before the
    // map entry exists, so a burst of ids cannot turn into a burst of promises (review, round 7).
    const { repo: r } = repo(rows(1, 'ev-a'));
    let release: () => void = () => undefined;
    const held = new Promise<void>((res) => { release = res; });
    (r as never as { orgStore: { for: () => { collection: () => { createIndex: () => Promise<void> } } } })
      .orgStore.for().collection().createIndex = () => held;
    const reads = Array.from({ length: 513 }, (_, i) => r.listForOrg({ orgId: `org-${i}` } as never));
    await Promise.resolve();
    expect((r as never as { inFlight: Map<string, unknown> }).inFlight.size).toBeLessThanOrEqual(32);
    release();
    await Promise.all(reads);
  });

  it('time spent at CAPACITY is not banked into a larger burst', async () => {
    /**
     * A fixed refill origin banks idle time: sit full, spend the whole burst, and a further token arrives a
     * millisecond later because the boundary had already elapsed. The real burst would then depend on when the
     * process started rather than on the configured size (review, round 7).
     */
    const { repo: r } = repo(rows(1, 'ev-a'));
    const take = (r as never as { takeAttemptToken: () => boolean }).takeAttemptToken.bind(r);
    // The clock is driven, because the effect lives at a sub-period boundary: 999 ms spent FULL, then the burst
    // spent, then 1 ms. With idle time banked that 1 ms completes a period and yields a 33rd token.
    let clock = 1_000_000;
    const now = jest.spyOn(performance, 'now').mockImplementation(() => clock);
    (r as never as { tokensRefilledAt: number }).tokensRefilledAt = clock;
    clock += 999;                                  // sat at capacity, just short of one refill period
    let granted = 0;
    for (let i = 0; i < 40; i++) if (take()) granted++;
    expect(granted).toBe(32);                      // exactly the burst
    clock += 1;                                    // …and the period boundary the idle time would have completed
    expect(take()).toBe(false);                    // no thirty-third token: time spent full is not banked
    clock += 1_000;                                // a full period AFTER the bucket emptied does earn one
    expect(take()).toBe(true);
    now.mockRestore();
  });

  it('an over-large page is CLAMPED to the maximum, and the clamp is what limits the query', async () => {
    // The documented contract (500 asked → 200 served). The earlier assertion only counted the rows the fixture
    // happened to contain, so removing the clamp changed nothing it could see.
    const { repo: r, captured } = repo(rows(3, 'ev-a'));
    const limits: number[] = [];
    const real = (r as never as { orgStore: { for: () => { collection: () => { find: unknown } } } }).orgStore;
    const inner = real.for().collection() as { find: (f: unknown) => { sort: (x: unknown) => { limit: (n: number) => unknown } } };
    const origFind = inner.find.bind(inner);
    inner.find = (f: unknown) => { const c = origFind(f); const s2 = c.sort; c.sort = (x: unknown) => { const l = (s2 as never as (x: unknown) => { limit: (n: number) => unknown })(x); const ol = l.limit; l.limit = (n: number) => { limits.push(n); return (ol as never as (n: number) => unknown)(n); }; return l; }; return c; };
    await r.listForOrg(ctx, { limit: 500 });
    expect(limits).toEqual([201]); // the DATABASE-WORK contract: 200 + the lookahead, not 501
    expect(captured).toHaveLength(1);

    /**
     * …and the API-BEHAVIOUR half, which the query assertion alone does not give: fetching 501 rows and slicing
     * to 200 would satisfy the caller while breaking the resource bound, and asserting only the driver argument
     * would satisfy the resource bound while saying nothing about what the caller receives (review, round 9).
     */
    const { repo: big } = repo(rows(250, 'ev-a'));
    const out = await big.listForOrg(ctx, { limit: 500 });
    expect(out.rows).toHaveLength(200);
    expect(out.hasMore).toBe(true);
  });

  it('a FAILED ensure is not memoized, so the next attempt is free to retry', async () => {
    // Memoizing on failure would leave the collection unindexed for the life of the process — the memo means
    // "already done", and a failure is not done.
    const { repo: r } = repo(rows(1, 'ev-a'));
    (r as never as { orgStore: { for: () => { collection: () => { createIndex: () => Promise<never> } } } })
      .orgStore.for().collection().createIndex = () => Promise.reject(new Error('nope'));
    jest.spyOn((r as never as { logger: { warn: () => void } }).logger, 'warn').mockImplementation(() => undefined);
    await r.listForOrg(ctx);
    expect((r as never as { indexed: Set<string> }).indexed.has('o1')).toBe(false);

    // …and the POSITIVE half, without which the assertion above passes on code that never memoizes at all —
    // "it is not marked done" and "nothing is ever marked done" are different claims (mutation sweep).
    const { repo: ok } = repo(rows(1, 'ev-a'));
    await ok.listForOrg(ctx);
    expect((ok as never as { indexed: Set<string> }).indexed.has('o1')).toBe(true);

    /**
     * And the RECOVERY transition, which neither half above reaches: a collection that failed and then succeeds
     * must end up memoized. "Failure is not memoized" plus "success is memoized" does not imply it, because the
     * failure leaves state behind — a backoff entry — that the recovery has to clear (review, round 9).
     */
    const { repo: heals } = repo(rows(1, 'ev-a'));
    const coll = (heals as never as { orgStore: { for: () => { collection: () => { createIndex: unknown } } } })
      .orgStore.for().collection();
    const good = coll.createIndex;
    let first = true;
    coll.createIndex = (...a: unknown[]) => {
      if (first) { first = false; return Promise.reject(new Error('transient')); }
      return (good as (...x: unknown[]) => Promise<void>)(...a);
    };
    jest.spyOn((heals as never as { logger: { warn: () => void } }).logger, 'warn').mockImplementation(() => undefined);
    await heals.listForOrg(ctx);
    expect((heals as never as { indexed: Set<string> }).indexed.has('o1')).toBe(false);
    // The deadline is moved into the past rather than the entry being DELETED: clearing it by hand would hide
    // whether the success path removes it, which is the half of the transition being tested (mutation sweep).
    const bo = (heals as never as { backoff: Map<string, { at: number; failures: number }> }).backoff;
    bo.set('o1', { at: Date.now() - 1, failures: bo.get('o1')!.failures });
    await heals.listForOrg(ctx);
    expect((heals as never as { indexed: Set<string> }).indexed.has('o1')).toBe(true);
    expect(bo.has('o1')).toBe(false); // the success CLEARED the failure history; it did not merely stop adding
  });

  it('the RETENTION index is created — an attacker-fed log without a TTL is a disk-exhaustion vector', async () => {
    // §5.1: this log grows with inbound traffic, including traffic a stranger chooses to send. The TTL is what
    // bounds it by construction rather than by a prune job that might never be wired — and nothing asserted it.
    const { repo: r, indexOpts } = repo(rows(1, 'ev-a'));
    await r.record({ _id: cid(1), orgId: 'o1', endpointId: 'ev-a', receivedAt: new Date() } as never);
    expect(indexOpts).toContainEqual([{ receivedAt: 1 }, { expireAfterSeconds: DELIVERY_LOG_TTL_DAYS * 86_400 }]);
  });

  it('the backstop COUNTS what it did, so best-effort is detectable rather than invisible', async () => {
    /**
     * Documenting a best-effort behaviour is not the same as being able to see it happen: starvation that
     * nobody can observe is indistinguishable from a bug (review, round 8). The counters carry no tenant label
     * — a per-tenant counter would be the same customer-count-sized accumulator the gate beside this file
     * exists to catch.
     */
    const { repo: r } = repo(rows(1, 'ev-a'));
    await r.listForOrg(ctx);
    expect(r.indexEnsureStats()).toEqual({ admitted: 1, denied: 0, succeeded: 1, failed: 0 });
    // A SNAPSHOT, not the live object: a caller must not be able to edit the process's own counters.
    const snap = r.indexEnsureStats();
    snap.admitted = 999;
    expect(r.indexEnsureStats().admitted).toBe(1);

    const { repo: sick } = repo(rows(1, 'ev-a'));
    (sick as never as { orgStore: { for: () => { collection: () => { createIndex: () => Promise<never> } } } })
      .orgStore.for().collection().createIndex = () => Promise.reject(new Error('no grant'));
    jest.spyOn((sick as never as { logger: { warn: () => void } }).logger, 'warn').mockImplementation(() => undefined);
    await sick.listForOrg(ctx);
    (sick as never as { attemptTokens: number }).attemptTokens = 0;   // bucket exhausted
    (sick as never as { backoff: Map<string, unknown> }).backoff.clear(); // …and this org's cooldown elapsed
    await sick.listForOrg(ctx);
    expect(sick.indexEnsureStats()).toEqual({ admitted: 1, denied: 1, succeeded: 0, failed: 1 });
  });

  it('cycling MORE orgs than the table holds still bounds the attempts', async () => {
    /**
     * The reviewer's sharpest point about this memo: no eviction policy can suppress more distinct keys than it
     * has capacity for. Cycle MEMO_MAX+1 failing orgs and every read finds its own entry evicted, so the per-org
     * backoff degenerates into exactly the storm it was built to stop. What bounds it is a PROCESS-WIDE floor,
     * whose bound does not depend on how many orgs are failing.
     */
    const { repo: r } = repo(rows(1, 'ev-a'));
    let attempts = 0;
    (r as never as { orgStore: { for: () => { collection: () => { createIndex: () => Promise<never> } } } })
      .orgStore.for().collection().createIndex = () => { attempts++; return Promise.reject(new Error('no grant')); };
    jest.spyOn((r as never as { logger: { warn: () => void } }).logger, 'warn').mockImplementation(() => undefined);
    for (let round = 0; round < 3; round++) {
      for (let i = 0; i < 513; i++) await r.listForOrg({ orgId: `org-${i}` } as never);
    }
    /**
     * No eviction policy can suppress more distinct keys than it has capacity for, so past MEMO_MAX the per-org
     * table alone degenerates toward one attempt per read. What bounds it is a token bucket over ATTEMPTS —
     * finite capacity shared across tenants WITHOUT sharing failure history, which is the distinction the first
     * design missed (review, round 6).
     */
    expect(attempts).toBeLessThanOrEqual(32 + 3); // burst, plus at most a few refilled while the loop ran
    expect(attempts).toBeLessThan(513);           // …and nowhere near one per org, let alone one per read
  });

  it('the PER-COLLECTION backoff escalates, and a neighbour cannot reset it', async () => {
    /**
     * Jitter stops replicas retrying in unison; it does nothing about steady-state volume. The failures this
     * guards are persistent by nature — a grant that was never given, a conflicting index definition — so a
     * fixed minute means asking forever to learn the same thing. Doubling to a 15-minute ceiling, reset on
     * success (reviewer pushed back on my "jitter is enough", twice, and was right).
     */
    const { repo: r } = repo(rows(1, 'ev-a'));
    (r as never as { orgStore: { for: () => { collection: () => { createIndex: () => Promise<never> } } } })
      .orgStore.for().collection().createIndex = () => Promise.reject(new Error('no grant'));
    jest.spyOn((r as never as { logger: { warn: () => void } }).logger, 'warn').mockImplementation(() => undefined);
    /**
     * Jitter is PINNED to its midpoint here, and the first version of this test was wrong not to: ±50% around a
     * doubling base gives overlapping ranges — 60s can jitter up to 90 while the next step's 120 jitters down to
     * 60 — so "each wait exceeds the last" is a coin-flip, not an invariant. I asserted in a comment that ±50%
     * could not close a 2× gap; it can. Escalation and jitter are separate properties and get separate tests.
     */
    jest.spyOn(Math, 'random').mockReturnValue(0.5); // midpoint ⇒ zero jitter, so doubling is what is measured
    const state = r as never as { backoff: Map<string, { at: number; failures: number }> };
    const waits: number[] = [];
    for (let i = 0; i < 4; i++) {
      state.backoff.set('o1', { at: 0, failures: state.backoff.get('o1')?.failures ?? 0 }); // cooldown elapsed
      await r.listForOrg(ctx);
      waits.push(state.backoff.get('o1')!.at - Date.now());
    }
    (Math.random as jest.Mock).mockRestore();
    for (let i = 1; i < waits.length; i++) expect(waits[i]).toBeGreaterThan(waits[i - 1]);
    /**
     * And a HEALTHY neighbour does not erase that history. The first design kept one shared failure count, so
     * any org's success reset it: a persistent failure beside a healthy neighbour never escalated, and which
     * behaviour you got depended on request ordering (review, round 6).
     */
    expect(state.backoff.get('o1')!.failures).toBe(4);
  });

  it('one org\'s failure history is ITS OWN — a healthy neighbour neither resets nor inherits it', async () => {
    /**
     * The exact scenario the reviewer named (round 6). With one shared failure count: A fails → 60s; B succeeds
     * → count reset; A fails → 60s again. The persistent failure never escalates, and which behaviour you got
     * depended on request ordering. Conversely a shared cooldown lets A's failure hold healthy B unindexed.
     */
    const find = () => ({ sort: () => ({ limit: () => ({ maxTimeMS: () => ({ toArray: async () => [] }) }) }) });
    const r = new IngestDeliveryRepo({
      for: (orgId: string) => ({
        collection: () => ({
          find,
          // One tenant's index conflicts; every other tenant's collection is perfectly healthy.
          createIndex: orgId.startsWith('sick') ? () => Promise.reject(new Error('IndexOptionsConflict')) : async () => undefined,
        }),
      }),
    } as never, {} as never);
    jest.spyOn((r as never as { logger: { warn: () => void } }).logger, 'warn').mockImplementation(() => undefined);
    const state = (r as never as { backoff: Map<string, { at: number; failures: number }> }).backoff;

    for (let i = 0; i < 3; i++) {
      state.set('sick', { at: 0, failures: state.get('sick')?.failures ?? 0 }); // its cooldown elapsed
      await r.listForOrg({ orgId: 'sick' } as never);
      await r.listForOrg({ orgId: 'healthy' } as never);                        // …and a neighbour succeeds
    }
    expect(state.get('sick')!.failures).toBe(3);   // the neighbour's success did NOT erase this history
    expect(state.has('healthy')).toBe(false);      // …and the neighbour was never suppressed by it

    /**
     * And each failing collection counts SEPARATELY. A single shared counter is indistinguishable from per-org
     * ones while only one org is failing — so a second sick tenant, arriving late, must start at ONE rather than
     * inheriting the first one's escalation and waiting eight minutes for its first retry.
     */
    await r.listForOrg({ orgId: 'sick-2' } as never);
    expect(state.get('sick-2')!.failures).toBe(1);
    expect(state.get('sick')!.failures).toBe(3);
  });

  it('the backoff is JITTERED, so replicas do not all become retryable at the same instant', async () => {
    const { repo: r } = repo(rows(1, 'ev-a'));
    const table = (r as never as { backoff: Map<string, { at: number; failures: number }> }).backoff;
    const remember = (r as never as { rememberBackoff: (o: string) => void }).rememberBackoff.bind(r);
    const deadlines = new Set<number>();
    // One org, re-failing: the ESCALATION is held constant by resetting its count, so only jitter varies.
    for (let i = 0; i < 40; i++) { table.delete('o1'); remember('o1'); deadlines.add(table.get('o1')!.at); }
    expect(deadlines.size).toBeGreaterThan(1); // a fixed delay synchronises every replica onto one instant
  });

  it('a persistently failing index ensure does not become a round-trip per read', async () => {
    /**
     * Best-effort ensure on the read path fixed one fault and opened another: against a `createIndex` that keeps
     * failing, every read paid a round-trip and every concurrent reader logged. Single-flight collapses the
     * concurrent case; the backoff bounds the sequential one.
     */
    const { repo: r } = repo(rows(2, 'ev-a'));
    let attempts = 0;
    (r as never as { orgStore: { for: () => { collection: () => { createIndex: () => Promise<never> } } } })
      .orgStore.for().collection().createIndex = () => { attempts++; return Promise.reject(new Error('nope')); };
    const warn = jest.spyOn((r as never as { logger: { warn: () => void } }).logger, 'warn')
      .mockImplementation(() => undefined);
    await Promise.all([r.listForOrg(ctx), r.listForOrg(ctx), r.listForOrg(ctx)]); // concurrent
    await r.listForOrg(ctx);                                                       // and sequential, after
    expect(attempts).toBe(1);            // one attempt, not four
    expect(warn).toHaveBeenCalledTimes(1); // and one warning, not four
  });

  it('bounds the WORK a degraded read may do, which a row limit does not', async () => {
    // A `limit` bounds what is returned, never what is examined; without the index Mongo may scan and sort.
    const { repo: r, maxTimes } = repo(rows(3, 'ev-a'));
    await r.listForOrg(ctx);
    expect(maxTimes).toEqual([LIST_MAX_TIME_MS]);
  });

  it('WITHOUT a source it returns the org-wide log and claims to hide nothing', async () => {
    const { repo: r } = repo(rows(3, 'ev-a'));
    const out = await r.listForOrg(ctx);
    expect(out.rows).toHaveLength(3);
    expect(out.sourceFiltered).toBe(false);
    expect(out.scope).toBe('tenant-attributed');
  });

  it('WITH a source it filters IN THE QUERY — not over a page the caller was already given', async () => {
    const { repo: r, captured } = repo([...rows(2, 'ev-a'), ...rows(2, 'ev-b')]);
    const out = await r.listForOrg(ctx, { endpointId: 'ev-b' });
    expect(captured[0].endpointId).toBe('ev-b'); // the whole point: the database narrows, not the screen
    expect(out.rows.every((d) => d.endpointId === 'ev-b')).toBe(true);
  });

  it('…and says WHAT the view covers, separately from whether it was narrowed', async () => {
    /**
     * The first version reported one flag, `excludesUnattributed`, which meant "a filter was applied" and was read
     * as "unattributed rows were excluded" — two different claims under one name, and it said `false` on the
     * org-wide read although genuinely unmatched rows are absent there too. They live in the platform's own
     * collection: a delivery matching no source has no defensible tenant owner.
     */
    const { repo: r } = repo(rows(1, 'ev-a'));
    const out = await r.listForOrg(ctx, { endpointId: 'ev-a' });
    expect(out.scope).toBe('tenant-attributed');
    expect(out.sourceFiltered).toBe(true);
  });

  it('ANSWERS whether another page exists rather than leaving a full page to be guessed from', async () => {
    const { repo: r } = repo(rows(5, 'ev-a'));
    expect((await r.listForOrg(ctx, { limit: 3 })).hasMore).toBe(true);
    expect((await r.listForOrg(ctx, { limit: 50 })).hasMore).toBe(false);
  });

  it('a malformed source id THROWS — dropping the filter would answer "narrow this" by widening it', async () => {
    /**
     * The first version skipped an out-of-grammar id, and THIS TEST asserted the skip and passed — a fail-open
     * confirmed as though it were fail-closed. An absent filter does not match nothing; it matches everything.
     */
    const { repo: r, captured } = repo(rows(2, 'ev-a'));
    await expect(r.listForOrg(ctx, { endpointId: '{"$ne":null}' } as never)).rejects.toThrow(/well-formed/);
    expect(captured).toHaveLength(0); // and nothing was queried at all
  });

  it('a cursor id of the WRONG TYPE is refused — in Mongo it would silently match nothing', async () => {
    /**
     * This is the finding that reopened the round. Mongo brackets comparisons by BSON type: `{_id: {$lt: <string>}}`
     * does not compare against an ObjectId or a BinData — it matches NOTHING. So a wrong-typed cursor half does not
     * error; it drops every tied row, which is exactly the loss the tie-break exists to prevent, arriving through
     * the mechanism meant to fix it. A declared `beforeId: string` does not prevent this: it is erased at runtime,
     * and the value comes off a query string.
     */
    const { repo: r, captured } = repo(rows(2, 'ev-a'));
    const t = new Date();
    for (const bad of [123, { $ne: null }, 'd1', 'evt-nothex0000000000000000', `evt-${'0'.repeat(25)}`]) {
      await expect(r.listForOrg(ctx, { before: t, beforeId: bad as never })).rejects.toThrow(/correlation id/);
    }
    expect(captured).toHaveLength(0);
  });

  it('and the shape it demands is the one the generator MINTS — one rule, not two spellings', () => {
    // If these ever diverge, every cursor the system issues is rejected by the check meant to protect it.
    for (let i = 0; i < 20; i++) expect(isCorrelationId(newCorrelationId())).toBe(true);
  });

  it('a bad LIMIT is refused, not silently turned into a good one', async () => {
    /**
     * The same defect class as the malformed `endpointId` that used to drop its filter: `Math.floor(x) || 50`
     * answered a caller's `0` with 50, and a NaN the same way. A caller error read back as a default is how a
     * paging bug hides — the page is simply a different size than the caller believes.
     */
    const { repo: r, captured } = repo(rows(3, 'ev-a'));
    for (const bad of [0, -1, 1.5, NaN, Infinity, '10' as never]) {
      await expect(r.listForOrg(ctx, { limit: bad as number })).rejects.toBeInstanceOf(InvalidPagingError);
    }
    expect(captured).toHaveLength(0);
    // …while the upper CLAMP is a documented contract, not a silent correction: 500 asked, 200 served.
    expect((await r.listForOrg(ctx, { limit: 500 })).rows).toHaveLength(3);
  });

  it('the TIME half of the cursor is type-checked too, not only the id half', async () => {
    const { repo: r } = repo(rows(2, 'ev-a'));
    for (const bad of ['2026-08-31T09:00:00.000Z', 0, new Date('nope')]) {
      await expect(r.listForOrg(ctx, { before: bad as never, beforeId: cid(1) }))
        .rejects.toBeInstanceOf(InvalidPagingError);
    }
  });

  it('an index-creation failure DEGRADES the read instead of failing it', async () => {
    /**
     * Ensuring indexes on the read path fixed a real gap and introduced a worse fault: a `createIndex` that fails
     * on permissions or a blip then failed the READ — a query that would merely have been slow became a 500. A
     * bounded page served by a slow plan beats a delivery log that is down.
     */
    const { repo: r, indexes } = repo(rows(2, 'ev-a'));
    (r as never as { orgStore: { for: () => { collection: () => { createIndex: () => Promise<never> } } } })
      .orgStore.for().collection().createIndex = () => Promise.reject(new Error('not authorized'));
    const warn = jest.spyOn((r as never as { logger: { warn: (m: string) => void } }).logger, 'warn')
      .mockImplementation(() => undefined);
    const out = await r.listForOrg(ctx);
    expect(out.rows).toHaveLength(2);          // the read still answers
    expect(warn).toHaveBeenCalled();            // and the failure is reported, never swallowed (§3.7)
    expect(indexes).toHaveLength(0);
  });

  it('half a cursor is refused — `before` alone steps over rows sharing its millisecond', async () => {
    const { repo: r } = repo(rows(2, 'ev-a'));
    await expect(r.listForOrg(ctx, { before: new Date() })).rejects.toThrow(/both/);
    await expect(r.listForOrg(ctx, { beforeId: cid(1) })).rejects.toThrow(/both/);
  });
});

describe('paging does not step over a tie (2026-08-31)', () => {
  /**
   * Two deliveries can share a `receivedAt` to the millisecond, and a plain `$lt` on time walks straight over the
   * second one — a row silently missing from a page, which is the same false-empty this change exists to prevent,
   * one layer down. The cursor is therefore a keyset: time, or the same time with a smaller id.
   */
  const SAME = new Date('2026-08-31T09:00:00.000Z');
  const cid = (n: number) => `evt-${String(n).padStart(24, '0')}`;
  /**
   * The tied rows are stored in the WRONG order on purpose. With them already newest-first, a sort that had lost
   * its `_id` tie-break still produced the right answer — ties kept their input order and the test passed on
   * code that had thrown the tie-break away. A mutation sweep found it: the single most important property of
   * this change was unasserted because the fixture was doing the work (2026-08-31).
   */
  const tie = [
    { _id: cid(2), orgId: 'o1', endpointId: 'ev-a', receivedAt: SAME },
    { _id: cid(3), orgId: 'o1', endpointId: 'ev-a', receivedAt: SAME },
    { _id: cid(1), orgId: 'o1', endpointId: 'ev-a', receivedAt: new Date(SAME.getTime() - 1000) },
  ];

  function pager(all: Array<Record<string, unknown>>) {
    const maxTimes: number[] = [];
    const coll = {
      createIndex: async () => undefined,
      find: (f: Record<string, unknown>) => {
        let out = all.slice();
        const or = f.$or as Array<Record<string, never>> | undefined;
        if (or) {
          out = out.filter((d) => or.some((c) => {
            const rc = c.receivedAt as unknown;
            if (rc && typeof rc === 'object' && '$lt' in (rc as object)) return (d.receivedAt as Date) < (rc as { $lt: Date }).$lt;
            const idc = c._id as { $lt?: string } | undefined;
            return (d.receivedAt as Date).getTime() === (rc as Date).getTime()
              && (idc?.$lt === undefined || (typeof d._id === typeof idc.$lt && (d._id as string) < idc.$lt));
          }));
        }
        // Same honesty as the fake above: honour the sort, never coerce `_id` to make a comparison succeed.
        return { sort: (spec: Record<string, number>) => {
          const keys = Object.keys(spec);
          out.sort((a, b) => {
            for (const k of keys) {
              const av = a[k] as unknown; const bv = b[k] as unknown;
              if (av === bv) continue;
              if (typeof av !== typeof bv) throw new Error(`sort compared ${typeof av} with ${typeof bv} on ${k}`);
              const d = av instanceof Date ? av.getTime() - (bv as Date).getTime() : ((av as never) < (bv as never) ? -1 : 1);
              if (d !== 0) return spec[k] < 0 ? -d : d;
            }
            return 0;
          });
          return { limit: (n: number) => ({ maxTimeMS: (ms: number) => { maxTimes.push(ms); return { toArray: async () => out.slice(0, n) }; } }) };
        } };
      },
    };
    return new IngestDeliveryRepo({ for: () => ({ collection: () => coll }) } as never, {} as never);
  }

  it('walks a tie spanning MORE than two pages, and takes its cursor from the last RETURNED row', async () => {
    /**
     * Two extra shapes the reviewer named (round 3): a tie longer than one page boundary, and the `limit + 1`
     * lookahead. The cursor must come from the last row actually RETURNED — taking it from the extra lookahead
     * row would step one row too far and drop it.
     */
    const many = [2, 4, 1, 3].map((n) => ({ _id: cid(n), orgId: 'o1', endpointId: 'ev-a', receivedAt: SAME }));
    const r = pager(many);
    const ctx = { orgId: 'o1' } as never;
    const seen: string[] = [];
    let cursor: { before: Date; beforeId: string } | undefined;
    for (let page = 0; page < 4; page++) {
      const out = await r.listForOrg(ctx, { limit: 1, ...(cursor ?? {}) });
      seen.push(...out.rows.map((d) => String(d._id)));
      const last = out.rows[out.rows.length - 1];
      if (!out.hasMore || !last) break;
      cursor = { before: last.receivedAt as Date, beforeId: String(last._id) };
    }
    expect(seen).toEqual([cid(4), cid(3), cid(2), cid(1)]); // every row once, none twice, all sharing one instant
  });

  it.each([
    ['stored oldest-id-first', [0, 1, 2]],
    ['stored newest-id-first', [1, 0, 2]],
  ])('walks every row across pages including the tie — %s', async (_name, order) => {
    // Two permutations, so a stable input order cannot satisfy the assertion by accident (review, round 9).
    const r = pager(order.map((i) => tie[i]));
    const ctx = { orgId: 'o1' } as never;
    const first = await r.listForOrg(ctx, { limit: 1 });
    expect(first.rows.map((d) => d._id)).toEqual([cid(3)]);
    const last = first.rows[first.rows.length - 1];
    const second = await r.listForOrg(ctx, { limit: 1, before: last.receivedAt as Date, beforeId: last._id });
    // Without the id tie-break this is cid(1) — cid(2) vanishes although it exists.
    expect(second.rows.map((d) => d._id)).toEqual([cid(2)]);
  });
});
