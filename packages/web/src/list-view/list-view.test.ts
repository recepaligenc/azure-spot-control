import { describe, expect, it } from 'vitest';
import { applyListView, compareValues, discreteDomain, groupItems, multiKeyComparator, type FieldSpec } from './list-view';

interface Sz { name: string; vcpu: number | null; gpu: number; cat: string; spot: number | null }
const sz = (name: string, vcpu: number | null, gpu: number, cat: string, spot: number | null): Sz => ({ name, vcpu, gpu, cat, spot });

const FIELDS: Record<string, FieldSpec<Sz>> = {
  vcpu: { id: 'vcpu', label: 'vCPU', value: (s) => s.vcpu, control: 'discrete' },
  gpu: { id: 'gpu', label: 'GPU', value: (s) => s.gpu, control: 'discrete' },
  cat: { id: 'cat', label: 'Purpose', value: (s) => s.cat, control: 'text' },
  spot: { id: 'spot', label: 'spot $/hr', value: (s) => s.spot, control: 'range' },
};

describe('compareValues — direction + nulls-last', () => {
  it('numbers compare numerically under the direction', () => {
    expect(compareValues(2, 8, 'asc')).toBeLessThan(0);
    expect(compareValues(2, 8, 'desc')).toBeGreaterThan(0);
  });
  it('nulls ALWAYS sort last, regardless of direction (unknown never wins the top slot)', () => {
    expect(compareValues(null, 5, 'asc')).toBe(1);
    expect(compareValues(null, 5, 'desc')).toBe(1); // still last even descending
    expect(compareValues(5, null, 'desc')).toBe(-1);
    expect(compareValues(null, null, 'asc')).toBe(0);
  });
  it('non-numbers compare by locale string', () => {
    expect(compareValues('a', 'b', 'asc')).toBeLessThan(0);
    expect(compareValues('a', 'b', 'desc')).toBeGreaterThan(0);
  });
});

describe('multiKeyComparator — ordered multi-key sort', () => {
  it('sorts by the FIRST key, then breaks ties with the SECOND (each its own direction)', () => {
    const items = [sz('a', 8, 0, 'gp', 0.4), sz('b', 8, 2, 'gpu', 0.9), sz('c', 4, 0, 'gp', 0.2)];
    // gpu desc, then vcpu asc: b(gpu2) first; then a & c (gpu0) by vcpu asc → c(4) before a(8)
    const out = [...items].sort(multiKeyComparator([{ field: 'gpu', dir: 'desc' }, { field: 'vcpu', dir: 'asc' }], FIELDS));
    expect(out.map((s) => s.name)).toEqual(['b', 'c', 'a']);
  });
  it('an unknown field id is skipped, never throws', () => {
    const items = [sz('a', 8, 0, 'gp', 0.4), sz('b', 4, 0, 'gp', 0.2)];
    const out = [...items].sort(multiKeyComparator([{ field: 'nope', dir: 'asc' }, { field: 'vcpu', dir: 'asc' }], FIELDS));
    expect(out.map((s) => s.name)).toEqual(['b', 'a']);
  });
  it('a null-valued item sinks to the bottom even when sorting descending', () => {
    const items = [sz('known', 8, 0, 'gp', 0.4), sz('unknown', null, 0, 'gp', null)];
    const out = [...items].sort(multiKeyComparator([{ field: 'vcpu', dir: 'desc' }], FIELDS));
    expect(out.map((s) => s.name)).toEqual(['known', 'unknown']);
  });
});

describe('applyListView — filter → sort (axes stay separate, non-mutating)', () => {
  const items = [sz('a', 8, 0, 'gp', 0.4), sz('b', 8, 2, 'gpu', 0.9), sz('c', 4, 0, 'gp', 0.2)];
  it('filters then sorts; the input array is not mutated', () => {
    const out = applyListView(items, {
      filters: [{ id: 'gpuOnly', test: (s) => s.gpu > 0 || s.vcpu === 8 }],
      sort: [{ field: 'vcpu', dir: 'asc' }, { field: 'gpu', dir: 'desc' }],
      fields: FIELDS,
    });
    expect(out.map((s) => s.name)).toEqual(['b', 'a']); // c(vcpu4,gpu0) filtered out; a&b vcpu8 → gpu desc → b,a
    expect(items[0].name).toBe('a'); // original order untouched
  });
  it('no sort → filtered order preserved', () => {
    const out = applyListView(items, { filters: [{ id: 'all', test: () => true }], fields: FIELDS });
    expect(out.map((s) => s.name)).toEqual(['a', 'b', 'c']);
  });
  it('multiple filters AND together', () => {
    const out = applyListView(items, { filters: [{ id: 'gp', test: (s) => s.cat === 'gp' }, { id: 'big', test: (s) => (s.vcpu ?? 0) >= 8 }], fields: FIELDS });
    expect(out.map((s) => s.name)).toEqual(['a']);
  });
});

describe('groupItems — the GROUP axis (presentation partition)', () => {
  it('null field → a single bucket (no grouping)', () => {
    expect(groupItems([sz('a', 8, 0, 'gp', 0.4)], null)).toEqual([{ key: '', items: [sz('a', 8, 0, 'gp', 0.4)] }]);
  });
  it('partitions by field value in first-seen order, preserving within-group order', () => {
    const items = [sz('a', 8, 0, 'gpu', 0.4), sz('b', 4, 0, 'gp', 0.2), sz('c', 2, 0, 'gpu', 0.1)];
    const groups = groupItems(items, FIELDS.cat);
    expect(groups.map((g) => g.key)).toEqual(['gpu', 'gp']);
    expect(groups[0].items.map((s) => s.name)).toEqual(['a', 'c']);
  });
  it('empty input → no buckets', () => {
    expect(groupItems([], FIELDS.cat)).toEqual([]);
  });
});

describe('discreteDomain — the bounded-Select option set (§4.8: pick real values, never type)', () => {
  it('returns the SORTED DISTINCT numeric values, dropping nulls', () => {
    const items = [sz('a', 8, 0, 'gp', 0.4), sz('b', 8, 0, 'gp', 0.2), sz('c', 2, 0, 'gp', 0.1), sz('d', null, 0, 'gp', null)];
    expect(discreteDomain(items, FIELDS.vcpu)).toEqual([2, 8]); // de-duped, sorted, null dropped
  });
  it('an all-unknown field → an empty domain (no fabricated tiers)', () => {
    const items = [sz('a', null, 0, 'gp', null)];
    expect(discreteDomain(items, FIELDS.vcpu)).toEqual([]);
  });
});
