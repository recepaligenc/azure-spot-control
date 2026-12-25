/**
 * The tag-drift recovery proof (design/MULTI-TENANT-DESIGN.md §14.3), exhaustively: each of the seven conditions false
 * ALONE, all true for case A and for case B, every row of the tag-value table, the resource id matched without regard to
 * case and the instance id matched exactly, the order in which conditions are reported, and the second check
 * (`recheckBeforeWrite`) that runs under the per-VM mutex immediately before the send.
 */
import type { ReadoptRefusalReasonV1 } from '@idlezero/contracts';
import { ClaimRefusedBeforeWriteError } from '../../azure/azure-error';
import {
  CONDITION_OF, REFUSAL_WORDS, RecoveryRefusedBeforeWriteError, recheckBeforeWrite, recoveryPatch, recoveryProof, recoveryShape,
  type RecoveryAmbiguity, type RecoveryExpect, type RecoveryLive, type RecoveryReason, type RecoveryRow, type RecoveryScope,
} from './recovery-proof';

const NONCE = 'n' + 'a'.repeat(24);
const THEIRS = 'n' + 'f'.repeat(24);
const SUB = '11111111-2222-3333-4444-555555555555';
const ID = `/subscriptions/${SUB}/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/box`;
const OURS = 'spot-gatekeeper';

const row = (over: Partial<RecoveryRow> = {}): RecoveryRow => ({ quarantined: true, accountId: 'a1', azureId: ID, vmId: 'inst-1', priority: 'spot', ...over });
const scope = (over: Partial<RecoveryScope> = {}): RecoveryScope => ({ requestAccountId: 'a1', accountId: 'a1', subscriptionId: SUB, requestAzureId: ID, scopeRg: null, namePrefix: '', nonce: NONCE, ...over });
/** Case A by default: managedBy ours, spotOrg stripped, a spot machine. */
const live = (over: Partial<RecoveryLive> = {}): RecoveryLive => ({ azureId: ID, name: 'box', instanceId: 'inst-1', priority: 'spot', tags: { managedBy: OURS }, ...over });
/** Case B: no managedBy, an on-demand machine (and the row records on-demand). */
const caseB = (tags: Record<string, unknown> = {}) => ({ live: live({ priority: 'ondemand', tags }), row: row({ priority: 'ondemand' }) });

const proof = (r = row(), l = live(), s = scope(), amb: RecoveryAmbiguity = 'none') => recoveryProof(r, l, s, amb);
const refused = (v: ReturnType<typeof recoveryProof>) => (v.ok ? null : { condition: v.condition, reason: v.reason });

