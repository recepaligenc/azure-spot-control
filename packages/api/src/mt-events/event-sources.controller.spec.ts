import { BadRequestException, ForbiddenException, InternalServerErrorException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { EventSourcesController, repeatedQueryKeys } from './event-sources.controller';
import { InconsistentAccountStateError } from './event-sources.service';
import { OrgRolesGuard } from '../org/org-roles.guard';
import { InvalidPagingError } from './ingest-delivery.repo';
import { DELIVERY_QUERY_REFUSALS, DELIVERY_QUERY_REPEATED_KEYS } from '../../../contracts/src/testing/delivery-query-cases';

const ctx = { userId: 'u1', orgId: 'oeng', role: 'org-admin' } as never;

function make() {
  const sources = {
    list: jest.fn().mockResolvedValue([]),
    create: jest.fn().mockResolvedValue({ v: 1, source: { endpointId: 'es1' }, oneTimeSecret: 'shh' }),
    rotateKey: jest.fn().mockResolvedValue({ v: 1, source: { endpointId: 'es1' }, oneTimeSecret: 'new' }),
    disable: jest.fn().mockResolvedValue({ endpointId: 'es1', status: 'disabled' }),
  };
  const deliveryLog = { listForOrg: jest.fn().mockResolvedValue([]) };
  return { ctrl: new EventSourcesController(sources as never, deliveryLog as never), sources, deliveryLog };
}

describe('EventSourcesController — delegation (the mutating M5 surface, org-scoped)', () => {
  it('list delegates to the service with the org ctx', async () => {
    const { ctrl, sources } = make();
    await ctrl.list(ctx);
    expect(sources.list).toHaveBeenCalledWith(ctx);
  });

  it('create delegates the dto + ctx and returns the one-time secret envelope', async () => {
    const { ctrl, sources } = make();
    const res = await ctrl.create(ctx, { accountId: 'aeng', provider: 'azure', authMode: 'eventgrid-secret' } as never);
    expect(sources.create).toHaveBeenCalledWith(ctx, expect.objectContaining({ accountId: 'aeng' }));
    expect(res.oneTimeSecret).toBe('shh');
  });

  it('rotate + disable delegate with the path id', async () => {
    const { ctrl, sources } = make();
    await ctrl.rotate(ctx, 'es1');
    await ctrl.disable(ctx, 'es1');
    expect(sources.rotateKey).toHaveBeenCalledWith(ctx, 'es1');
    expect(sources.disable).toHaveBeenCalledWith(ctx, 'es1');
  });
});

// §5.5 negative-security: the wrong-role guard MUST deny a non-admin on the mutating routes (403, no side effect).
// We drive the actual OrgRolesGuard with the @OrgRoles('org-admin') metadata the controller declares.
describe('OrgRolesGuard on the mutating EventSource routes (§5.5 — wrong role → 403)', () => {
  const reflector = new Reflector();
  const guard = new OrgRolesGuard(reflector);

  function execCtx(role: string, handler: (...a: never[]) => unknown) {
    return {
      getHandler: () => handler,
      getClass: () => EventSourcesController,
      switchToHttp: () => ({ getRequest: () => ({ orgContext: { orgId: 'oeng', role } }) }),
    } as never;
  }

  it('DENIES an operator on create (403) — needs org-admin', () => {
    const handler = EventSourcesController.prototype.create;
    expect(() => guard.canActivate(execCtx('operator', handler))).toThrow(ForbiddenException);
  });

  it('DENIES a finops on rotate (403)', () => {
    const handler = EventSourcesController.prototype.rotate;
    expect(() => guard.canActivate(execCtx('finops', handler))).toThrow(ForbiddenException);
  });

  it('DENIES an auditor on disable (403)', () => {
    const handler = EventSourcesController.prototype.disable;
    expect(() => guard.canActivate(execCtx('auditor', handler))).toThrow(ForbiddenException);
  });

  it('ALLOWS an org-admin on create', () => {
    const handler = EventSourcesController.prototype.create;
    expect(guard.canActivate(execCtx('org-admin', handler))).toBe(true);
  });

  it('ALLOWS any member on the read-only list route (no @OrgRoles)', () => {
    const handler = EventSourcesController.prototype.list;
    expect(guard.canActivate(execCtx('auditor', handler))).toBe(true);
  });
});

describe('the delivery route rejects a malformed query at the boundary, never below it (2026-08-31)', () => {
  /**
   * The route is the trust boundary (§5.1), so an out-of-grammar value is a 400 HERE — not a repository throw that
   * surfaces as a 500, and not a silently dropped filter. The empty string is the case worth pinning: `?before=`
   * arrives as `''`, which a truthiness test reads as absent while a `!== undefined` test reads as present. Those
   * two disagreeing is what turned a malformed query into a crash — once by dereferencing an undefined date, and
   * once by handing the repository half a cursor it refuses.
   */
  // `async` deliberately: the handler validates SYNCHRONOUSLY and throws before it ever returns a promise (Nest's
  // filter turns either shape into the same 400), so a bare `.rejects` would miss the throw it is checking for.
  // A value `_id` can really hold: the minted correlation-id shape. A readable stand-in like 'd1' is not one, and
  // a fixture of an impossible shape is how a cursor-type bug survives a green suite.
  const CID = 'evt-0123456789abcdef01234567';
  const t = async (q: Record<string, string | undefined>) => {
    const { ctrl } = make();
    return ctrl.deliveries(ctx, q.endpointId, q.before, q.beforeId, q.limit);
  };

  it.each([
    ['an operator object as a source id', { endpointId: '{"$ne":null}' }, /endpointId/],
    ['an empty source id', { endpointId: '' }, /endpointId/],
    ['an unparseable date', { before: 'not-a-date', beforeId: CID }, /before/],
    ['an EMPTY date — present but invalid, not absent', { before: '', beforeId: CID }, /before/],
    ['half a cursor: time without id', { before: '2026-08-31T09:00:00.000Z' }, /both/],
    ['half a cursor: id without time', { beforeId: CID }, /both/],
    ['a cursor id of a shape `_id` cannot hold', { before: '2026-08-31T09:00:00.000Z', beforeId: 'd1' }, /beforeId/],
    ['a non-numeric limit', { limit: 'lots' }, /limit/],
  ])('400 on %s', async (_name, q, msg) => {
    // The CLASS, not only the message: a test asserting "something threw" passes on a 500 just as happily.
    await expect(t(q as never)).rejects.toBeInstanceOf(BadRequestException);
    await expect(t(q as never)).rejects.toThrow(msg);
  });

  it.each(DELIVERY_QUERY_REFUSALS.map((c) => [c.name, c.query] as [string, Record<string, string>]))(
    'refuses the SHARED case: %s', async (_n, query) => {
      /**
       * The table lives in `@idlezero/contracts` and the dev mock is tested against the SAME rows. Encoding the same
       * validation twice is two authorities and a drift risk: a mock that accepts what this route rejects teaches
       * a design that breaks when the mock comes off (review, 2026-08-31). Neither implementation is the
       * authority — the table is.
       */
      await expect(t(query as never)).rejects.toBeInstanceOf(BadRequestException);
    });

  it.each(DELIVERY_QUERY_REPEATED_KEYS.map((c) => [c.name, c.pairs] as [string, ReadonlyArray<readonly [string, string]>]))(
    'refuses a REPEATED key: %s', async (_n, pairs) => {
      /**
       * Nest hands a repeated key over as an ARRAY. Refused rather than resolved: there is no correct way to
       * guess which of two conflicting values the caller meant, and the dev mock reads the FIRST by default —
       * one surface narrowing where the other refuses is the drift this shared table exists to catch.
       */
      const q: Record<string, string | string[]> = {};
      for (const [k, v] of pairs) {
        const prev = q[k];
        q[k] = prev === undefined ? v : ([] as string[]).concat(prev, v);
      }
      const { ctrl } = make();
      const call = (async () => ctrl.deliveries(
        ctx, q.endpointId as never, q.before as never, q.beforeId as never, q.limit as never,
      ))();
      // The WIRING: the route really refuses. WHICH refusal fired is the predicate's own test below, so this
      // one does not depend on wording.
      await expect(call).rejects.toBeInstanceOf(BadRequestException);
    });

  it('the repeated-key guard is tested DIRECTLY, so its correctness does not rest on a message', () => {
    /**
     * The route-level assertion could only see a 400, and a 400 came out either way: an array coerces to `'a,b'`
     * and the comma fails the field's own charset, so removing the guard left the suite green. Asserting the
     * MESSAGE fixed that and coupled correctness to copy editing — a rename would break a test that is not
     * about wording. Testing the predicate is what makes the guard load-bearing (review, 2026-08-31).
     */
    expect(repeatedQueryKeys({ a: ['1', '2'], b: 'x', c: undefined })).toEqual(['a']);
    expect(repeatedQueryKeys({ a: 'x', b: undefined })).toEqual([]);
    expect(repeatedQueryKeys({ a: ['1', '2'], b: ['3', '4'] })).toEqual(['a', 'b']);
  });

  it('an inconsistent ACCOUNT surfaces as a 500 that says nothing about the account', async () => {
    /**
     * Two things, and only the boundary can do either. The STATUS: the caller sent a valid request and the
     * server found its own persisted state contradictory, so a 400 would tell a customer to fix something they
     * cannot see. The MESSAGE: the internal one names the account's shape, which is not a customer's business
     * (§5.4 — no internal state in a client-visible error).
     */
    const { ctrl, sources } = make();
    sources.create.mockRejectedValueOnce(new InconsistentAccountStateError('records neither a provider nor a well-formed Azure tenant'));
    const err = await ctrl.create(ctx, { accountId: 'a1', authMode: 'eventgrid-secret' } as never)
      .then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(InternalServerErrorException);
    /**
     * The SERIALIZED body, not the thrown message. Asserting the exception's message proves the boundary
     * replaced it; what a client actually receives is `getResponse()`, and those are not the same claim
     * (review, 2026-08-31). A stringify covers the shape whether Nest returns a string or an object.
     */
    /**
     * The EXACT body, not a denylist. `not.toMatch(/Azure tenant|provider/)` can only rule out the leaks I
     * happened to think of, and "nothing else internal" is precisely what a denylist cannot establish (review,
     * 2026-08-31). Asserting the whole shape means a new field cannot appear without this failing.
     */
    expect((err as InternalServerErrorException).getResponse()).toEqual({
      statusCode: 500,
      message: 'this account cannot own an event source; please contact support',
      error: 'Internal Server Error',
    });
  });

  it('…while an ordinary fault is not reclassified on the way out', async () => {
    const { ctrl, sources } = make();
    sources.create.mockRejectedValueOnce(new BadRequestException('no such account in this organization'));
    await expect(ctrl.create(ctx, { accountId: 'nope', authMode: 'eventgrid-secret' } as never))
      .rejects.toBeInstanceOf(BadRequestException);
  });

  it('a repository paging error still reaches the caller as a 400, not a 500', async () => {
    /**
     * The route validates first, so this catch is dead by construction TODAY. It exists because the repository
     * defends its own contract for every caller, and if the two layers ever drift the caller must still get the
     * 400 their input earned rather than a 500 from a layer they cannot see.
     */
    const { ctrl, deliveryLog } = make();
    deliveryLog.listForOrg.mockRejectedValueOnce(new InvalidPagingError('limit must be a whole number'));
    await expect(ctrl.deliveries(ctx, 'ev-a')).rejects.toBeInstanceOf(BadRequestException);
  });

  it('…including one thrown SYNCHRONOUSLY, before any promise exists', async () => {
    // `.catch()` on a returned promise misses a throw that happens before the promise does. `try`/`await` covers
    // both, and the boundary should not have to depend on the callee staying `async`.
    const { ctrl, deliveryLog } = make();
    deliveryLog.listForOrg.mockImplementationOnce(() => { throw new InvalidPagingError('limit'); });
    await expect(ctrl.deliveries(ctx, 'ev-a')).rejects.toBeInstanceOf(BadRequestException);
  });

  it('…but a genuine fault is NOT laundered into a 400', async () => {
    const { ctrl, deliveryLog } = make();
    deliveryLog.listForOrg.mockRejectedValueOnce(new Error('mongo is down'));
    await expect(ctrl.deliveries(ctx, 'ev-a')).rejects.not.toBeInstanceOf(BadRequestException);
  });

  it('and passes a well-formed query through as parsed values', async () => {
    const { ctrl, deliveryLog } = make();
    await ctrl.deliveries(ctx, 'ev-a', '2026-08-31T09:00:00.000Z', CID, '10');
    expect(deliveryLog.listForOrg).toHaveBeenCalledWith(ctx, {
      endpointId: 'ev-a', before: new Date('2026-08-31T09:00:00.000Z'), beforeId: CID, limit: 10,
    });
  });
});
