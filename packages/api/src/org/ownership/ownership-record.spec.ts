import {
  LEASE_STALE_MS, OP_MAX_AGE_MS, QUIET_WINDOW_MS, RECEIPTS_KEPT, LEDGER_WRITE_STATES, UNRESOLVED_WRITE_STATES, TAKEOVER_BLOCKING_WRITE_STATES,
  MalformedClaimError, azureRefFromId, buildOp, capturePrior, compensationFor, dispatchAcceptance, hasUnresolvedWrite, hasTakeoverBlockingWrite, blocksTakeover,
  leaseIsLive, leaseIsStale, maxAgeFor, normalizeClaim, pushReceipt, quietWindowEndsAt, receiptFor, renewalAllowed,
  type Acceptance, type ClaimView, type LedgerWrite, type LedgerWriteState, type OpRecord, type OpRequest, type PriorShape, type Receipt,
} from './ownership-record';

const ID = '/subscriptions/11111111-2222-3333-4444-555555555555/resourcegroups/rg-one/providers/microsoft.compute/virtualmachines/box-1';
const AZURE = azureRefFromId(ID)!;
const NOW = new Date('2026-10-27T12:00:00.000Z');
const ago = (ms: number) => new Date(NOW.getTime() - ms);
const ORG = 'orgA';
const OTHER = 'orgB';
const REQUESTS: OpRequest[] = ['adopt', 'release', 'readopt'];

const write = (state: LedgerWriteState, over: Partial<LedgerWrite> = {}): LedgerWrite => ({
  seq: 0, kind: 'vm-tags-merge', resourceId: ID, intent: { managedBy: 'x' }, state, issueBy: ago(60_000), ...over,
});

const opOf = (over: Partial<OpRecord> = {}): OpRecord => ({
  id: 'op-1', request: 'adopt', attempt: 'att-1', step: 3, phase: 'children',
  startedAt: ago(60_000), renewedAt: ago(10_000), maxAgeAt: maxAgeFor(ago(60_000)),
  actor: 'user-1', target: {}, prior: { state: 'absent' }, writes: [], ...over,
});

const base = { _id: ID, accountId: 'acc-1', azure: AZURE, nonce: 'att-1', claimedAt: ago(10_000), receipts: [] as Receipt[], legacy: false };
const view = (over: Partial<ClaimView>): ClaimView => ({ ...base, orgId: ORG, gen: 4, state: 'confirmed', ...over }) as ClaimView;
const opView = (op: OpRecord, orgId = ORG): ClaimView => view({ state: 'op', orgId, op });
const accept = (doc: ClaimView | null, request: OpRequest, orgId = ORG) => dispatchAcceptance({ doc, request, orgId, now: NOW });

