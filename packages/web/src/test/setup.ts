import '@testing-library/jest-dom';
import { afterEach, vi } from 'vitest';
import { cleanup, configure } from '@testing-library/react';

/**
 * HOW LONG A TEST WAITS FOR SOMETHING TO APPEAR (`findBy…`, `waitFor`): 5 s, not the library's 1 s (TEST-F-007).
 *
 * THE FAILURE. Since the 2026-12 redesign the shell loads each screen's code on first use (`lazy` in SaasShell.tsx).
 * In a fresh test worker that first load is real work: for the Cloud accounts screen 0.4 s on a fast idle machine and
 * 1.4 s with half a core (measured 2026-12-24). On a hosted 2-core runner a test that clicked a sidebar entry and then
 * waited the default 1 s for a button on that screen failed "Unable to find role=button" while every assertion was
 * right; the same file throttled to half a core fails the same way.
 *
 * WHY ONE LIMIT HERE and not a longer wait in that test: every test that opens a screen through the shell has the same
 * exposure, and the next one would be found by the next slow run. A wait ends the moment the element appears, so a
 * passing test is no slower; an element that never appears still fails, at 5 s, well inside the 15 s test limit
 * (vite.config.ts `testTimeout`).
 */
configure({ asyncUtilTimeout: 5000 });

/**
 * CLEAR EVERY PENDING TIMER BEFORE THE ENVIRONMENT IS TORN DOWN.
 *
 * THE FAILURE. Mantine schedules `window.setTimeout`s whose effects run `setState`, and several of its hooks return
 * NO cleanup function, so unmounting does not cancel them (`AppShell/use-resizing`, `Transition/use-transition`).
 * When jsdom is torn down first, the callback runs against a missing `window`: React reads `window.event` to pick an
 * update priority and throws `ReferenceError: window is not defined`. Vitest reports it as an unhandled error and the
 * run FAILS even though every assertion passed — intermittently, because whether the timer is still pending at
 * teardown depends on machine load.
 *
 * WHY THE TWO EARLIER ATTEMPTS FAILED, which is the whole lesson:
 *   1. Draining ONE macrotask (`setTimeout(resolve, 0)`) assumed the surviving timer had a 0ms delay. It does not:
 *      `use-resizing` uses `transitionDuration || 0`, and AppShell defaults that to 200ms. A 0ms drain cannot flush a
 *      200ms timer — the mitigation was arithmetically incapable of working, and said otherwise in a comment.
 *   2. Waiting out 250ms in the five files that mount an `AppShell` fixed that ONE source. Six clean full-suite runs
 *      later the failure came back from `Transition/use-transition` in a different file. Chasing sources
 *      one at a time cannot converge: any Mantine component with a non-zero duration is another instance.
 *
 * SO: track every timer the test scheduled and CANCEL what is still pending once the test is over. This is source-
 * agnostic — it does not care which component set the timer or how long it was — and it is cheap, because it cancels
 * rather than waits. It runs after `cleanup()`, i.e. after React's own effect cleanups have had their chance.
 */
const pendingTimers = new Set<unknown>();
const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;

globalThis.setTimeout = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
  // `wrapped` closes over `id`, which is declared BELOW it. That is safe rather than a TDZ hazard: a timer callback
  // cannot run synchronously, so by the time it executes `id` is initialised.
  const wrapped = typeof handler === 'function'
    ? (...a: unknown[]) => {
        pendingTimers.delete(id); // it fired; nothing left to cancel
        return (handler as (...x: unknown[]) => unknown)(...a);
      }
    : handler;
  const id = (realSetTimeout as (...x: never[]) => unknown)(wrapped as never, timeout as never, ...(args as never[]));
  pendingTimers.add(id);
  return id;
}) as typeof globalThis.setTimeout;

globalThis.clearTimeout = ((id?: unknown) => {
  pendingTimers.delete(id);
  return (realClearTimeout as (...x: never[]) => unknown)(id as never);
}) as typeof globalThis.clearTimeout;

afterEach(async () => {
  cleanup(); // unmount first, so React's real effect cleanups run and cancel what they own
  await new Promise<void>((resolve) => realSetTimeout(resolve, 0)); // let already-due 0ms work settle
  for (const id of pendingTimers) realClearTimeout(id as never); // anything still pending can no longer outlive us
  pendingTimers.clear();
});

// Mantine relies on these browser APIs that jsdom doesn't implement.
// Report `prefers-reduced-motion: reduce` as matching so Mantine resolves Transitions SYNCHRONOUSLY instead of via
// setTimeout — otherwise a transition timer can fire AFTER the test env tears down ("window is not defined" in
// use-transition), a non-deterministic unhandled error that fails the run even when all assertions pass (§4.6).
Object.defineProperty(window, 'matchMedia', {
  writable: true,
  value: (query: string) => ({
    matches: /prefers-reduced-motion:\s*reduce/.test(query),
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }),
});

class ResizeObserverMock {
  observe() {}
  unobserve() {}
  disconnect() {}
}
(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = ResizeObserverMock;

// jsdom doesn't implement Element.scrollIntoView; Mantine's Combobox (Select/Autocomplete) calls it on a
// deferred timer to keep the active option in view when the list opens. Left unstubbed it throws
// "scrollIntoView is not a function" AFTER the test completes — a post-teardown unhandled error that can
// false-fail the run even when every assertion passed (§4.6). No-op it uniformly at the DOM seam.
if (!Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = function scrollIntoView() {};
}
