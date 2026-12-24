import {
  assertTemplateAllowsDisk, CREATE_HOLD_TTL_MS, decideHoldSettlement, holdExpiry, operatorReleaseOffer, STANDALONE_HOLD_TTL_MS,
  type DiskReading, type VmReading,
} from './kept-disk-reservation.service';
import { FENCE_ABORT_MS } from './hold-fence';
import type { BoxTemplateDoc, KeptDiskHoldDoc } from './box-template.types';

const T0 = new Date('2026-10-27T10:00:00.000Z');
const hold = (over: Partial<KeptDiskHoldDoc> = {}): KeptDiskHoldDoc => ({
  _id: 'h1', orgId: 'o', diskIdLower: '/d', instanceId: 'i1', accountId: 'a', holder: 'v1', purpose: 'create', targetVm: '/vm', templateRef: null,
  since: T0, expiresAt: T0, generation: 1, submittedAt: T0, lastRequest: null, operations: [{ url: 'op://1', recordedAt: T0 }], doNotReuse: false, ...over,
});

describe('holdExpiry', () => {
  it('a create hold outlives the create budget and the reaper window; a standalone one is short', () => {
    expect(holdExpiry('create', T0).getTime() - T0.getTime()).toBe(CREATE_HOLD_TTL_MS);
    expect(holdExpiry('attach', T0).getTime() - T0.getTime()).toBe(STANDALONE_HOLD_TTL_MS);
    expect(holdExpiry('delete', T0).getTime() - T0.getTime()).toBe(STANDALONE_HOLD_TTL_MS);
    expect(CREATE_HOLD_TTL_MS).toBeGreaterThan(10 * 60_000 + 30 * 60_000 - 1);
  });
});