describe('lease rules', () => {
  it('constants are the design values', () => {
    expect(LEASE_STALE_MS).toBe(5 * 60_000);
    expect(OP_MAX_AGE_MS).toBe(30 * 60_000);
    expect(QUIET_WINDOW_MS).toBe(30 * 60_000);
    expect(RECEIPTS_KEPT).toBe(5);
  });
  it('maxAgeAt is startedAt + 30 minutes', () => {
    expect(maxAgeFor(NOW).getTime() - NOW.getTime()).toBe(30 * 60_000);
  });
  it('a lease renewed exactly 5 minutes ago is still live; one millisecond older is stale', () => {
    expect(leaseIsStale(opOf({ renewedAt: ago(LEASE_STALE_MS) }), NOW)).toBe(false);
    expect(leaseIsStale(opOf({ renewedAt: ago(LEASE_STALE_MS + 1) }), NOW)).toBe(true);
  });
  it('the lease is stale at maxAgeAt even when freshly renewed, and renewal stops at the same instant', () => {
    const op = opOf({ renewedAt: ago(1_000), maxAgeAt: new Date(NOW.getTime() + 1) });
    expect(leaseIsStale(op, NOW)).toBe(false);
    expect(renewalAllowed(op, NOW)).toBe(true);
    const at = opOf({ renewedAt: ago(1_000), maxAgeAt: NOW });
    expect(leaseIsStale(at, NOW)).toBe(true);
    expect(renewalAllowed(at, NOW)).toBe(false);
  });
  it('an ended attempt is not live even with a fresh renewal', () => {
    expect(leaseIsLive(opOf({ attempt: 'none', renewedAt: ago(1) }), NOW)).toBe(false);
    expect(leaseIsLive(opOf(), NOW)).toBe(true);
  });
  it('the quiet window ends 30 minutes after issueBy', () => {
    const w = write('unknown', { issueBy: NOW });
    expect(quietWindowEndsAt(w).getTime() - NOW.getTime()).toBe(30 * 60_000);
  });
  it.each(LEDGER_WRITE_STATES)('write state %s is unresolved exactly when it is issuing, accepted or unknown', (s) => {
    expect(hasUnresolvedWrite({ writes: [write(s)] })).toBe(UNRESOLVED_WRITE_STATES.includes(s));
  });
  it('an unresolved write anywhere in the ledger counts, resolved ones around it do not hide it', () => {
    expect(hasUnresolvedWrite({ writes: [write('verified'), write('unknown', { seq: 1 }), write('landed', { seq: 2 })] })).toBe(true);
    expect(hasUnresolvedWrite({ writes: [write('verified'), write('rejected', { seq: 1 }), write('unsent', { seq: 2 })] })).toBe(false);
    expect(hasUnresolvedWrite({ writes: [] })).toBe(false);
  });
});

