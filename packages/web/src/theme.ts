import { createTheme } from '@mantine/core';
import type { CSSVariablesResolver, MantineColorsTuple } from '@mantine/core';
import { DIMMED_AA, FILLED_AA, LIGHT_TEXT_AA, PAGE_CANVAS_AA, TEXT_AA } from './theme.contrast';

// The product look (UI redesign 2026-12, owner-approved "Mock 2": design/ui-redesign-2026-12/mocks.html, `.m2`),
// mapped onto Mantine. Three traits carry it:
//   • FONT — Nunito, self-hosted (kept from the earlier orion look).
//   • TYPE SCALE — 14px body (0.875rem), an admin-dense base.
//   • BRAND — a blue primary named `brand`: the blue header bar (#4666e1) and filled buttons / active states
//     (#3d5bd6), with softer 8px-radius surfaces and a soft cool shadow under each card.
//
// Nunito is the brand font — Segoe/system fonts remain only as a fallback while
// the woff2 loads.
const NUNITO =
  '"Nunito", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif';

// Brand blue ramp (0=lightest … 9=darkest), one hue (~228°). The two mock tokens anchor it and every value that
// carries text is measured in theme.contrast.test.ts:
//   • shade 5 = #4666e1 — the header bar; white text on it 4.94:1.
//   • shade 6 = #3d5bd6 — filled buttons and active states; white text on it 5.73:1 (pinned as the `-filled` var in
//     theme.contrast.ts, because `primaryShade.light` stays 7 for every OTHER hue — see below).
//   • shade 7 = #3049b8 — light-variant and `c="brand"` text: 7.58:1 on white, 6.08:1 on its tint over the canvas.
const brand: MantineColorsTuple = [
  '#eef2fd', // 0
  '#dbe3fb', // 1
  '#b7c6f5', // 2
  '#91a7ef', // 3
  '#6b87e8', // 4
  '#4666e1', // 5 — header bar
  '#3d5bd6', // 6 — filled / active
  '#3049b8', // 7 — AA text on light surfaces
  '#263b96', // 8
  '#1d2d73', // 9
];

/** The soft card shadow of the approved look (mock `.m2`: `0 4px 18px rgba(30,50,110,.08)`), replacing a border. */
export const CARD_SHADOW = '0 4px 18px rgba(30, 50, 110, 0.08)';

