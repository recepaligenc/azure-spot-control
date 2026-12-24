// Pure org-hierarchy CLOSURE logic (§3.6 domain-pure) — the source of truth the Postgres RLS `app.org_in_scope`
// function mirrors. A transitive-closure table: one row per (ancestor, descendant, depth), including each org's
// self-row (depth 0). Reparenting is FORBIDDEN in P0 (design §4a), so a newly-created org has no descendants and
// no cycle is possible. No I/O — trivially unit-testable, and the RLS SQL is a 1:1 translation of isInScope.

export interface ClosureRow {
  ancestorId: string;
  descendantId: string;
  depth: number;
}

/**
 * The closure rows to INSERT when creating org `newId` under `parentId`. `parentClosure` is every existing
 * ClosureRow whose `descendantId === parentId` (the parent's full ancestor chain, including its own self-row).
 * For a ROOT org pass `parentId = null` (and `parentClosure` is ignored). Returns the new org's self-row plus a
 * row linking each of the parent's ancestors to the new org at depth+1.
 */
export function closureRowsForNewOrg(newId: string, parentId: string | null, parentClosure: ClosureRow[]): ClosureRow[] {
  const rows: ClosureRow[] = [{ ancestorId: newId, descendantId: newId, depth: 0 }]; // self-row (depth 0)
  if (parentId) {
    for (const r of parentClosure) {
      if (r.descendantId === parentId) {
        rows.push({ ancestorId: r.ancestorId, descendantId: newId, depth: r.depth + 1 });
      }
    }
  }
  return rows;
}

/**
 * Is `rowOrgId` inside the subtree of `activeOrgId` (ancestor-or-self), per the closure? This is exactly what
 * RLS enforces: a row is visible iff the active org is an ancestor-or-self of the row's org. An UNKNOWN active
 * org (none of its closure rows present) ⇒ false (fails closed — mirrors the null-safe RLS policy).
 */
export function isInScope(rowOrgId: string, activeOrgId: string | null, closure: ClosureRow[]): boolean {
  if (!activeOrgId) return false; // no active org context ⇒ nothing in scope (fail closed)
  return closure.some((r) => r.ancestorId === activeOrgId && r.descendantId === rowOrgId);
}

/** The id of every org in `activeOrgId`'s subtree (ancestor-or-self side), for app-layer scoping/tests. */
export function subtreeOf(activeOrgId: string, closure: ClosureRow[]): string[] {
  return closure.filter((r) => r.ancestorId === activeOrgId).map((r) => r.descendantId);
}
