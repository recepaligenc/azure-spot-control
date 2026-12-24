import { describe, it, expect } from 'vitest';
import { lockedNavViews } from './SaasSidebar';

describe('lockedNavViews — capability-gated nav (design §7 / codex F11)', () => {
  it('locks Create box when the create capability is not effective on any account', () => {
    expect(lockedNavViews(new Set())).toContain('create');
    expect(lockedNavViews(new Set(['observe', 'power']))).toContain('create');
  });

  it('unlocks Create box once create is effective somewhere', () => {
    expect(lockedNavViews(new Set(['create']))).not.toContain('create');
  });

  it('does NOT capability-gate cost/monitoring nav (they degrade internally — F11)', () => {
    const locked = lockedNavViews(new Set()); // nothing effective
    expect(locked).not.toContain('cost');
    expect(locked).not.toContain('observe');
    expect(locked).not.toContain('financials');
    // only create is nav-gated
    expect(locked).toEqual(['create']);
  });
});