describe('acceptance dispatch — every row of design §13.6.1', () => {
  describe.each(REQUESTS)('request %s', (request) => {
    it('absent → start, prior absent', () => {
      expect(accept(null, request)).toEqual({ action: 'start', prior: { state: 'absent' }, observed: null });
    });
    it.each(['unclaimed', 'released'] as const)('%s of ANOTHER organization → start (acquirable exactly as absent), prior carries that owner', (state) => {
      const doc = view({ state, orgId: OTHER, accountId: undefined, gen: 2 });
      const a = accept(doc, request);
      expect(a).toMatchObject({ action: 'start', prior: { state, orgId: OTHER } });
    });
    it.each(['unclaimed', 'released'] as const)('%s of the SAME organization → start', (state) => {
      expect(accept(view({ state, orgId: ORG }), request).action).toBe('start');
    });
    it('confirmed, owner O → start with prior confirmed', () => {
      expect(accept(view({ state: 'confirmed' }), request)).toMatchObject({ action: 'start', prior: { state: 'confirmed', orgId: ORG, accountId: 'acc-1' } });
    });
    it('confirmed, another organization → refused-other-org, and the answer carries nothing about the other organization', () => {
      const a = accept(view({ state: 'confirmed', orgId: OTHER }), request);
      expect(a).toEqual({ action: 'refused-other-org' });
    });
    it('op of another organization → refused-other-org whatever its lease or ledger', () => {
      for (const op of [opOf(), opOf({ renewedAt: ago(LEASE_STALE_MS * 2) }), opOf({ attempt: 'none' }), opOf({ writes: [write('unknown')] })]) {
        expect(accept(opView(op, OTHER), request)).toEqual({ action: 'refused-other-org' });
      }
    });
  });

  // live / stale-by-renewal / stale-by-maxAge / ended   ×   ledger   ×   op.request   ×   asking request
  type Lease = 'live' | 'stale-renewal' | 'stale-maxage' | 'ended';
  const leaseOps: Record<Lease, Partial<OpRecord>> = {
    live: {},
    'stale-renewal': { renewedAt: ago(LEASE_STALE_MS + 1) },
    'stale-maxage': { renewedAt: ago(1_000), maxAgeAt: NOW },
    ended: { attempt: 'none' },
  };
  const ledgers: Record<string, LedgerWrite[]> = {
    none: [],
    'resolved only': [write('verified'), write('landed', { seq: 1 }), write('rejected', { seq: 2 }), write('unsent', { seq: 3 }), write('unknown-abandoned', { seq: 4 })],
    issuing: [write('issuing')],
    accepted: [write('accepted', { kind: 'disk-tags' })],
    unknown: [write('unknown')],
    'resolved then unknown': [write('verified'), write('unknown', { seq: 1, kind: 'ip-tags' })],
  };
  // build step 4, rule a: an `accepted` poller does NOT block a takeover (the takeover resumes it first); `issuing` and `unknown` do
  const unresolved = (name: string) => !['none', 'resolved only', 'accepted'].includes(name);

  describe.each(Object.keys(leaseOps) as Lease[])('op of the SAME organization, lease %s', (lease) => {
    describe.each(Object.keys(ledgers))('ledger: %s', (ledgerName) => {
      describe.each(REQUESTS)('held request %s', (held) => {
        it.each(REQUESTS)(`asked %s → the §13.6.1 row`, (asked) => {
          const op = opOf({ request: held, writes: ledgers[ledgerName], ...leaseOps[lease] });
          const a = accept(opView(op), asked);
          if (lease === 'live') {
            expect(a).toEqual({ action: 'in-progress', operationId: 'op-1', request: held });
          } else if (unresolved(ledgerName)) {
            expect(a).toMatchObject({ action: 'unresolved-write', operationId: 'op-1' });
            const latest = Math.max(...ledgers[ledgerName].filter((w) => TAKEOVER_BLOCKING_WRITE_STATES.includes(w.state)).map((w) => quietWindowEndsAt(w).getTime()));
            expect((a as Extract<Acceptance, { action: 'unresolved-write' }>).resolvableAt!.getTime()).toBe(latest);
          } else if (asked === held) {
            expect(a).toMatchObject({ action: 'takeover' });
            expect((a as Extract<Acceptance, { action: 'takeover' }>).observed.op.id).toBe('op-1');
          } else {
            expect(a).toEqual({ action: 'other-kind', operationId: 'op-1', heldRequest: held });
          }
        });
      });
    });
  });

  it('an adopt request takes over an unfinished adopt whatever op.kind it resolved to (OP-16)', () => {
    for (const kind of [undefined, 'adopt', 'repair'] as const) {
      const a = accept(opView(opOf({ request: 'adopt', kind, attempt: 'none' })), 'adopt');
      expect(a.action).toBe('takeover');
    }
  });

  // build step 4, planner rule (a): the only unresolved entries being `accepted` pollers is NOT a block — the takeover resumes them first
  it.each(['issuing', 'accepted', 'unknown'] as const)('blocksTakeover: %s', (s) => {
    expect(blocksTakeover(write(s))).toBe(s !== 'accepted');
    expect(hasUnresolvedWrite({ writes: [write(s)] })).toBe(true); // still unresolved: a TERMINAL step refuses it
  });
  it('a stale attempt whose only unresolved entry is an accepted poller is taken over (same request) or told to finish the other kind first', () => {
    const op = opOf({ request: 'adopt', attempt: 'none', writes: [write('verified'), write('accepted', { seq: 1, kind: 'disk-tags' })] });
    expect(accept(opView(op), 'adopt').action).toBe('takeover');
    expect(accept(opView(op), 'release')).toEqual({ action: 'other-kind', operationId: 'op-1', heldRequest: 'adopt' });
  });
  it('an accepted poller beside an unknown write still blocks (the unknown one decides)', () => {
    const op = opOf({ attempt: 'none', writes: [write('accepted', { kind: 'disk-tags' }), write('unknown', { seq: 1 })] });
    expect(accept(opView(op), 'adopt').action).toBe('unresolved-write');
  });

  it('a live lease with a write in flight is "in progress", not "unresolved": an attempt is running', () => {
    expect(accept(opView(opOf({ writes: [write('issuing')] })), 'adopt').action).toBe('in-progress');
  });

  it('property sweep: takeover only for same org + same request + not live + no unresolved write; start never over an op', () => {
    for (const lease of Object.keys(leaseOps) as Lease[]) for (const ledger of Object.keys(ledgers)) for (const held of REQUESTS) for (const asked of REQUESTS) for (const org of [ORG, OTHER]) {
      const op = opOf({ request: held, writes: ledgers[ledger], ...leaseOps[lease] });
      const a = accept(opView(op), asked, org);
      expect(a.action).not.toBe('start');
      if (a.action === 'takeover') {
        expect(org).toBe(ORG);
        expect(asked).toBe(held);
        expect(leaseIsLive(op, NOW)).toBe(false);
        expect(hasTakeoverBlockingWrite(op)).toBe(false);
      }
      if (org === OTHER) expect(a).toEqual({ action: 'refused-other-org' });
    }
  });

  it('an op-state document without op is malformed, never silently started over', () => {
    expect(() => accept({ ...view({ state: 'op' }), op: undefined }, 'adopt')).toThrow(MalformedClaimError);
  });
});