// Colour CONTRAST (§4.5 / finding `a11y-color-contrast`): the brand HUE is fixed;
// we only ensure WCAG 2 AA (4.5:1 normal text). `autoContrast` auto-picks the
// readable text colour on filled surfaces; `aaContrastResolver` (below) darkens
// LIGHTNESS-only the few fills/text tokens that still miss the floor — including
// the `brand` primary (proven in theme.contrast.test.ts).
export const theme = createTheme({
  colors: { brand },
  primaryColor: 'brand',
  // primaryShade is GLOBAL — it picks the shade every unshaded colour (`color="gray"`, `color="orange"` …) resolves
  // at, and the AA tables in theme.contrast.ts were measured at 7. It therefore stays 7; the brand's own filled
  // surface is pinned to shade 6 (#3d5bd6, white 5.73:1) by the resolver's `--mantine-color-brand-filled` instead.
  primaryShade: { light: 7, dark: 8 },
  autoContrast: true,
  luminanceThreshold: 0.3,
  // Softer surfaces: Mantine's own 8px `md` radius for cards, buttons and inputs (the mock's `--rb: 8px`).
  defaultRadius: 'md',
  // The card shadow lives on `xs` because Card's default is the only consumer of `shadow="xs"` in the app.
  shadows: { xs: CARD_SHADOW },
  components: {
    // Cards float on the shadow, not a hairline border. A card that passes `withBorder` itself keeps its border —
    // those are per-screen choices, revisited screen by screen in the later redesign waves.
    Card: { defaultProps: { shadow: 'xs', withBorder: false } },
    /**
     * EVERY modal's close button gets an accessible name (§4.5), here rather than at seven call sites.
     *
     * Mantine renders the × with no text and no label, so axe reports `button-name` (critical) and a screen-reader
     * user hears "button". None of the app's seven modals set it; the visual harness only found it when a modal
     * was first captured OPEN (2026-09-24, D18's termination confirmation). One default fixes the ones that exist
     * and the ones nobody has written yet — seven copies is how six of them would stay wrong.
     */
    Modal: { defaultProps: { closeButtonProps: { 'aria-label': 'Close' } } },
    Drawer: { defaultProps: { closeButtonProps: { 'aria-label': 'Close' } } },
    // Buttons are MEDIUM weight (500), not the Mantine-default 600 semibold.
    Button: { styles: { label: { fontWeight: 500 } } },
    // The soft cool-grey canvas goes ONLY on the main content region — NOT on
    // `--mantine-color-body`, which Paper/Card fall back to (that would turn every
    // card gray too). Body stays white → header, sidebar and cards are white by
    // default and visibly float over this gray Main. The signature admin look.
    AppShell: {
      styles: {
        main: { backgroundColor: PAGE_CANVAS_AA },
      },
    },
    // Admin TABLE: uppercase, tracked, small MUTED headers
    // + row hover on the clickable fleet/cost rows. The header colour is gray-7
    // (#495057 ≈ 7:1), a readable muted — NOT gray-6 (3.3:1, which would fail the
    // gating contrast harness for this 11px header text).
    Table: {
      defaultProps: { highlightOnHover: true },
      styles: {
        th: {
          textTransform: 'uppercase',
          fontSize: '0.6875rem', // 11px
          letterSpacing: '0.04em',
          fontWeight: 600,
          color: 'var(--mantine-color-gray-7)',
        },
      },
    },
    // Badges are rounded-RECTANGLES (4px), not Mantine's default full pill. StatusBadge wraps Badge, so this shapes every
    // status chip consistently.
    Badge: { defaultProps: { radius: 'sm' } },
  },
  // Honor the OS "reduce motion" preference (a11y / CLAUDE.md §4.5).
  respectReducedMotion: true,
  fontFamily: NUNITO,
  fontFamilyMonospace: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
  // A 14px-body admin scale. We lower only the small/body sizes
  // (all already in axe's NORMAL-text floor regime) and keep `xl`=20px unchanged so
  // no coloured large-number crosses the large-text (≥18.66px) contrast threshold
  // downward — i.e. this shrink cannot regress the gating color-contrast harness.
  fontSizes: {
    xs: '0.75rem', // 12
    sm: '0.8125rem', // 13
    md: '0.875rem', // 14 — body
    lg: '1rem', // 16
    xl: '1.25rem', // 20 — kept large so coloured figures stay on the 3:1 floor
  },
  headings: {
    fontFamily: NUNITO,
    fontWeight: '700',
    sizes: {
      h1: { fontSize: '1.5rem', lineHeight: '1.3' }, // 24
      h2: { fontSize: '1.25rem', lineHeight: '1.35' }, // 20
      h3: { fontSize: '1.125rem', lineHeight: '1.4' }, // 18
      h4: { fontSize: '1rem', lineHeight: '1.45' }, // 16
      h5: { fontSize: '0.875rem', lineHeight: '1.5' }, // 14
      h6: { fontSize: '0.8125rem', lineHeight: '1.5' }, // 13
    },
  },
});

/**
 * AA contrast overrides applied as CSS variables (light scheme — the app default).
 *
 * Passed to `<MantineProvider cssVariablesResolver={aaContrastResolver}>`. It
 * darkens (lightness only, hue preserved):
 *   • each failing brand `--mantine-color-<c>-filled` (+ `-hover`) to a passing
 *     darker shade of the SAME hue (white-on-fill ≥ 4.5:1),
 *   • each `--mantine-color-<c>-light-color` to a darker shade so `variant="light"`
 *     TEXT (e.g. the active sidebar NavLink label — the dominant real defect) and
 *     `c="<hue>"` text clear AA, and
 *   • `--mantine-color-dimmed` to an AA-passing gray.
 * `autoContrast` + this resolver together close every pair flagged by the harness.
 */
export const aaContrastResolver: CSSVariablesResolver = () => {
  const light: Record<string, string> = {
    '--mantine-color-dimmed': DIMMED_AA,
    // NB: the gray page canvas is NOT set here — putting it on `--mantine-color-body`
    // would also grey every Paper/Card (they fall back to it). It lives on
    // `AppShell.main` (components block) so cards stay white and float over it.
  };
  for (const [hue, { filled, hover }] of Object.entries(FILLED_AA)) {
    light[`--mantine-color-${hue}-filled`] = filled;
    light[`--mantine-color-${hue}-filled-hover`] = hover;
  }
  for (const [hue, text] of Object.entries(LIGHT_TEXT_AA)) {
    light[`--mantine-color-${hue}-light-color`] = text;
  }
  for (const [hue, text] of Object.entries(TEXT_AA)) {
    light[`--mantine-color-${hue}-text`] = text;
  }
  return { variables: {}, light, dark: {} };
};




