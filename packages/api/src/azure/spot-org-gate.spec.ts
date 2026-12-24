import { vmBelongsToOrgAccount, orgClaimTags, selectOrgVms } from './spot-org-gate';
import { MANAGED_BY_VALUE, TAG } from './vm-tags';

const NONCE = 'n' + 'a'.repeat(24); // well-formed: 'n' + 24 hex
const OTHER = 'n' + 'b'.repeat(24);
const vm = (tags: Record<string, string>, name = 'spot-box-1') => ({ name, tags });
const managed = (extra: Record<string, string> = {}) => ({ [TAG.managedBy]: MANAGED_BY_VALUE, ...extra });

describe('spot-org-gate — the multi-tenant per-org Azure isolation gate', () => {
  it('matches a managed VM whose spotOrg tag == the account nonce', () => {
    expect(vmBelongsToOrgAccount(vm(managed({ [TAG.spotOrg]: NONCE })), NONCE)).toEqual({ ok: true, reason: 'ok' });
  });

  it('REJECTS a VM tagged for a DIFFERENT org (the core shared-subscription isolation)', () => {
    expect(vmBelongsToOrgAccount(vm(managed({ [TAG.spotOrg]: OTHER })), NONCE)).toEqual({ ok: false, reason: 'other-org' });
  });

  it('REJECTS an unmanaged VM even if the spotOrg tag happens to match (managedBy is still required)', () => {
    expect(vmBelongsToOrgAccount(vm({ [TAG.spotOrg]: NONCE }), NONCE)).toEqual({ ok: false, reason: 'not-managed' });
  });

  it('REJECTS a managed VM with NO spotOrg tag (not yet claimed by any org)', () => {
    expect(vmBelongsToOrgAccount(vm(managed()), NONCE)).toEqual({ ok: false, reason: 'no-org-tag' });
  });

  it('FAILS CLOSED when the account nonce is blank OR malformed — never matches', () => {
    expect(vmBelongsToOrgAccount(vm(managed({ [TAG.spotOrg]: '' })), '')).toEqual({ ok: false, reason: 'account-has-no-nonce' });
    expect(vmBelongsToOrgAccount(vm(managed()), '')).toEqual({ ok: false, reason: 'account-has-no-nonce' });
    // a garbage/whitespace nonce that is NOT 'n'+24hex fails closed even if a tag literally equals it
    expect(vmBelongsToOrgAccount(vm(managed({ [TAG.spotOrg]: 'garbage' })), 'garbage')).toEqual({ ok: false, reason: 'account-has-no-nonce' });
    expect(vmBelongsToOrgAccount(vm(managed({ [TAG.spotOrg]: NONCE + ' ' })), NONCE + ' ')).toEqual({ ok: false, reason: 'account-has-no-nonce' });
  });

  it('applies the optional name-prefix gate ONLY after org checks pass', () => {
    expect(vmBelongsToOrgAccount(vm(managed({ [TAG.spotOrg]: NONCE }), 'other-box'), NONCE, 'spot-')).toEqual({ ok: false, reason: 'name-prefix' });
    expect(vmBelongsToOrgAccount(vm(managed({ [TAG.spotOrg]: NONCE }), 'spot-box-1'), NONCE, 'spot-')).toEqual({ ok: true, reason: 'ok' });
    // a WRONG-org VM fails on the org check, NOT the name gate (org isolation is evaluated first)
    expect(vmBelongsToOrgAccount(vm(managed({ [TAG.spotOrg]: OTHER }), 'spot-box-1'), NONCE, 'spot-')).toEqual({ ok: false, reason: 'other-org' });
  });

  it('orgClaimTags stamps both managedBy + spotOrg; refuses a blank/malformed nonce', () => {
    expect(orgClaimTags(NONCE)).toEqual({ [TAG.managedBy]: MANAGED_BY_VALUE, [TAG.spotOrg]: NONCE });
    expect(() => orgClaimTags('')).toThrow(/spOrgNonce/);
    expect(() => orgClaimTags('garbage')).toThrow(/spOrgNonce/);
  });

  it('selectOrgVms partitions a shared subscription into claimed vs rejected (with reasons)', () => {
    const mine = vm(managed({ [TAG.spotOrg]: NONCE }), 'mine');
    const theirs = vm(managed({ [TAG.spotOrg]: OTHER }), 'theirs');
    const unmanaged = vm({}, 'unmanaged');
    const unclaimed = vm(managed(), 'unclaimed');
    const sel = selectOrgVms([mine, theirs, unmanaged, unclaimed], NONCE);
    expect(sel.claimed).toEqual([mine]); // ONLY this org's VM
    expect(sel.rejected).toEqual([
      { vm: theirs, reason: 'other-org' },
      { vm: unmanaged, reason: 'not-managed' },
      { vm: unclaimed, reason: 'no-org-tag' },
    ]);
  });

  it('selectOrgVms with a malformed account nonce claims NOTHING (fail closed across the whole list)', () => {
    const sel = selectOrgVms([vm(managed({ [TAG.spotOrg]: NONCE }), 'a')], 'garbage');
    expect(sel.claimed).toEqual([]);
    expect(sel.rejected[0].reason).toBe('account-has-no-nonce');
  });
});