describe('legacy documents (today\'s pending / adopting / confirmed) normalise as §13.6.1 says', () => {
  const legacy = (state: string, over: Record<string, unknown> = {}) => ({
    _id: ID, orgId: ORG, accountId: 'acc-1', state, nonce: '1700000000000-abc12345', claimedAt: ago(60_000), ...over,
  });

  it('pending → an unfinished adopt, phase unknown, with one synthetic unknown write issued at claimedAt', () => {
    const v = normalizeClaim(legacy('pending'));
    expect(v).toMatchObject({ legacy: true, state: 'op', gen: 0, orgId: ORG });
    expect(v.op).toMatchObject({ request: 'adopt', phase: 'legacy-unknown', attempt: '1700000000000-abc12345', prior: { state: 'absent' } });
    expect(v.op!.id).toBe('legacy:1700000000000-abc12345');
    expect(v.op!.writes).toHaveLength(1);
    expect(v.op!.writes[0]).toMatchObject({ state: 'unknown', issueBy: v.claimedAt });
    expect(v.azure).toEqual(AZURE);
  });
  it('adopting → the same view, but its prior was a confirmed document', () => {
    const v = normalizeClaim(legacy('adopting'));
    expect(v.op!.prior).toMatchObject({ state: 'confirmed', orgId: ORG });
  });
  it('confirmed without gen → a confirmed view at generation 0, flagged legacy, nonce kept for the compare-and-set', () => {
    const v = normalizeClaim(legacy('confirmed'));
    expect(v).toMatchObject({ legacy: true, state: 'confirmed', gen: 0, nonce: '1700000000000-abc12345' });
    expect(v.op).toBeUndefined();
  });
  it('a fresh legacy pending claim reads as a live lease (in progress), an old one as an unresolved write', () => {
    const fresh = normalizeClaim(legacy('pending', { claimedAt: ago(10_000) }));
    expect(accept(fresh, 'adopt').action).toBe('in-progress');
    const old = normalizeClaim(legacy('pending', { claimedAt: ago(20 * 60_000) }));
    const a = accept(old, 'adopt');
    expect(a).toMatchObject({ action: 'unresolved-write' });
    expect((a as Extract<Acceptance, { action: 'unresolved-write' }>).resolvableAt!.getTime()).toBe(old.claimedAt.getTime() + QUIET_WINDOW_MS);
  });
  it('a legacy pending claim is never "taken over" directly: the other request kinds see the unresolved write too', () => {
    const old = normalizeClaim(legacy('adopting', { claimedAt: ago(40 * 60_000) }));
    for (const r of REQUESTS) expect(accept(old, r).action).toBe('unresolved-write');
  });
  it('legacy documents of another organization are refused whatever their state', () => {
    for (const s of ['pending', 'adopting', 'confirmed']) expect(accept(normalizeClaim(legacy(s)), 'adopt', OTHER)).toEqual({ action: 'refused-other-org' });
  });
  it('a same-organization legacy confirmed document starts an operation', () => {
    expect(accept(normalizeClaim(legacy('confirmed')), 'release')).toMatchObject({ action: 'start', prior: { state: 'confirmed' } });
  });
  it('the ARM id is parsed case-insensitively into azure.*', () => {
    expect(azureRefFromId(ID.toUpperCase())).toMatchObject({ subscriptionId: '11111111-2222-3333-4444-555555555555'.toUpperCase(), resourceGroup: 'RG-ONE', name: 'BOX-1' });
    expect(azureRefFromId('/subscriptions/x/resourcegroups/y')).toBeNull();
  });
});

