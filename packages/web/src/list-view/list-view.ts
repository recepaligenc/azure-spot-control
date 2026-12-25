// The shared LIST-VIEW model + engine — the ONE way every list screen filters, groups, and sorts (§4.0
// UI-CONSISTENCY canon). It exists to make the SizeExplorer class of bug STRUCTURALLY impossible: filter, group,
// and sort are THREE orthogonal axes, so they are three separate declarations here, never fused into one control.
// This module is PRESENTATION ordering only — it must NOT pollute the domain contracts (@idlezero/contracts); a screen
// DERIVES its controls + behaviour from these specs instead of hand-rolling ad-hoc sort/filter code per screen.

export type SortDir = 'asc' | 'desc';

/** One sort key: a field id + its OWN direction. Sorting is an ORDERED LIST of these (multi-key), never a single
 *  field with a baked-in direction — that fusion is exactly the defect this model removes. */
export interface SortCriterion {
  field: string;
  dir: SortDir;
}

/** The §4.8 semantic control class a filterable field maps to. A DISCRETE field (a standard tier set: vCPU, RAM,
 *  data-disk count) can only ever render a BOUNDED control (a min–max Select of the REAL values) — never a free
 *  NumberInput. A RANGE field is continuous numeric. A BOOLEAN field is a facet toggle/chip. */
export type FieldControl = 'discrete' | 'range' | 'boolean' | 'text';

/** A field the user can SORT and/or FILTER by. `value` extracts a comparable (number | string | null) from an item;
 *  `control` declares how a filter for it must be rendered (the typed-control rule — a discrete field cannot become
 *  a free number box). One declaration drives both the sort registry and the filter control factory. */
export interface FieldSpec<T> {
  id: string;
  label: string;
  value: (item: T) => number | string | null;
  control?: FieldControl;
}

/** A filter predicate over the item set — the FILTER axis, kept entirely separate from SORT. */
export interface FilterSpec<T> {
  id: string;
  test: (item: T) => boolean;
}

/**
 * Compare two extracted values under a direction. NULLS ALWAYS SORT LAST, regardless of direction — a size whose
 * vCPU/price is unknown ("—") must never win the top slot (cost-honesty: unknown is not "cheapest/biggest"). Numbers
 * compare numerically; anything else by locale string.
 */
export function compareValues(a: number | string | null, b: number | string | null, dir: SortDir): number {
  if (a == null && b == null) return 0;
  if (a == null) return 1; // a is unknown → after b
  if (b == null) return -1; // b is unknown → after a
  const base = typeof a === 'number' && typeof b === 'number' ? a - b : String(a).localeCompare(String(b));
  return dir === 'asc' ? base : -base;
}

/** A stable multi-key comparator from an ordered criteria list + the field registry. Unknown field ids are skipped
 *  (never throw). Ties fall through to the next key; an all-equal pair keeps input order (Array.sort is stable). */
export function multiKeyComparator<T>(criteria: SortCriterion[], fields: Record<string, FieldSpec<T>>): (a: T, b: T) => number {
  return (a, b) => {
    for (const c of criteria) {
      const f = fields[c.field];
      if (!f) continue;
      const cmp = compareValues(f.value(a), f.value(b), c.dir);
      if (cmp !== 0) return cmp;
    }
    return 0;
  };
}

/**
 * The engine: FILTER (narrow) → SORT (order). Grouping is applied separately by the caller (a presentation split),
 * so the three axes never entangle. Pure + non-mutating (sorts a copy).
 */
export function applyListView<T>(
  items: T[],
  opts: { filters?: FilterSpec<T>[]; sort?: SortCriterion[]; fields: Record<string, FieldSpec<T>> },
): T[] {
  const filtered = (opts.filters ?? []).reduce((acc, f) => acc.filter((it) => f.test(it)), items);
  if (!opts.sort || opts.sort.length === 0) return filtered;
  return [...filtered].sort(multiKeyComparator(opts.sort, opts.fields));
}

/** Partition already-ordered items into buckets by a field's value (the GROUP axis — presentation only). A null
 *  field = one bucket (no grouping). Within-group order is preserved (the list is pre-sorted). Buckets appear in
 *  first-seen order, so a purpose-sorted list groups in that same order. */
export function groupItems<T>(items: T[], field: FieldSpec<T> | null): { key: string; items: T[] }[] {
  if (!field) return items.length ? [{ key: '', items }] : [];
  const map = new Map<string, T[]>();
  for (const it of items) {
    const k = String(field.value(it) ?? '');
    const bucket = map.get(k);
    if (bucket) bucket.push(it);
    else map.set(k, [it]);
  }
  return [...map.entries()].map(([key, groupedItems]) => ({ key, items: groupedItems }));
}

/**
 * The SORTED DISTINCT numeric values of a DISCRETE field across the catalog — the option set a bounded min–max
 * Select is built from (the §4.8 "pick from REAL values, never type a number" rule). Nulls are dropped (an unknown
 * value is not a selectable tier). Ascending, de-duplicated.
 */
export function discreteDomain<T>(items: T[], field: FieldSpec<T>): number[] {
  const seen = new Set<number>();
  for (const it of items) {
    const v = field.value(it);
    if (typeof v === 'number' && Number.isFinite(v)) seen.add(v);
  }
  return [...seen].sort((a, b) => a - b);
}