describe('recoveryProof — all seven conditions true', () => {
  it('case A: managedBy canonical ours, spotOrg stripped → recover-a (a spot box)', () => {
    expect(proof()).toEqual({ ok: true, kind: 'recover-a' });
  });
  it('case A on an ON-DEMAND box is still recover-a (the kind of the machine does not choose the shape, the managedBy marker does)', () => {
    expect(proof(row({ priority: 'ondemand' }), live({ priority: 'ondemand' }))).toEqual({ ok: true, kind: 'recover-a' });
  });
  it('case B: no managedBy, spotOrg absent, an on-demand machine the record also calls on-demand → recover-b', () => {
    const { live: l, row: r } = caseB();
    expect(proof(r, l)).toEqual({ ok: true, kind: 'recover-b' });
  });
  it('case B with our own canonical spotOrg still present → recover-b (spotOrg "absent or ours")', () => {
    const { live: l, row: r } = caseB({ spotOrg: NONCE });
    expect(proof(r, l)).toEqual({ ok: true, kind: 'recover-b' });
  });
  it('the mirror spelling the on-demand kind "on-demand" (create saga) or "ondemand" (worker) both match (D10)', () => {
    for (const mirrored of ['on-demand', 'ondemand']) {
      const { live: l } = caseB();
      expect(proof(row({ priority: mirrored }), l)).toEqual({ ok: true, kind: 'recover-b' });
    }
  });
  it('a row written before the priority field existed (absent) reads as the spot era, as the D10 rule says', () => {
    expect(proof(row({ priority: undefined }))).toEqual({ ok: true, kind: 'recover-a' });
  });
  it('the resource id is matched WITHOUT regard to case (ARM ids are case-insensitive), in all three places it appears', () => {
    const upper = ID.toUpperCase().replace('/SUBSCRIPTIONS/', '/subscriptions/');
    expect(proof(row({ azureId: upper }), live(), scope())).toEqual({ ok: true, kind: 'recover-a' });
    expect(proof(row(), live({ azureId: upper }), scope())).toEqual({ ok: true, kind: 'recover-a' });
    expect(proof(row(), live(), scope({ requestAzureId: upper }))).toEqual({ ok: true, kind: 'recover-a' });
    expect(proof(row(), live(), scope({ subscriptionId: SUB.toUpperCase() }))).toEqual({ ok: true, kind: 'recover-a' });
  });
  it('the resource-group scope is matched without regard to case; a subscription-wide account (no scope) matches any group', () => {
    expect(proof(row(), live(), scope({ scopeRg: 'RG' })).ok).toBe(true);
    expect(proof(row(), live(), scope({ scopeRg: undefined })).ok).toBe(true);
    expect(proof(row(), live(), scope({ scopeRg: '' })).ok).toBe(true);
  });
  it('a matching name prefix passes', () => {
    expect(proof(row(), live(), scope({ namePrefix: 'bo' })).ok).toBe(true);
  });
});

