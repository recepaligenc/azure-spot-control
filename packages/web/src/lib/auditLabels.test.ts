import { describe, expect, it } from 'vitest';
import { auditLabel } from './auditLabels';

describe('auditLabel — the reader\'s words for an audit code', () => {
  it('names the codes the server writes for a box', () => {
    expect(auditLabel('power-failed')).toBe('Start or stop failed');
    expect(auditLabel('override-clear')).toBe('Manual override cleared');
    expect(auditLabel('evicted')).toBe('Evicted by Azure (spot capacity reclaimed)');
  });
  it('keeps the qualifier the server appends after ":" — it is the fact the reader needs', () => {
    expect(auditLabel('access-mode-set:private')).toBe('Access mode set (private)');
    expect(auditLabel('drift-detected:ok')).toBe('Network drift detected (ok)');
  });
  it('an UNKNOWN code is shown in its own words — never mapped to the nearest-sounding label', () => {
    expect(auditLabel('event-superseded')).toBe('Event superseded');
    expect(auditLabel('brand_new-code')).toBe('Brand new code');
  });
  it('blank or missing is said as unrecorded, not as an empty cell', () => {
    expect(auditLabel('')).toBe('Unrecorded action');
    expect(auditLabel('   ')).toBe('Unrecorded action');
    expect(auditLabel(undefined as unknown as string)).toBe('Unrecorded action');
  });
});
