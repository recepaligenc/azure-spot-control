import { afterEach, describe, expect, it } from 'vitest';
import { clearCreateDraft, hasCreateDraft, loadCreateDraft, saveCreateDraft } from './createDraft';

const DRAFT = {
  accountId: 'acc1', name: 'devbox', region: 'westeurope', size: 'Standard_D2s_v5',
  osDiskGb: 64, dataDiskGb: 0, access: 'public', sshSourceCidr: '1.2.3.4/32',
  sshPublicKey: 'ssh-ed25519 AAAA test', maxPrice: -1, priority: 'spot', workload: 'dev', idle: true,
};

afterEach(() => sessionStorage.clear());

describe('createDraft — sessionStorage round-trip (codex R1-F5: the form survives the upgrade detour)', () => {
  it('save → load returns the same fields, versioned and timestamped', () => {
    saveCreateDraft(DRAFT);
    const d = loadCreateDraft();
    expect(d).toMatchObject({ ...DRAFT, v: 1 });
    expect(typeof d?.savedAt).toBe('string');
  });

  it('clear removes it; load on empty storage is null (no throw)', () => {
    saveCreateDraft(DRAFT);
    clearCreateDraft();
    expect(loadCreateDraft()).toBeNull();
  });

  it('corrupt JSON, wrong-version AND PARTIAL v1 payloads are dropped WHOLE, never thrown (codex: a missing field must not crash .trim() later)', () => {
    sessionStorage.setItem('idlezero.create.draft.v1', '{not json');
    expect(loadCreateDraft()).toBeNull();
    sessionStorage.setItem('idlezero.create.draft.v1', JSON.stringify({ v: 2, name: 'x' }));
    expect(loadCreateDraft()).toBeNull();
    sessionStorage.setItem('idlezero.create.draft.v1', JSON.stringify({ v: 1, name: '', size: 'x', region: 'x' })); // partial v1 — codex's exact payload
    expect(loadCreateDraft()).toBeNull();
    expect(hasCreateDraft()).toBe(false); // and it can never satisfy the return CTA
    sessionStorage.setItem('idlezero.create.draft.v1', JSON.stringify({ ...DRAFT, v: 1, savedAt: 'x', priority: 'bogus' })); // bad enum
    expect(loadCreateDraft()).toBeNull();
    sessionStorage.setItem('idlezero.create.draft.v1', JSON.stringify({ ...DRAFT, v: 1, savedAt: 'x', osDiskGb: 'big' })); // bad number
    expect(loadCreateDraft()).toBeNull();
  });

  it('hasCreateDraft = a valid draft exists (the SAVE side already guarantees user intent — codex R2)', () => {
    expect(hasCreateDraft()).toBe(false);
    saveCreateDraft(DRAFT);
    expect(hasCreateDraft()).toBe(true);
    sessionStorage.setItem('idlezero.create.draft.v1', JSON.stringify({ v: 1, name: 'x' })); // invalid → not a draft
    expect(hasCreateDraft()).toBe(false);
  });
});