describe('hostile stored documents are refused, not guessed at', () => {
  const good = () => ({
    _id: ID, orgId: ORG, accountId: 'acc-1', gen: 2, state: 'op', nonce: 'att-1', claimedAt: ago(1_000), azure: AZURE,
    op: { ...opOf({ writes: [write('unknown')] }) }, receipts: [] as unknown[],
  });
  it('the good fixture normalises (guards the table below)', () => {
    expect(normalizeClaim(good())).toMatchObject({ legacy: false, state: 'op', gen: 2 });
  });
  it.each(['adopt', 'repair', 'recover-a', 'recover-b'])('op.kind %s is a stored kind (tag-drift recovery adds recover-a and recover-b, design §14.4)', (kind) => {
    const d = good() as unknown as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- a deliberately untyped hostile document
    d.op.kind = kind;
    expect(normalizeClaim(d).op?.kind).toBe(kind);
  });
  it.each(['Recover-A', 'recover', 'recover-c', '', 7, null])('op.kind %p is malformed (a present-but-wrong kind is never coerced)', (kind) => {
    const d = good() as unknown as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- a deliberately untyped hostile document
    d.op.kind = kind;
    expect(() => normalizeClaim(d)).toThrow();
  });
  type Doc = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- a deliberately untyped hostile document
  const cases: Array<[string, (d: Doc) => void]> = [
    ['no _id', (d) => { delete d._id; }],
    ['empty _id', (d) => { d._id = ''; }],
    ['no orgId', (d) => { delete d.orgId; }],
    ['null orgId', (d) => { d.orgId = null; }],
    ['empty orgId', (d) => { d.orgId = ''; }],
    ['numeric orgId', (d) => { d.orgId = 5; }],
    ['unknown state', (d) => { d.state = 'frozen'; }],
    ['no state', (d) => { delete d.state; }],
    ['no nonce', (d) => { delete d.nonce; }],
    ['no claimedAt', (d) => { delete d.claimedAt; }],
    ['claimedAt as string', (d) => { d.claimedAt = '2026-10-27'; }],
    ['claimedAt invalid date', (d) => { d.claimedAt = new Date(NaN); }],
    ['gen missing on a non-legacy state', (d) => { delete d.gen; }],
    ['gen NaN', (d) => { d.gen = NaN; }],
    ['gen Infinity', (d) => { d.gen = Infinity; }],
    ['gen negative', (d) => { d.gen = -1; }],
    ['gen fractional', (d) => { d.gen = 1.5; }],
    ['gen too large for an exact integer', (d) => { d.gen = 2 ** 60; }],
    ['gen as string', (d) => { d.gen = '2'; }],
    ['no azure', (d) => { delete d.azure; }],
    ['azure without resourceId', (d) => { d.azure = { name: 'x' }; }],
    ['no accountId on op', (d) => { delete d.accountId; }],
    ['accountId wrong type', (d) => { d.accountId = 7; }],
    ['state op without op', (d) => { delete d.op; }],
    ['op present in state confirmed', (d) => { d.state = 'confirmed'; }],
    ['op as array', (d) => { d.op = []; }],
    ['op.id missing', (d) => { delete d.op.id; }],
    ['op.request unknown', (d) => { d.op.request = 'repair'; }],
    ['op.kind unknown', (d) => { d.op.kind = 'nuke'; }],
    ['op.attempt empty', (d) => { d.op.attempt = ''; }],
    ['op.step negative', (d) => { d.op.step = -1; }],
    ['op.step NaN', (d) => { d.op.step = NaN; }],
    ['op.phase unknown', (d) => { d.op.phase = 'whenever'; }],
    ['op.renewedAt missing', (d) => { delete d.op.renewedAt; }],
    ['op.maxAgeAt invalid date', (d) => { d.op.maxAgeAt = new Date('nope'); }],
    ['op.actor missing', (d) => { delete d.op.actor; }],
    ['op.target null', (d) => { d.op.target = null; }],
    ['op.prior missing', (d) => { delete d.op.prior; }],
    ['op.prior unknown state', (d) => { d.op.prior = { state: 'op' }; }],
    ['op.writes not an array', (d) => { d.op.writes = {}; }],
    ['op.writes missing', (d) => { delete d.op.writes; }],
    ['a write with an unknown state', (d) => { d.op.writes[0].state = 'maybe'; }],
    ['a write with an unknown kind', (d) => { d.op.writes[0].kind = 'nic-tags'; }],
    ['a write without issueBy', (d) => { delete d.op.writes[0].issueBy; }],
    ['a write with a negative seq', (d) => { d.op.writes[0].seq = -1; }],
    // build step 2: the ledger fields a successor reads back (a present-but-wrong field is malformed, never coerced)
    ['a write with a non-object intent', (d) => { d.op.writes[0].intent = 'merge'; }],
    ['a write with an array intent', (d) => { d.op.writes[0].intent = []; }],
    ['a write without intent', (d) => { delete d.op.writes[0].intent; }],
    ['a write with an empty bodyHash', (d) => { d.op.writes[0].bodyHash = ''; }],
    ['a write with a numeric bodyHash', (d) => { d.op.writes[0].bodyHash = 7; }],
    ['a write with an empty poller', (d) => { d.op.writes[0].poller = ''; }],
    ['a write with a non-string poller', (d) => { d.op.writes[0].poller = { state: 'running' }; }],
    ['a write with issuedAt as a string', (d) => { d.op.writes[0].issuedAt = '2026-10-27'; }],
    ['a write with an invalid resolvedAt', (d) => { d.op.writes[0].resolvedAt = new Date(NaN); }],
    ['a write with throttled as a string', (d) => { d.op.writes[0].throttled = 'true'; }],
    ['a write with a non-object answer', (d) => { d.op.writes[0].answer = 429; }],
    ['a write answer with a fractional status', (d) => { d.op.writes[0].answer = { status: 429.5 }; }],
    ['a write answer with an empty reason', (d) => { d.op.writes[0].answer = { reason: '' }; }],
    ['resolved-settled without evidence', (d) => { d.op.writes[0].state = 'resolved-settled'; d.op.writes[0].resolvedAt = NOW; }],
    ['resolved-settled with null evidence', (d) => { d.op.writes[0].state = 'resolved-settled'; d.op.writes[0].resolvedAt = NOW; d.op.writes[0].evidence = null; }],
    ['resolved-settled without resolvedAt', (d) => { d.op.writes[0].state = 'resolved-settled'; d.op.writes[0].evidence = { observed: 'ours' }; }],
    ['receipts not an array', (d) => { d.receipts = 'none'; }],
    ['a receipt with a missing outcome', (d) => { d.receipts = [{ opId: 'o', request: 'adopt', finishedAt: NOW }]; }],
    ['a legacy state carrying gen', (d) => { d.state = 'pending'; }],
    ['not an object', () => undefined],
  ];
  it.each(cases)('%s', (_name, mutate) => {
    const d = good() as Doc;
    if (_name === 'not an object') { expect(() => normalizeClaim(null)).toThrow(MalformedClaimError); expect(() => normalizeClaim([])).toThrow(MalformedClaimError); expect(() => normalizeClaim('x')).toThrow(MalformedClaimError); return; }
    mutate(d);
    expect(() => normalizeClaim(d)).toThrow(MalformedClaimError);
  });
  it('a fully populated ledger entry (poller, bodyHash, answer, throttled, evidence) reads back as written', () => {
    const d = good();
    d.op.writes = [write('accepted', { poller: '{"state":{"status":"running"}}', bodyHash: 'abc', issuedAt: NOW, answer: { status: 202 }, throttled: false }),
      write('resolved-settled', { seq: 1, resolvedAt: NOW, evidence: { observed: 'ours', tagNames: ['managedBy'] } })];
    const v = normalizeClaim(d);
    expect(v.op!.writes[0]).toMatchObject({ state: 'accepted', poller: '{"state":{"status":"running"}}', bodyHash: 'abc', answer: { status: 202 } });
    expect(v.op!.writes[1]).toMatchObject({ state: 'resolved-settled', evidence: { observed: 'ours' } });
    expect(hasUnresolvedWrite(v.op!)).toBe(true); // the accepted one
    expect(hasUnresolvedWrite({ writes: [v.op!.writes[1]] })).toBe(false); // resolved-settled is a RESOLVED state
  });
  it('a legacy pending document with an unparseable _id, or without accountId, is refused', () => {
    expect(() => normalizeClaim({ _id: 'not-an-arm-id', orgId: ORG, accountId: 'a', state: 'pending', nonce: 'n', claimedAt: NOW })).toThrow(MalformedClaimError);
    expect(() => normalizeClaim({ _id: ID, orgId: ORG, state: 'pending', nonce: 'n', claimedAt: NOW })).toThrow(MalformedClaimError);
    expect(() => normalizeClaim({ _id: ID, orgId: ORG, accountId: 'a', state: 'pending', nonce: 'n', claimedAt: 'yesterday' })).toThrow(MalformedClaimError);
  });
  it('unclaimed and released documents need no accountId (an observation fence / a tombstone)', () => {
    expect(normalizeClaim({ _id: ID, orgId: ORG, gen: 0, state: 'unclaimed', nonce: 'none', claimedAt: NOW, azure: AZURE, lastObservedAt: NOW })).toMatchObject({ state: 'unclaimed', lastObservedAt: NOW });
    expect(normalizeClaim({ _id: ID, orgId: ORG, gen: 3, state: 'released', nonce: 'none', claimedAt: NOW, azure: AZURE, releasedAt: NOW })).toMatchObject({ state: 'released', releasedAt: NOW });
  });
});