describe('recoveryProof — each condition false ALONE refuses with its own condition and reason', () => {
  const cases: Array<[string, () => ReturnType<typeof recoveryProof>, number, RecoveryReason]> = [
    ['1 — the row is not quarantined and no re-adopt is unfinished', () => proof(row({ quarantined: false })), 1, 'record-mismatch'],
    ['1 — the row belongs to another account', () => proof(row({ accountId: 'a2' })), 1, 'record-mismatch'],
    ['1 — the request names another account than the record\'s', () => proof(row(), live(), scope({ requestAccountId: 'a2' })), 1, 'record-mismatch'],
    ['1 — the row\'s resource id is another address', () => proof(row({ azureId: ID.replace('/box', '/other') })), 1, 'record-mismatch'],
    ['1 — the live read is another address than the request names', () => proof(row(), live({ azureId: ID.replace('/box', '/other') })), 1, 'record-mismatch'],
    ['1 — the request names another address than the row', () => proof(row(), live(), scope({ requestAzureId: ID.replace('/box', '/other') })), 1, 'record-mismatch'],
    ['1 — the subscription is not the account\'s', () => proof(row(), live(), scope({ subscriptionId: '99999999-2222-3333-4444-555555555555' })), 1, 'record-mismatch'],
    ['1 — the account nonce is malformed (fail closed)', () => proof(row(), live(), scope({ nonce: 'nope' })), 1, 'record-mismatch'],
    ['1 — the configured name prefix no longer matches', () => proof(row(), live(), scope({ namePrefix: 'dev-' })), 1, 'name-prefix'],
    ['2 — the row never recorded an instance id (null)', () => proof(row({ vmId: null })), 2, 'no-instance-id'],
    ['2 — the row never recorded an instance id (absent)', () => proof(row({ vmId: undefined })), 2, 'no-instance-id'],
    ['2 — the row\'s instance id is blank', () => proof(row({ vmId: '  ' })), 2, 'no-instance-id'],
    ['2 — the live read carries no instance id', () => proof(row(), live({ instanceId: undefined })), 2, 'instance-unreadable'],
    ['2 — the live instance id is blank', () => proof(row(), live({ instanceId: '' })), 2, 'instance-unreadable'],
    ['2 — a different machine lives at the address', () => proof(row(), live({ instanceId: 'inst-2' })), 2, 'machine-replaced'],
    ['2 — the instance id is matched EXACTLY (a different case is a different id)', () => proof(row({ vmId: 'INST-1' }), live({ instanceId: 'inst-1' })), 2, 'machine-replaced'],
    ['2 — the instance id is matched EXACTLY (no trimming)', () => proof(row({ vmId: 'inst-1' }), live({ instanceId: 'inst-1 ' })), 2, 'machine-replaced'],
    ['3 — another organization records the machine', () => proof(row(), live(), scope(), 'found'), 3, 'ambiguous'],
    ['3 — the ambiguity scan could not finish (fail closed)', () => proof(row(), live(), scope(), 'unknown'), 3, 'ambiguous'],
    ['4 — another tool\'s managedBy value', () => proof(row(), live({ tags: { managedBy: 'terraform' } })), 4, 'other-owner'],
    ['4 — another organization\'s spotOrg (case A shape)', () => proof(row(), live({ tags: { managedBy: OURS, spotOrg: THEIRS } })), 4, 'other-owner'],
    ['4 — another organization\'s spotOrg (case B shape)', () => { const b = caseB({ spotOrg: THEIRS }); return proof(b.row, b.live); }, 4, 'other-owner'],
    ['4 — another organization\'s value under an ALIAS spelling', () => proof(row(), live({ tags: { managedBy: OURS, SpotOrg: THEIRS } })), 4, 'other-owner'],
    ['4 — another tool\'s value under an ALIAS spelling of managedBy (case B shape)', () => { const b = caseB({ MANAGEDBY: 'terraform' }); return proof(b.row, b.live); }, 4, 'other-owner'],
    ['4 — a managedBy that is not a string (an owner we cannot rule out)', () => proof(row(), live({ tags: { managedBy: 7 } })), 4, 'other-owner'],
    ['4 — a spotOrg that is not a string', () => proof(row(), live({ tags: { managedBy: OURS, spotOrg: { n: NONCE } } })), 4, 'other-owner'],
    ['5 — outside the account\'s declared resource-group scope', () => proof(row(), live(), scope({ scopeRg: 'other-rg' })), 5, 'out-of-scope'],
    ['6 — the record says spot and the machine is on-demand', () => proof(row({ priority: 'spot' }), live({ priority: 'ondemand' })), 6, 'kind-mismatch'],
    ['6 — the record says on-demand and the machine is spot', () => proof(row({ priority: 'ondemand' }), live({ priority: 'spot' })), 6, 'kind-mismatch'],
    ['6 — the live kind is unreadable', () => proof(row(), live({ priority: 'unknown' })), 6, 'kind-mismatch'],
    ['6 — the live kind is absent', () => proof(row(), live({ priority: undefined })), 6, 'kind-mismatch'],
    ['6 — the record\'s kind is a value we do not recognise', () => proof(row({ priority: 'banana' }), live()), 6, 'kind-mismatch'],
    ['7 — a stray spelling of spotOrg, even blank (the Merge would land under it)', () => proof(row(), live({ tags: { managedBy: OURS, SpotOrg: '' } })), 7, 'stray-spelling'],
    ['7 — managedBy ours only under another spelling', () => proof(row(), live({ tags: { ManagedBy: OURS } })), 7, 'stray-spelling'],
    ['7 — both tags already ours (that is a repair, not a recovery)', () => proof(row(), live({ tags: { managedBy: OURS, spotOrg: NONCE } })), 7, 'shape-unsupported'],
    ['7 — no managedBy on a SPOT machine (plain adoption\'s, not recovery\'s)', () => proof(row(), live({ tags: {} })), 7, 'shape-unsupported'],
  ];
  it.each(cases)('%s', (_n, run, condition, reason) => {
    expect(refused(run())).toEqual({ condition, reason });
  });

  it('every refusal carries the words of §14.5 for its reason, and the words name no organization, nonce or count', () => {
    for (const [, run] of cases) {
      const v = run();
      if (v.ok) throw new Error('expected a refusal');
      expect(v.words).toBe(REFUSAL_WORDS[v.reason]);
      expect(v.words).not.toContain(THEIRS);
      expect(v.words).not.toContain(NONCE);
      expect(v.words).not.toMatch(/\d{3,}/);
    }
  });

  it('reports the FIRST failing condition in the order 1..7 (not quarantined + ambiguous + kind → condition 1)', () => {
    expect(refused(proof(row({ quarantined: false, priority: 'ondemand' }), live({ priority: 'spot' }), scope(), 'found'))).toEqual({ condition: 1, reason: 'record-mismatch' });
    expect(refused(proof(row({ vmId: null, priority: 'ondemand' }), live({ priority: 'spot' }), scope(), 'found'))).toEqual({ condition: 2, reason: 'no-instance-id' });
    expect(refused(proof(row({ priority: 'ondemand' }), live({ priority: 'spot', tags: { managedBy: 'x' } }), scope(), 'found'))).toEqual({ condition: 3, reason: 'ambiguous' });
    expect(refused(proof(row({ priority: 'ondemand' }), live({ priority: 'spot', tags: { managedBy: 'x' } })))).toEqual({ condition: 4, reason: 'other-owner' });
  });
});