describe('decideHoldSettlement — a hold is released ONLY on a settled, read-back outcome (R4-01/R4-03)', () => {
  const vmWith = (hasDisk: boolean, provisioning = 'Succeeded'): VmReading => ({ state: 'present', provisioning, hasDisk });

  describe('create / attach (read the TARGET VM)', () => {
    it('the disk is in the VM\'s disk list → released; a template reference is CONSUMED', () => {
      expect(decideHoldSettlement(hold(), vmWith(true), null)).toEqual({ action: 'release', reference: 'none' });
      expect(decideHoldSettlement(hold({ templateRef: { templateId: 't', versionId: 'v' } }), vmWith(true), null)).toEqual({ action: 'release', reference: 'consumed' });
    });

    it('the VM is still Creating / Updating → KEPT (it may still gain the disk)', () => {
      for (const p of ['Creating', 'Updating', 'Deleting']) {
        expect(decideHoldSettlement(hold(), vmWith(false, p), null)).toMatchObject({ action: 'keep' });
      }
    });

    it('the VM is settled WITHOUT the disk (every operation already terminal) → released; the reference goes back to available', () => {
      expect(decideHoldSettlement(hold({ templateRef: { templateId: 't', versionId: 'v' } }), vmWith(false), null)).toEqual({ action: 'release', reference: 'available' });
      expect(decideHoldSettlement(hold(), vmWith(false, 'Failed'), null)).toEqual({ action: 'release', reference: 'none' });
    });

    it('the VM does not exist (operations terminal) → released: the disk was never attached to it', () => {
      expect(decideHoldSettlement(hold({ templateRef: { templateId: 't', versionId: 'v' } }), { state: 'absent' }, null)).toEqual({ action: 'release', reference: 'available' });
    });

    it('the VM cannot be read → KEPT, "status unknown" — never released on absence of an answer', () => {
      expect(decideHoldSettlement(hold(), { state: 'unreadable' }, null)).toMatchObject({ action: 'keep', reason: expect.stringContaining('status unknown') });
      expect(decideHoldSettlement(hold(), null, null)).toMatchObject({ action: 'keep' });
    });

    // T6 CHANGE (REQ-BOX-TEMPLATE, 2026-10-28). T3 pinned "submitted with NO recorded operation → unconfirmed, whatever the VM says".
    // That was STRICTER than design §3.2, which says the sweeper settles by reading the TARGET VM: the disk in its disk list →
    // consumed + released. The attachment is positive proof of the outcome even when the operation URL was never recorded (a crash
    // or a lost answer between acceptance and the append); only ABSENCE needs a recorded, terminal operation to be proof. Left as
    // pinned, a hold whose attach DID land stayed held until a person released it by hand. One test per row of the design paragraph.
    describe('no recorded operation (T6: the design\'s four rows)', () => {
      const noOp = (over: Partial<KeptDiskHoldDoc> = {}) => hold({ operations: [], ...over });
      it('row 1 — the disk IS in the target VM\'s list → released (reference CONSUMED) even with no recorded operation', () => {
        expect(decideHoldSettlement(noOp(), vmWith(true), null)).toEqual({ action: 'release', reference: 'none' });
        expect(decideHoldSettlement(noOp({ templateRef: { templateId: 't', versionId: 'v' } }), vmWith(true), null)).toEqual({ action: 'release', reference: 'consumed' });
      });
      it('row 2 — the VM is Creating / Updating → KEPT, with no recorded operation as well', () => {
        for (const p of ['Creating', 'Updating']) expect(decideHoldSettlement(noOp(), vmWith(false, p), null)).toMatchObject({ action: 'keep', reason: expect.stringContaining(p) });
      });
      it('row 3 — settled WITHOUT the disk and a RECORDED operation that is terminal → released (covered above, "every operation already terminal")', () => {
        expect(decideHoldSettlement(hold(), vmWith(false), null)).toEqual({ action: 'release', reference: 'none' });
      });
      it('row 4 — settled WITHOUT the disk and NO recorded operation → NOT released, never on absence alone (unconfirmed: listed for the operator)', () => {
        expect(decideHoldSettlement(noOp(), vmWith(false), null)).toEqual({ action: 'unconfirmed' });
        expect(decideHoldSettlement(noOp({ templateRef: { templateId: 't', versionId: 'v' } }), vmWith(false), null)).toEqual({ action: 'unconfirmed' });
        expect(decideHoldSettlement(noOp(), { state: 'absent' }, null)).toEqual({ action: 'unconfirmed' });
      });
      it('an unreadable / unread VM with no recorded operation stays unconfirmed — never released on the absence of an answer', () => {
        expect(decideHoldSettlement(noOp(), { state: 'unreadable' }, null)).toEqual({ action: 'unconfirmed' });
        expect(decideHoldSettlement(noOp(), null, null)).toEqual({ action: 'unconfirmed' });
      });
    });
  });

  describe('delete (read the DISK)', () => {
    const present = (over: Partial<Extract<DiskReading, { state: 'present' }>> = {}): DiskReading => ({ state: 'present', deleting: false, provisioningState: 'Succeeded', attachedTo: null, ...over });
    const del = (over: Partial<KeptDiskHoldDoc> = {}) => hold({ purpose: 'delete', targetVm: null, ...over });

    it('Azure reads the disk gone → released', () => {
      expect(decideHoldSettlement(del(), null, { state: 'gone' })).toEqual({ action: 'release', reference: 'none' });
    });
    it('Deleting → KEPT', () => {
      expect(decideHoldSettlement(del(), null, present({ deleting: true }))).toMatchObject({ action: 'keep', reason: expect.stringContaining('Deleting') });
    });
    it('present with provisioningState Succeeded after the call completed → released (the delete did not take effect)', () => {
      expect(decideHoldSettlement(del(), null, present())).toEqual({ action: 'release', reference: 'none' });
    });
    it('present in any OTHER state → kept', () => {
      expect(decideHoldSettlement(del(), null, present({ provisioningState: 'Updating' }))).toMatchObject({ action: 'keep' });
      expect(decideHoldSettlement(del(), null, present({ provisioningState: null }))).toMatchObject({ action: 'keep' });
    });
    it('unreadable → KEPT, status unknown', () => {
      expect(decideHoldSettlement(del(), null, { state: 'unreadable' })).toMatchObject({ action: 'keep', reason: expect.stringContaining('status unknown') });
    });
    it('R8-01: a delete whose acceptance was NOT recorded is do-not-reuse until the disk reads gone — even if the disk "looks fine"', () => {
      expect(decideHoldSettlement(del({ operations: [] }), null, present())).toEqual({ action: 'do-not-reuse' });
      expect(decideHoldSettlement(del({ operations: [] }), null, { state: 'unreadable' })).toEqual({ action: 'do-not-reuse' });
      expect(decideHoldSettlement(del({ operations: [] }), null, { state: 'gone' })).toEqual({ action: 'release', reference: 'none' });
      expect(decideHoldSettlement(del({ doNotReuse: true }), null, present())).toEqual({ action: 'do-not-reuse' });
    });
  });
});

