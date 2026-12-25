import { describe, expect, it } from 'vitest';
import type { BoxTemplateV1 } from '@idlezero/contracts';
import {
  OS_NOTE, daysPhrase, estimateRequestFor, hasReattachableDisk, referenceBlockedReason, settingRows, suggestFreeBoxName, suggestTemplateName,
  templateNameError, whatItCreatesLine,
} from './boxTemplates';

const known = <T,>(value: T) => ({ kind: 'known' as const, value });
const tpl = (over: Partial<BoxTemplateV1['settings']> = {}, ref: BoxTemplateV1['reference'] = null): BoxTemplateV1 => ({
  id: 't1', versionId: 'v1', name: 'old-ci', createdAt: '2026-10-24T14:10:00.000Z', createdBy: { userId: 'u', label: 'Ayse K.' },
  source: { boxId: 'b1', boxName: 'web-eu', kind: 'real', azureId: '/x/b1', vmId: 'vm-1', deleteOperationIds: [] },
  settings: {
    accountId: known('ac1'), region: known('eastus'), size: known('Standard_D2as_v5'), priority: known('spot'), maxPrice: known(-1),
    project: known(null), osDiskGb: known(128), publicIp: known(true), dataDisk: known({ kind: 'new', sizeGb: 256, sku: 'Premium_LRS' }),
    sshKey: known({ kind: 'none' }), schedule: known(null), ...over,
  },
  os: { image: 'ubuntu-22.04', version: 'latest-at-create' }, reference: ref,
});

describe('templateNameError — the box-template-name type (UI-CONSISTENCY §5a): ^[a-z0-9-]{1,64}$, unique per org lower-cased', () => {
  it.each([
    ['', 'Enter a name.'],
    ['Has Space', 'lowercase letters'],
    ['UPPER', 'lowercase letters'],
    ['a'.repeat(65), 'lowercase letters'],
    ['under_score', 'lowercase letters'],
  ])('refuses %j', (name, text) => { expect(templateNameError(name)).toContain(text); });
  it('accepts the boundaries: 1 and 64 characters, digits and hyphen', () => {
    expect(templateNameError('a')).toBeNull();
    expect(templateNameError('a'.repeat(64))).toBeNull();
    expect(templateNameError('9-lives')).toBeNull();
  });
  it('a taken name is refused whatever its case (the others compare lower-cased)', () => {
    expect(templateNameError('build-box', ['Build-Box'])).toBe('A template with this name already exists.');
    expect(templateNameError('build-box', ['other'])).toBeNull();
  });
});

describe('suggestFreeBoxName — <template name truncated to 64-1-digits(n)>-<n>, the first free n ≥ 2', () => {
  it('starts at -2 and skips taken names (any case)', () => {
    expect(suggestFreeBoxName('web', [])).toBe('web-2');
    expect(suggestFreeBoxName('web', ['web-2', 'WEB-3'])).toBe('web-4');
  });
  it('9 → 10: the base shrinks by one so the whole name stays ≤ 64', () => {
    const base = 'a'.repeat(64);
    const taken = Array.from({ length: 8 }, (_, i) => `${base.slice(0, 62)}-${i + 2}`); // -2 … -9 (62 + 2)
    const next = suggestFreeBoxName(base, taken);
    expect(next).toBe(`${'a'.repeat(61)}-10`);
    expect(next).toHaveLength(64);
  });
  it('99 → 100: shrinks again', () => {
    const base = 'b'.repeat(64);
    const taken = [
      ...Array.from({ length: 8 }, (_, i) => `${base.slice(0, 62)}-${i + 2}`),
      ...Array.from({ length: 90 }, (_, i) => `${base.slice(0, 61)}-${i + 10}`),
    ];
    const next = suggestFreeBoxName(base, taken);
    expect(next).toBe(`${'b'.repeat(60)}-100`);
    expect(next).toHaveLength(64);
  });
});

describe('suggestTemplateName — the dialog prefill is a valid FREE name', () => {
  it('keeps the box name when it is valid and free; numbers it when taken; repairs an invalid one', () => {
    expect(suggestTemplateName('web-eu', [])).toBe('web-eu');
    expect(suggestTemplateName('web-eu', ['web-eu'])).toBe('web-eu-2');
    expect(suggestTemplateName('Web_EU box', [])).toBe('web-eu-box');
    expect(suggestTemplateName('___', [])).toMatch(/^-?[a-z0-9-]+$/);
  });
});