describe('the tag-value table of §14.3 — every row, for both tags', () => {
  // Case A needs managedBy ours; case B needs it absent — so each managedBy row is judged in the shape it can be part of.
  describe('managedBy', () => {
    const caseBWith = (managedBy: Record<string, unknown>) => { const b = caseB(managedBy); return proof(b.row, b.live); };
    it('absent → no marker (case B)', () => expect(caseBWith({})).toEqual({ ok: true, kind: 'recover-b' }));
    it('blank → no marker (case B; the canonical key is overwritten by the Merge)', () => expect(caseBWith({ managedBy: '' })).toEqual({ ok: true, kind: 'recover-b' }));
    it('whitespace → no marker', () => expect(caseBWith({ managedBy: '   ' })).toEqual({ ok: true, kind: 'recover-b' }));
    it('null → no marker', () => expect(caseBWith({ managedBy: null })).toEqual({ ok: true, kind: 'recover-b' }));
    it('our value, canonical spelling → ours (case A)', () => expect(proof(row(), live({ tags: { managedBy: OURS } }))).toEqual({ ok: true, kind: 'recover-a' }));
    it('our value, another spelling only → refused (not canonical)', () => {
      expect(refused(proof(row(), live({ tags: { MANAGEDBY: OURS } })))).toEqual({ condition: 7, reason: 'stray-spelling' });
      expect(refused(caseBWith({ ManagedBy: OURS }))).toEqual({ condition: 7, reason: 'stray-spelling' });
    });
    it('a BLANK value under another spelling is no owner but the Merge would land under it → refused as a stray spelling', () => {
      expect(refused(caseBWith({ ManagedBy: '' }))).toEqual({ condition: 7, reason: 'stray-spelling' });
    });
    it('another value, any spelling → another tool → refused', () => {
      for (const k of ['managedBy', 'ManagedBy', 'MANAGEDBY']) expect(refused(caseBWith({ [k]: 'terraform' }))).toEqual({ condition: 4, reason: 'other-owner' });
    });
    it('not a string → an owner we cannot rule out → refused', () => {
      for (const v of [1, true, ['x'], { a: 1 }]) expect(refused(caseBWith({ managedBy: v }))).toEqual({ condition: 4, reason: 'other-owner' });
    });
    it('our canonical value AND a conflicting alias → refused (two claims on one VM)', () => {
      expect(refused(proof(row(), live({ tags: { managedBy: OURS, ManagedBy: 'terraform' } })))).toEqual({ condition: 4, reason: 'other-owner' });
    });
  });

  describe('spotOrg', () => {
    it('absent → no claim (case A)', () => expect(proof(row(), live({ tags: { managedBy: OURS } }))).toEqual({ ok: true, kind: 'recover-a' }));
    it('blank / whitespace / null → no claim (case A)', () => {
      for (const v of ['', '   ', null]) expect(proof(row(), live({ tags: { managedBy: OURS, spotOrg: v } }))).toEqual({ ok: true, kind: 'recover-a' });
    });
    it('our value, canonical spelling → ours (with managedBy ours that is a repair; with no managedBy it is case B)', () => {
      expect(refused(proof(row(), live({ tags: { managedBy: OURS, spotOrg: NONCE } })))).toEqual({ condition: 7, reason: 'shape-unsupported' });
      const b = caseB({ spotOrg: NONCE });
      expect(proof(b.row, b.live)).toEqual({ ok: true, kind: 'recover-b' });
    });
    it('our value, another spelling only → refused (not canonical)', () => {
      expect(refused(proof(row(), live({ tags: { managedBy: OURS, SpotOrg: NONCE } })))).toEqual({ condition: 7, reason: 'stray-spelling' });
    });
    it('another value, any spelling → another organization → refused', () => {
      for (const k of ['spotOrg', 'SpotOrg', 'SPOTORG']) expect(refused(proof(row(), live({ tags: { managedBy: OURS, [k]: THEIRS } })))).toEqual({ condition: 4, reason: 'other-owner' });
    });
    it('not a string → refused', () => {
      for (const v of [1, false, ['n'], { a: 1 }]) expect(refused(proof(row(), live({ tags: { managedBy: OURS, spotOrg: v } })))).toEqual({ condition: 4, reason: 'other-owner' });
    });
  });

  it('recoveryShape on its own: unrelated tags never matter', () => {
    expect(recoveryShape({ managedBy: OURS, project: 'x', owner: 'y' }, NONCE, 'spot')).toEqual({ ok: true, kind: 'recover-a' });
    expect(recoveryShape({ project: 'x' }, NONCE, 'ondemand')).toEqual({ ok: true, kind: 'recover-b' });
    expect(recoveryShape({ project: 'x' }, NONCE, 'spot')).toEqual({ ok: false, reason: 'shape-unsupported' });
  });
});

