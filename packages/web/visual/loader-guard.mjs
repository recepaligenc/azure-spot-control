// What counts as "this screen is still loading" for the visual check. Two shapes:
//  1. an element LABELLED as loading (a spinner: aria-label="Loading budgets");
//  2. a STATUS TEXT that starts with "Loading" — the placeholder the shell shows while a screen's own code is
//     still being fetched (`<Suspense fallback>` in SaasShell.tsx), and a screen's own "Loading …" line.
// Shape 2 was missing until 2026-12-24 (TEST-F-006): on a slow machine the guard answered "not loading" while the
// placeholder was up, so the check could judge a screen that had not arrived yet, or — when the screen's spinner
// mounted between the guard's two reads — fail with a false "still loading after 8s" about 4 s into the capture.
//
// Closed Mantine Collapse content stays mounted, aria-hidden and inert. Such a loader
// is not a loading screen; a visible loader elsewhere must still block the capture.
export function screenLoaders(main) {
  const labelled = main.getByLabel(/loading/i);
  const statusText = main.locator('[role="status"]').filter({ hasText: /^\s*Loading\b/i });
  return labelled.or(statusText).and(main.locator(':visible:not([aria-hidden="true"], [inert], [aria-hidden="true"] *, [inert] *)'));
}
