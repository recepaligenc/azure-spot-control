import { useEffect, useRef } from 'react';
import { Badge, Checkbox, Group, Select, Text } from '@mantine/core';
import { ROLES, getPlatformAdmin, getRole, setPlatformAdmin, setRole, type Role } from './roles';
import { SCENARIOS, getScenario, setScenario, type Scenario } from './scenarios';

// Dev-only bar (rendered only when VITE_MOCK): switch the simulated role + scenario
// so every permission state and domain failure mode is demoable. Reloads to refetch.
//
// PINNED TO THE BOTTOM, and that is the fix rather than a preference (2026-08-25).
// It used to be `position: sticky; top: 0; zIndex: 1000`, which put it in a fight with the application's own fixed
// header for the top of the viewport — a fight it won. At narrow widths the bar wraps to two rows and covered the
// header completely: the burger, the product title and the user menu were unreachable at 400px IN MOCK MODE. That
// is not a shipped defect (this package is a devDependency and is proven absent from the production build), but it
// made narrow-viewport verification blind to the header — which is exactly how a navigation defect sat unnoticed
// until an eyes-on capture could not click through at 400px.
//
// Moving it to the bottom removes the conflict BY CONSTRUCTION instead of tuning z-index or heights against a
// layout this package must not know about: the app owns the top, the dev bar owns a strip at the bottom, and
// neither has to be aware of the other (§4.0 — the mock layer never reaches into app internals).
/** The strip's own height, in pixels — one number, used both to draw it and to reserve room for it. */
const BAR_HEIGHT = 44;

export function MockBar() {
  /**
   * RESERVE THE STRIP'S OWN SPACE — the mirror of the defect that moved it here (2026-08-31).
   *
   * Pinning the bar to the bottom stopped it covering the app HEADER; being `position: fixed`, it then covered the
   * last ~44px of every page instead. Narrow-viewport mock verification could not see or click whatever sat there,
   * which is the same blindness in a new place — and the reason the original was worth fixing at all.
   *
   * Body padding rather than a layout change: the bar reserves ITS OWN room and removes it again on unmount, so the
   * app is never asked to know a dev-only overlay exists (§4.0). Restoring the previous value rather than clearing
   * it means this cannot quietly delete a padding somebody else set.
   */
  /**
   * …AND FOR THE FIXED NAVBAR, AT THE HEIGHT THE BAR ACTUALLY HAS (2026-09-22). Body padding cannot reach a
   * `position: fixed` element, so the app's navbar kept its full height and its LAST item sat under the bar: at 1440px
   * "Settings & policies" could not be clicked once it became the last item. And the reservation was a constant 44px
   * while the bar wraps to two rows on a narrow screen. So the bar measures itself and sets Mantine's own public
   * `--app-shell-footer-offset` — the variable AppShell reads for a footer, unset when the app declares none — which
   * shortens the navbar and pads the main area by exactly what the bar covers. Still no knowledge of the app (§4.0):
   * only of the component library both already use. The 44px single-row height stays the floor, so a context that
   * cannot measure (jsdom) reserves what the bar needs at its smallest.
   */
  /**
   * …BUT ONLY ONCE (same-model falsification T13, 2026-09-22). The AppShell main area already pads its bottom by the
   * footer offset AND has a `min-height` of the whole viewport, so body padding on top of it made every mock page
   * scroll by the bar's height even when it had nothing below the fold. So the body is padded only where there is no
   * AppShell main to do it (the sign-in screen, for one) — re-checked when the page's structure changes, because the
   * shell mounts after sign-in, long after this bar. What the bar does NOT do: add to a footer the app declares
   * itself — it would replace that offset. The app declares none, and MockBar.placement.test.tsx fails if it ever does.
   */
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const root = document.documentElement;
    const previousPadding = document.body.style.paddingBottom;
    const previousOffset = root.style.getPropertyValue('--app-shell-footer-offset');
    const reserve = () => {
      const measured = Math.ceil(ref.current?.getBoundingClientRect().height ?? 0);
      const px = `${Math.max(BAR_HEIGHT, measured)}px`;
      const shellPadsItself = document.querySelector('.mantine-AppShell-main') !== null;
      document.body.style.paddingBottom = shellPadsItself ? previousPadding : px;
      root.style.setProperty('--app-shell-footer-offset', px);
    };
    reserve();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(reserve);
    if (observer && ref.current) observer.observe(ref.current);
    // Structure changes (the shell mounting or unmounting) re-decide who pads; one check per frame at most.
    let frame = 0;
    const structure = typeof MutationObserver === 'undefined' ? null : new MutationObserver(() => {
      if (frame) return;
      frame = requestAnimationFrame(() => { frame = 0; reserve(); });
    });
    structure?.observe(document.body, { childList: true, subtree: true });
    return () => {
      observer?.disconnect();
      structure?.disconnect();
      if (frame) cancelAnimationFrame(frame);
      document.body.style.paddingBottom = previousPadding;
      if (previousOffset) root.style.setProperty('--app-shell-footer-offset', previousOffset);
      else root.style.removeProperty('--app-shell-footer-offset');
    };
  }, []);

  return (
    <Group
      ref={ref}
      gap="sm"
      px="md"
      py={6}
      justify="center"
      style={{
        background: '#2b2358',
        color: 'white',
        position: 'fixed',
        left: 0,
        right: 0,
        bottom: 0,
        zIndex: 1000,
      }}
    >
      <Badge color="grape" variant="filled" radius="sm">
        MOCK
      </Badge>
      <Text size="xs" c="gray.3">
        role
      </Text>
      <Select
        size="xs"
        aria-label="Mock role"
        w={130}
        data={ROLES}
        value={getRole()}
        onChange={(v) => {
          if (v) {
            setRole(v as Role);
            window.location.reload();
          }
        }}
      />
      <Text size="xs" c="gray.3">
        scenario
      </Text>
      <Select
        size="xs"
        aria-label="Mock scenario"
        w={150}
        data={SCENARIOS}
        value={getScenario()}
        onChange={(v) => {
          if (v) {
            setScenario(v as Scenario);
            window.location.reload();
          }
        }}
      />
      {/* The host operator is a GLOBAL role, not an org role — its own switch (off = what a customer admin sees). */}
      <Checkbox
        size="xs"
        label={<Text size="xs" c="gray.3" span>platform admin</Text>}
        checked={getPlatformAdmin()}
        onChange={(e) => {
          setPlatformAdmin(e.currentTarget.checked);
          window.location.reload();
        }}
      />
    </Group>
  );
}