describe('receipts', () => {
  const r = (n: number): Receipt => ({ opId: `op-${n}`, request: 'adopt', outcome: 'confirmed', finishedAt: ago(n) });
  it('keeps the last five, oldest dropped first', () => {
    let list: Receipt[] = [];
    for (let n = 1; n <= 8; n++) list = pushReceipt(list, r(n));
    expect(list.map((x) => x.opId)).toEqual(['op-4', 'op-5', 'op-6', 'op-7', 'op-8']);
  });
  it('does not mutate its input', () => {
    const before: Receipt[] = [r(1)];
    pushReceipt(before, r(2));
    expect(before).toHaveLength(1);
  });
  it('a retry naming a finished operation id gets its receipt; an unknown id gets none', () => {
    const d = { receipts: [r(1), r(2)] };
    expect(receiptFor(d, 'op-2')).toEqual(r(2));
    expect(receiptFor(d, 'op-9')).toBeNull();
    expect(receiptFor(null, 'op-2')).toBeNull();
  });
});

describe('operation construction and prior capture', () => {
  it('buildOp starts at step 0, phase accepted, an empty ledger, maxAgeAt = start + 30 min', () => {
    const op = buildOp({ opId: 'op-9', request: 'release', attempt: 'att-9', actor: 'u', target: { mirrorId: 'm1' }, prior: { state: 'absent' }, now: NOW });
    expect(op).toMatchObject({ id: 'op-9', request: 'release', attempt: 'att-9', step: 0, phase: 'accepted', writes: [], target: { mirrorId: 'm1' } });
    expect(op.maxAgeAt.getTime() - op.startedAt.getTime()).toBe(OP_MAX_AGE_MS);
    expect(op.renewedAt).toEqual(op.startedAt);
    expect('admissionId' in op).toBe(false);
  });
  it('buildOp refuses a missing id, the reserved attempt "none", and a missing actor', () => {
    const ok = { opId: 'o', request: 'adopt' as const, attempt: 'a', actor: 'u', prior: { state: 'absent' } as PriorShape, now: NOW };
    expect(() => buildOp({ ...ok, opId: '' })).toThrow();
    expect(() => buildOp({ ...ok, attempt: 'none' })).toThrow();
    expect(() => buildOp({ ...ok, attempt: '' })).toThrow();
    expect(() => buildOp({ ...ok, actor: '' })).toThrow();
  });
  it('capturePrior records the shape replaced, including a previous owner of a released or unclaimed document', () => {
    expect(capturePrior(null)).toEqual({ state: 'absent' });
    expect(capturePrior(view({ state: 'released', orgId: OTHER, accountId: 'acc-x', releasedAt: ago(5) }))).toMatchObject({ state: 'released', orgId: OTHER, accountId: 'acc-x', releasedAt: ago(5) });
    expect(capturePrior(view({ state: 'unclaimed', orgId: OTHER, accountId: undefined, lastObservedAt: ago(7) }))).toMatchObject({ state: 'unclaimed', orgId: OTHER, lastObservedAt: ago(7) });
    expect(capturePrior(view({ state: 'confirmed' }))).toMatchObject({ state: 'confirmed', orgId: ORG, accountId: 'acc-1', nonce: 'att-1' });
  });
  it('capturePrior refuses a document in state op: an operation never starts on top of another', () => {
    expect(() => capturePrior(opView(opOf()))).toThrow();
  });
});