describe('recheckBeforeWrite — the second check, under the per-VM mutex, immediately before the send', () => {
  const expectA: RecoveryExpect = { kind: 'recover-a', nonce: NONCE, instanceId: 'inst-1', mirroredPriority: 'spot', scopeRg: null };
  const expectB: RecoveryExpect = { ...expectA, kind: 'recover-b', mirroredPriority: 'ondemand' };

  it('everything still holds → null (the write may go), for A and for B', () => {
    expect(recheckBeforeWrite(live(), expectA)).toBeNull();
    expect(recheckBeforeWrite(caseB().live, expectB)).toBeNull();
  });
  it('the machine was replaced between the two checks → condition 2', () => {
    expect(recheckBeforeWrite(live({ instanceId: 'inst-2' }), expectA)).toEqual({ condition: 2, reason: 'machine-replaced' });
    expect(recheckBeforeWrite(live({ instanceId: undefined }), expectA)).toEqual({ condition: 2, reason: 'instance-unreadable' });
  });
  it('another owner wrote a tag between the two checks → condition 4, in either casing', () => {
    expect(recheckBeforeWrite(live({ tags: { managedBy: OURS, spotOrg: THEIRS } }), expectA)).toEqual({ condition: 4, reason: 'other-owner' });
    expect(recheckBeforeWrite(live({ tags: { managedBy: OURS, SPOTORG: THEIRS } }), expectA)).toEqual({ condition: 4, reason: 'other-owner' });
    expect(recheckBeforeWrite(caseB({ managedBy: 'terraform' }).live, expectB)).toEqual({ condition: 4, reason: 'other-owner' });
  });
  it('the scope or the kind changed → conditions 5 and 6', () => {
    expect(recheckBeforeWrite(live(), { ...expectA, scopeRg: 'elsewhere' })).toEqual({ condition: 5, reason: 'out-of-scope' });
    expect(recheckBeforeWrite(live({ priority: 'ondemand' }), expectA)).toEqual({ condition: 6, reason: 'kind-mismatch' });
  });
  it('the shape moved under us (the operation was started as A and the box now reads as B, or as already-ours) → condition 7', () => {
    expect(recheckBeforeWrite(caseB().live, { ...expectB, kind: 'recover-a' })).toEqual({ condition: 7, reason: 'shape-unsupported' });
    expect(recheckBeforeWrite(live({ tags: { managedBy: OURS, spotOrg: NONCE } }), expectA)).toEqual({ condition: 7, reason: 'shape-unsupported' });
    expect(recheckBeforeWrite(live({ tags: { managedBy: OURS, SpotOrg: '' } }), expectA)).toEqual({ condition: 7, reason: 'stray-spelling' });
  });
});

