import { closureRowsForNewOrg, isInScope, subtreeOf, type ClosureRow } from './org-closure';

// Build a small tree:  root → eng → platform   and   root → sales
function buildTree(): ClosureRow[] {
  let closure: ClosureRow[] = closureRowsForNewOrg('root', null, []);
  const eng = closureRowsForNewOrg('eng', 'root', closure.filter((r) => r.descendantId === 'root'));
  closure = [...closure, ...eng];
  const platform = closureRowsForNewOrg('platform', 'eng', closure.filter((r) => r.descendantId === 'eng'));
  closure = [...closure, ...platform];
  const sales = closureRowsForNewOrg('sales', 'root', closure.filter((r) => r.descendantId === 'root'));
  return [...closure, ...sales];
}

describe('closureRowsForNewOrg', () => {
  it('a root org gets only a self-row (depth 0)', () => {
    expect(closureRowsForNewOrg('root', null, [])).toEqual([{ ancestorId: 'root', descendantId: 'root', depth: 0 }]);
  });

  it('a child links to ALL ancestors at increasing depth + its own self-row', () => {
    const closure = buildTree();
    const platformRows = closure.filter((r) => r.descendantId === 'platform');
    // platform's ancestors: platform(0), eng(1), root(2)
    expect(platformRows).toEqual(
      expect.arrayContaining([
        { ancestorId: 'platform', descendantId: 'platform', depth: 0 },
        { ancestorId: 'eng', descendantId: 'platform', depth: 1 },
        { ancestorId: 'root', descendantId: 'platform', depth: 2 },
      ]),
    );
    expect(platformRows).toHaveLength(3);
  });
});

describe('isInScope (what RLS enforces)', () => {
  const closure = buildTree();

  it('an org sees ITSELF', () => {
    expect(isInScope('platform', 'platform', closure)).toBe(true);
  });

  it('an ancestor sees its DESCENDANTS (root sees eng, platform, sales)', () => {
    expect(isInScope('eng', 'root', closure)).toBe(true);
    expect(isInScope('platform', 'root', closure)).toBe(true);
    expect(isInScope('sales', 'root', closure)).toBe(true);
  });

  it('a descendant does NOT see its ancestors (eng cannot see root)', () => {
    expect(isInScope('root', 'eng', closure)).toBe(false);
  });

  it('SIBLINGS are isolated (eng cannot see sales, and vice-versa)', () => {
    expect(isInScope('sales', 'eng', closure)).toBe(false);
    expect(isInScope('eng', 'sales', closure)).toBe(false);
    expect(isInScope('platform', 'sales', closure)).toBe(false); // cross-subtree
  });

  it('a mid-tree node sees its own subtree only (eng sees eng+platform, not root/sales)', () => {
    expect(isInScope('platform', 'eng', closure)).toBe(true);
    expect(isInScope('eng', 'eng', closure)).toBe(true);
    expect(isInScope('root', 'eng', closure)).toBe(false);
    expect(isInScope('sales', 'eng', closure)).toBe(false);
  });

  it('NO active org context ⇒ nothing in scope (fail closed — mirrors null-safe RLS)', () => {
    expect(isInScope('platform', null, closure)).toBe(false);
  });

  it('an UNKNOWN active org sees nothing', () => {
    expect(isInScope('platform', 'ghost', closure)).toBe(false);
  });
});

describe('subtreeOf', () => {
  it('returns the active org + all descendants', () => {
    const closure = buildTree();
    expect(subtreeOf('eng', closure).sort()).toEqual(['eng', 'platform']);
    expect(subtreeOf('root', closure).sort()).toEqual(['eng', 'platform', 'root', 'sales']);
    expect(subtreeOf('platform', closure)).toEqual(['platform']);
  });
});