describe('operatorReleaseOffer — (e) offered only after the abort window AND a fresh read of an unattached, not-Deleting disk', () => {
  const unconfirmed = hold({ operations: [], submittedAt: T0 });
  const after = new Date(T0.getTime() + FENCE_ABORT_MS);
  const unattached: DiskReading = { state: 'present', deleting: false, provisioningState: 'Succeeded', attachedTo: null };

  it('is offered at exactly the abort window with an unattached disk', () => {
    expect(operatorReleaseOffer(unconfirmed, after, unattached)).toEqual({ offered: true });
  });
  it('AC15 (iii): NOT offered before the abort window has passed (the request may still be in flight)', () => {
    expect(operatorReleaseOffer(unconfirmed, new Date(after.getTime() - 1), unattached)).toMatchObject({ offered: false });
  });
  it('NOT offered when the disk is attached, Deleting, gone or unreadable', () => {
    expect(operatorReleaseOffer(unconfirmed, after, { ...unattached, attachedTo: '/vm' } as DiskReading)).toMatchObject({ offered: false });
    expect(operatorReleaseOffer(unconfirmed, after, { ...unattached, deleting: true } as DiskReading)).toMatchObject({ offered: false });
    expect(operatorReleaseOffer(unconfirmed, after, { state: 'gone' })).toMatchObject({ offered: false });
    expect(operatorReleaseOffer(unconfirmed, after, { state: 'unreadable' })).toMatchObject({ offered: false });
  });
  it('NOT offered for a hold that is not unconfirmed (never submitted, or an operation is recorded)', () => {
    expect(operatorReleaseOffer(hold({ operations: [], submittedAt: null }), after, unattached)).toMatchObject({ offered: false });
    expect(operatorReleaseOffer(hold({ operations: [{ url: 'op://1', recordedAt: T0 }] }), after, unattached)).toMatchObject({ offered: false });
  });
  it('AC15 (iv-b): NEVER offered for a delete hold or a do-not-reuse marker', () => {
    expect(operatorReleaseOffer(hold({ purpose: 'delete', operations: [] }), after, unattached)).toMatchObject({ offered: false });
    expect(operatorReleaseOffer(hold({ operations: [], doNotReuse: true }), after, unattached)).toMatchObject({ offered: false });
  });
});

describe('assertTemplateAllowsDisk — R3-05/F1-05, before any spend', () => {
  const tpl = (over: Partial<Pick<BoxTemplateDoc, 'reference' | 'versionId'>> = {}): Pick<BoxTemplateDoc, 'versionId' | 'settings' | 'reference'> => ({
    versionId: 'tv1',
    reference: { kind: 'kept', state: 'available' },
    settings: { dataDisk: { kind: 'known', value: { kind: 'kept', diskId: '/subscriptions/s/disks/d1', instanceId: 'i1', sizeGb: 64, sku: 'Premium_LRS' } } } as never,
    ...over,
  });
  const from = { templateId: 't', versionId: 'tv1' };
  const code = (fn: () => void): string | undefined => {
    try { fn(); return undefined; } catch (e) { return ((e as { getResponse(): { code?: string } }).getResponse()).code; }
  };

  it('passes for an available reference and the very instance the template saved (ids compare case-insensitively)', () => {
    expect(code(() => assertTemplateAllowsDisk(tpl(), from, { diskId: '/SUBSCRIPTIONS/S/DISKS/D1', instanceId: 'i1' }))).toBeUndefined();
  });
  it.each(['reserved', 'consumed', 'gone'] as const)('a %s reference → TEMPLATE_REFERENCE_CONSUMED', (state) => {
    expect(code(() => assertTemplateAllowsDisk(tpl({ reference: { kind: 'kept', state } }), from, { diskId: '/subscriptions/s/disks/d1', instanceId: 'i1' }))).toBe('TEMPLATE_REFERENCE_CONSUMED');
  });
  it('a different instance at the same address → DISK_REPLACED (AC4)', () => {
    expect(code(() => assertTemplateAllowsDisk(tpl(), from, { diskId: '/subscriptions/s/disks/d1', instanceId: 'i2' }))).toBe('DISK_REPLACED');
  });
  it('a different disk id → DISK_REPLACED', () => {
    expect(code(() => assertTemplateAllowsDisk(tpl(), from, { diskId: '/subscriptions/s/disks/other', instanceId: 'i1' }))).toBe('DISK_REPLACED');
  });
  it('a stale version → TEMPLATE_VERSION_MISMATCH; a template with no kept disk → TEMPLATE_HAS_NO_KEPT_DISK', () => {
    expect(code(() => assertTemplateAllowsDisk(tpl(), { ...from, versionId: 'tv0' }, { diskId: '/subscriptions/s/disks/d1', instanceId: 'i1' }))).toBe('TEMPLATE_VERSION_MISMATCH');
    expect(code(() => assertTemplateAllowsDisk(tpl({ reference: null }), from, { diskId: 'x', instanceId: 'i1' }))).toBe('TEMPLATE_HAS_NO_KEPT_DISK');
  });
  it('the consumed check wins over the identity check (a consumed reference is not "replaced")', () => {
    expect(code(() => assertTemplateAllowsDisk(tpl({ reference: { kind: 'kept', state: 'consumed' } }), from, { diskId: 'other', instanceId: 'zzz' }))).toBe('TEMPLATE_REFERENCE_CONSUMED');
  });
});
