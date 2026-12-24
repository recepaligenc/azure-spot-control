/** F3 bijection golden tests (design §15R F3): a partial/dup/unknown/malformed checkAccess response NEVER grants. */
import { resolveCheckAccess } from './checkaccess-resolve';

const REQ = ['A/write', 'A/delete'];

describe('resolveCheckAccess — strict bijection (codex F3)', () => {
  it('complete + all Allowed → allowed', () => {
    expect(resolveCheckAccess(REQ, [{ actionId: 'A/write', accessDecision: 'Allowed' }, { actionId: 'A/delete', accessDecision: 'Allowed' }])).toBe('allowed');
  });
  it('complete + one NotAllowed → denied', () => {
    // CONTRACT HISTORY, kept because it is the useful part. This briefly asserted `inconclusive` (2026-07-27) while
    // the product still called `Microsoft.Authorization/checkAccess`, whose negatives were measured to be FALSE —
    // it answered NotAllowed to an action the identity demonstrably held. Honouring those would have marked working
    // accounts `denied`, which §6a.2 makes un-clearable by the owner's retry token.
    //
    // That probe was then REPLACED by the effective-permissions endpoint, which discriminates correctly, and the
    // downgrade inverted from protection into a defect: it discarded the new path's TRUSTED refusals, so a partial
    // or unroled account could never set `writeCheckDenied`. The original contract is therefore restored — a guard
    // that outlives the unsafe thing it guarded becomes the next bug.
    expect(resolveCheckAccess(['a', 'b'], [{ actionId: 'a', accessDecision: 'Allowed' }, { actionId: 'b', accessDecision: 'NotAllowed' }])).toBe('denied');
  });

  it('an ALL-NotAllowed response is a denial — the verdict now comes from a probe that discriminates', () => {
    expect(resolveCheckAccess(['a'], [{ actionId: 'a', accessDecision: 'NotAllowed' }])).toBe('denied');
  });
  it('PARTIAL (missing an action) → inconclusive (never allowed)', () => {
    expect(resolveCheckAccess(REQ, [{ actionId: 'A/write', accessDecision: 'Allowed' }])).toBe('inconclusive');
  });
  it('DUPLICATE result → inconclusive', () => {
    expect(resolveCheckAccess(REQ, [{ actionId: 'A/write', accessDecision: 'Allowed' }, { actionId: 'A/write', accessDecision: 'Allowed' }])).toBe('inconclusive');
  });
  it('EXTRA/unknown action → inconclusive', () => {
    expect(resolveCheckAccess(REQ, [{ actionId: 'A/write', accessDecision: 'Allowed' }, { actionId: 'A/delete', accessDecision: 'Allowed' }, { actionId: 'B/x', accessDecision: 'Allowed' }])).toBe('inconclusive');
  });
  it('UNKNOWN decision string / casing → inconclusive', () => {
    expect(resolveCheckAccess(REQ, [{ actionId: 'A/write', accessDecision: 'allowed' }, { actionId: 'A/delete', accessDecision: 'Allowed' }])).toBe('inconclusive');
    expect(resolveCheckAccess(REQ, [{ actionId: 'A/write', accessDecision: 'Maybe' }, { actionId: 'A/delete', accessDecision: 'Allowed' }])).toBe('inconclusive');
  });
  it('missing fields / empty → inconclusive', () => {
    expect(resolveCheckAccess(REQ, [{ actionId: 'A/write' }, { actionId: 'A/delete', accessDecision: 'Allowed' }])).toBe('inconclusive');
    expect(resolveCheckAccess(REQ, [])).toBe('inconclusive');
    expect(resolveCheckAccess([], [])).toBe('inconclusive');
  });
});
