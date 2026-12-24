import { createHash } from 'node:crypto';
import { isCanonicalFingerprint, projectBoxSshKeys, sanitizeSshObservation } from './ssh-observation';

const fp = (seed: string): string =>
  'SHA256:' + createHash('sha256').update(seed).digest('base64').replace(/=+$/, '');
const NOW = Date.parse('2026-07-19T12:00:00Z');
const T = new Date(NOW - 30_000); // 30s ago — fresh under the 120s window
const FRESH = 120_000;

describe('sanitizeSshObservation — hostile-input gate (design rev 6)', () => {
  it('accepts a complete ok scan (deduped canonical fingerprints), stamping SERVER receive time', () => {
    const r = sanitizeSshObservation({ status: 'ok', fingerprints: [fp('a'), fp('b')] }, T);
    expect(r).toEqual({ status: 'ok', fingerprints: [fp('a'), fp('b')], observedAt: T });
  });

  it('accepts a genuine EMPTY ok scan (complete scan, zero keys)', () => {
    expect(sanitizeSshObservation({ status: 'ok', fingerprints: [] }, T)).toMatchObject({ status: 'ok', fingerprints: [] });
  });

  it('REJECTS ok without a fingerprints array (never reads as an empty scan — codex R2-B6)', () => {
    expect(sanitizeSshObservation({ status: 'ok' }, T)).toBeNull();
  });

  it('rejects duplicates, non-canonical entries, >64 entries, and fingerprints outside ok', () => {
    expect(sanitizeSshObservation({ status: 'ok', fingerprints: [fp('a'), fp('a')] }, T)).toBeNull();
    expect(sanitizeSshObservation({ status: 'ok', fingerprints: ['SHA256:not-canonical!!'] }, T)).toBeNull();
    expect(sanitizeSshObservation({ status: 'ok', fingerprints: Array.from({ length: 65 }, (_, i) => fp('k' + i)) }, T)).toBeNull();
    expect(sanitizeSshObservation({ status: 'truncated', fingerprints: [fp('a')] }, T)).toBeNull();
  });

  it('accepts every explicit-unknown status; rejects unknown statuses and non-objects', () => {
    for (const s of ['unavailable', 'permission-denied', 'too-many', 'truncated']) {
      expect(sanitizeSshObservation({ status: s }, T)).toEqual({ status: s, observedAt: T });
    }
    expect(sanitizeSshObservation({ status: 'weird' }, T)).toBeNull();
    expect(sanitizeSshObservation('ok', T)).toBeNull();
    expect(sanitizeSshObservation(null, T)).toBeNull();
  });
});

describe('isCanonicalFingerprint — exact 32-byte no-padding base64 rule (codex R4-NB3)', () => {
  it('accepts a real SHA256 fingerprint and rejects padded/short/regex-only lookalikes', () => {
    expect(isCanonicalFingerprint(fp('x'))).toBe(true);
    expect(isCanonicalFingerprint(fp('x') + '=')).toBe(false); // padding forbidden
    expect(isCanonicalFingerprint('SHA256:' + 'A'.repeat(42))).toBe(false); // wrong length
    expect(isCanonicalFingerprint('MD5:' + 'A'.repeat(43))).toBe(false);
  });
});

describe('projectBoxSshKeys — evidence-fresh verdicts (comparison only, no raw fingerprints)', () => {
  const assigned = [{ fingerprint: fp('mine'), label: 'laptop' }, { fingerprint: fp('team'), savedKeyId: 'k2' }];

  it('no assigned snapshot → undefined (pre-W3 rows show nothing, not a false state)', () => {
    expect(projectBoxSshKeys(null, null, NOW, FRESH)).toBeUndefined();
    expect(projectBoxSshKeys([], null, NOW, FRESH)).toBeUndefined();
  });

  it('never observed → not-reported (distinct copy from unknown — codex R2-NB2)', () => {
    const r = projectBoxSshKeys(assigned, null, NOW, FRESH)!;
    expect(r.assigned.map((a) => a.verdict)).toEqual(['not-reported', 'not-reported']);
    expect(r.unassignedObservedCount).toBeUndefined();
  });

  it('fresh ok → reported-installed / not-in-last-report + the unassigned COUNT (never fingerprints)', () => {
    const obs = { status: 'ok' as const, fingerprints: [fp('mine'), fp('stray1'), fp('stray2')], observedAt: T };
    const r = projectBoxSshKeys(assigned, obs, NOW, FRESH)!;
    expect(r.assigned[0].verdict).toBe('reported-installed');
    expect(r.assigned[1].verdict).toBe('not-in-last-report');
    expect(r.unassignedObservedCount).toBe(2);
    expect(JSON.stringify(r)).not.toContain(fp('stray1')); // raw observed fingerprints never leave
  });

  it('a STALE ok never renders as fresh — verdict unknown with reason "stale" + the old timestamp', () => {
    const old = { status: 'ok' as const, fingerprints: [fp('mine')], observedAt: new Date(NOW - FRESH - 1) };
    const r = projectBoxSshKeys(assigned, old, NOW, FRESH)!;
    expect(r.assigned.every((a) => a.verdict === 'unknown' && a.reason === 'stale')).toBe(true);
  });

  it('non-ok statuses (truncated/permission-denied/…) → unknown with the reason named — never "missing"', () => {
    for (const status of ['unavailable', 'permission-denied', 'too-many', 'truncated'] as const) {
      const r = projectBoxSshKeys(assigned, { status, observedAt: T }, NOW, FRESH)!;
      expect(r.assigned[0].verdict).toBe('unknown');
      expect(r.assigned[0].reason).toBe(status);
    }
  });

  it('boundary: exactly at the freshness window is still fresh; one ms past is stale', () => {
    const atLimit = { status: 'ok' as const, fingerprints: [fp('mine')], observedAt: new Date(NOW - FRESH) };
    expect(projectBoxSshKeys(assigned, atLimit, NOW, FRESH)!.assigned[0].verdict).toBe('reported-installed');
    const past = { status: 'ok' as const, fingerprints: [fp('mine')], observedAt: new Date(NOW - FRESH - 1) };
    expect(projectBoxSshKeys(assigned, past, NOW, FRESH)!.assigned[0].verdict).toBe('unknown');
  });
});