describe('the failed compensation shape (§13.6.1)', () => {
  it('absent → the document is removed', () => {
    expect(compensationFor({ state: 'absent' })).toEqual({ remove: true });
  });
  it('confirmed → state, owner and legacy fields restored, op removed', () => {
    const c = compensationFor({ state: 'confirmed', orgId: ORG, accountId: 'acc-1', nonce: 'n-old', claimedAt: ago(99) });
    expect(c).toEqual({ remove: false, unset: ['op'], set: { state: 'confirmed', orgId: ORG, accountId: 'acc-1', nonce: 'n-old', claimedAt: ago(99) } });
  });
  it('released → the previous (possibly other-organization) owner and the tombstone time come back', () => {
    const c = compensationFor({ state: 'released', orgId: OTHER, accountId: 'acc-x', releasedAt: ago(5), nonce: 'none', claimedAt: ago(5) });
    expect(c).toMatchObject({ remove: false, unset: ['op'], set: { state: 'released', orgId: OTHER, accountId: 'acc-x', releasedAt: ago(5) } });
  });
  it('unclaimed without accountId or lastObservedAt → those fields are unset rather than invented', () => {
    const c = compensationFor({ state: 'unclaimed', orgId: OTHER, nonce: 'none', claimedAt: ago(1) });
    expect(c).toMatchObject({ remove: false, unset: ['op', 'accountId', 'lastObservedAt'], set: { state: 'unclaimed', orgId: OTHER } });
    expect((c as { set: Record<string, unknown> }).set).not.toHaveProperty('accountId');
  });
  it('no compensation sets a value to undefined (the driver would store null)', () => {
    const priors: PriorShape[] = [
      { state: 'unclaimed', orgId: ORG, nonce: 'n', claimedAt: NOW },
      { state: 'released', orgId: ORG, nonce: 'n', claimedAt: NOW },
      { state: 'confirmed', orgId: ORG, accountId: 'a', nonce: 'n', claimedAt: NOW },
    ];
    for (const p of priors) {
      const c = compensationFor(p);
      if (!c.remove) for (const v of Object.values(c.set)) expect(v).not.toBeUndefined();
    }
  });
});