describe('the patch, the words and the contract', () => {
  it('case A merges spotOrg ALONE; case B merges managedBy and spotOrg (§14.4)', () => {
    expect(recoveryPatch('recover-a', NONCE)).toEqual({ spotOrg: NONCE });
    expect(recoveryPatch('recover-b', NONCE)).toEqual({ managedBy: OURS, spotOrg: NONCE });
  });
  it('a malformed or missing account nonce is never written', () => {
    expect(() => recoveryPatch('recover-a', 'nope')).toThrow(/malformed or missing/);
    expect(() => recoveryPatch('recover-b', '')).toThrow(/malformed or missing/);
  });
  it('every reason maps to exactly one condition 1..7 and has words; the §14.5 sentences are verbatim', () => {
    for (const [reason, condition] of Object.entries(CONDITION_OF)) {
      expect(condition).toBeGreaterThanOrEqual(1);
      expect(condition).toBeLessThanOrEqual(7);
      expect(REFUSAL_WORDS[reason as RecoveryReason].length).toBeGreaterThan(10);
    }
    expect(REFUSAL_WORDS['no-instance-id']).toBe('this box left management before the app recorded which machine it is — restore its tags in Azure');
    expect(REFUSAL_WORDS['machine-replaced']).toBe('a different machine now lives at this address — the record follows the new one');
    expect(REFUSAL_WORDS['other-owner']).toBe('another organization or tool owns this machine now');
    expect(REFUSAL_WORDS['kind-mismatch']).toBe("the machine's kind no longer matches the record");
    expect(REFUSAL_WORDS.ambiguous).toBe('the app cannot decide who owns this machine — contact support');
  });
  it('the contract\'s refusal reasons are exactly the proof\'s reasons except `ambiguous` (which keeps its own code) — a compile-time and a run-time check', () => {
    const asContract: Record<Exclude<RecoveryReason, 'ambiguous'>, true> = {
      'record-mismatch': true, 'name-prefix': true, 'no-instance-id': true, 'instance-unreadable': true, 'machine-replaced': true,
      'other-owner': true, 'out-of-scope': true, 'kind-mismatch': true, 'stray-spelling': true, 'shape-unsupported': true,
    };
    const exhaustive: Record<ReadoptRefusalReasonV1, true> = asContract; // fails to compile if either list drifts
    expect(Object.keys(exhaustive).sort()).toEqual(Object.keys(CONDITION_OF).filter((r) => r !== 'ambiguous').sort());
  });
  it('the second check\'s error is a ClaimRefusedBeforeWriteError (no write was attempted) carrying the refusal and the words', () => {
    const e = new RecoveryRefusedBeforeWriteError({ condition: 4, reason: 'other-owner' });
    expect(e).toBeInstanceOf(ClaimRefusedBeforeWriteError);
    expect(e.refusal).toEqual({ condition: 4, reason: 'other-owner' });
    expect(e.message).toBe(REFUSAL_WORDS['other-owner']);
  });
});