describe('estimateRequestFor — a kept disk adds nothing only while it can still be re-attached; unknown → no request ("—", never $0)', () => {
  const kept = { kind: 'kept' as const, diskId: '/d', instanceId: 'i', sizeGb: 128, sku: 'StandardSSD_LRS' };
  it('priced as a NEW disk for a new-disk template', () => {
    expect(estimateRequestFor(tpl())).toEqual({ region: 'eastus', size: 'Standard_D2as_v5', priority: 'spot', osDiskGb: 128, dataDiskGb: 256, publicIp: true });
  });
  it('a kept disk with an available reference is not priced (it already bills); once used up it is the replacement\'s price', () => {
    expect(estimateRequestFor(tpl({ dataDisk: known(kept) }, { kind: 'kept', state: 'available' }))?.dataDiskGb).toBe(0);
    expect(estimateRequestFor(tpl({ dataDisk: known(kept) }, { kind: 'kept', state: 'consumed' }))?.dataDiskGb).toBe(128);
    expect(estimateRequestFor(tpl({ dataDisk: known(kept) }, { kind: 'kept', state: 'gone' }))?.dataDiskGb).toBe(128);
  });
  it.each(['region', 'size', 'priority', 'osDiskGb', 'publicIp', 'dataDisk'] as const)('an unknown %s → null', (key) => {
    expect(estimateRequestFor(tpl({ [key]: { kind: 'unknown', reason: 'could not read' } } as never))).toBeNull();
  });
  it('hasReattachableDisk / referenceBlockedReason read the same reference', () => {
    const t = tpl({ dataDisk: known(kept) }, { kind: 'kept', state: 'available' });
    expect(hasReattachableDisk(t)).toBe(true);
    expect(referenceBlockedReason(t)).toBeNull();
    const used = tpl({ dataDisk: known(kept) }, { kind: 'kept', state: 'consumed', consumedBy: 'b' });
    expect(hasReattachableDisk(used)).toBe(false);
    expect(referenceBlockedReason(used)).toMatch(/already re-attached/);
    expect(referenceBlockedReason(tpl({}, { kind: 'kept', state: 'reserved' }))).toMatch(/held by another start/);
  });
});

describe('settingRows / whatItCreatesLine — Known or Not known, with the reason; never a default', () => {
  it('lists every setting once, in a fixed order', () => {
    expect(settingRows(tpl()).map((r) => r.key)).toEqual(['accountId', 'region', 'size', 'priority', 'maxPrice', 'project', 'osDiskGb', 'publicIp', 'dataDisk', 'sshKey', 'schedule']);
  });
  it('an unknown setting reads "Not known — <reason>" and is flagged unknown', () => {
    const rows = settingRows(tpl({ publicIp: { kind: 'unknown', reason: 'the network could not be read' } }));
    expect(rows.find((r) => r.key === 'publicIp')).toEqual({ key: 'publicIp', label: 'Public IP', text: 'Not known — the network could not be read', known: false });
  });
  it('the one-line summary says what it would create, and says "not known" instead of guessing', () => {
    expect(whatItCreatesLine(tpl())).toBe('Spot · Standard_D2as_v5 · eastus · 128 GiB OS disk + 256 GiB data disk');
    expect(whatItCreatesLine(tpl({ size: { kind: 'unknown', reason: 'x' }, dataDisk: { kind: 'unknown', reason: 'x' } }))).toBe('Spot · size not known · eastus · 128 GiB OS disk + data disk not known');
  });
  it('the schedule row prints days and window, or "None — manual start"', () => {
    const on = settingRows(tpl({ schedule: known({ enabled: true, openUk: '08:00', closeUk: '20:00', days: [1, 2, 3, 4, 5], tz: 'Europe/London' }) })).find((r) => r.key === 'schedule')!;
    expect(on.text).toBe('Mon–Fri 08:00–20:00 (Europe/London)');
    expect(settingRows(tpl()).find((r) => r.key === 'schedule')!.text).toBe('None — manual start');
  });
  it('daysPhrase: ranges, lists, every day, none', () => {
    expect(daysPhrase([1, 2, 3, 4, 5])).toBe('Mon–Fri');
    expect(daysPhrase([1, 3])).toBe('Mon, Wed');
    expect(daysPhrase([1, 2, 3, 4, 5, 6, 7])).toBe('every day');
    expect(daysPhrase([])).toBe('no days');
  });
  it('the OS note tells the truth about a fresh machine (decision Q1)', () => {
    expect(OS_NOTE).toMatch(/fresh machine/);
    expect(OS_NOTE).toMatch(/installed software and files are not included/);
  });
});
