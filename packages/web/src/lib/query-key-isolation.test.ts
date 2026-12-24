/**
 * Per-user / per-org data must never survive a user boundary in the react-query cache.
 *
 * WHY THIS TEST EXISTS RATHER THAN A KEY-NAMING RULE. Several query keys are static — `['audit']`, `['mt-alerts']`,
 * `['status']` — while the data behind them is ORG-SCOPED. That is safe today for two reasons, and only those two:
 * the UI has no in-session org switcher (the active org is resolved server-side per session), and every user
 * boundary clears the whole cache. The second is the fragile one: it is a single `queryClient.clear()` call that a
 * refactor could drop without any test noticing, and the failure would be silent — one user's audit rows rendered
 * for the next.
 *
 * So the property under test is the INVARIANT the static keys rely on, not the key names. (The dead `useOrgRole`
 * hook that originally carried this finding had a static `['org-context']` key and zero consumers; it was deleted
 * rather than fixed — unreferenced code cannot be made safe, only removed.)
 */
// Imported EXPLICITLY, like every other test in this package. Relying on vitest globals type-checks locally (dev
// dependencies present) but FAILS the production image build, where the web Dockerfile's builder resolves types
// differently — and that failure blocked every `docker compose build web` from 2026-07-28 until it was found on
// 2026-08-09, so the running UI silently could not be updated at all.
import { describe, expect, it } from 'vitest';
import { QueryClient } from '@tanstack/react-query';

describe('query-cache isolation at a user boundary', () => {
  it('clear() removes cached ORG-SCOPED entries, so a static key cannot leak across users', () => {
    const qc = new QueryClient();
    qc.setQueryData(['audit'], [{ id: 'a1', detail: 'org A audit row' }]);
    qc.setQueryData(['mt-alerts'], [{ id: 'x', severity: 'warn' }]);
    expect(qc.getQueryData(['audit'])).toBeDefined();

    qc.clear();

    expect(qc.getQueryData(['audit'])).toBeUndefined();
    expect(qc.getQueryData(['mt-alerts'])).toBeUndefined();
  });

  it('the auth module still CALLS clear() on a user boundary — the invariant the static keys depend on', async () => {
    // Asserted against the source rather than by driving the whole auth flow: what must not regress is that the
    // call exists on the boundary path. Losing it is the silent failure this file guards.
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const src = readFileSync(join(__dirname, '..', 'auth.tsx'), 'utf8');
    expect(src).toMatch(/queryClient\.clear\(\)/);
  });

  it('the dead useOrgRole hook is gone — an unreferenced hook with a static key cannot be made safe', async () => {
    const { existsSync } = await import('node:fs');
    const { join } = await import('node:path');
    expect(existsSync(join(__dirname, 'useOrgRole.ts'))).toBe(false);
  });
});
