// WCAG 2.x contrast utilities + the AA-compliant colour overrides for the theme.
//
// Why this file exists (CLAUDE.md §4.5): Mantine's default light-scheme palette
// fails the WCAG 2 AA 4.5:1 floor for several "text-on-fill" and "dimmed text"
// pairs (axe color-contrast finding `a11y-color-contrast`). We fix CONTRAST only,
// never the HUE — the indigo brand identity is preserved; we merely darken the
// LIGHTNESS of the failing fills and the dimmed-text token so each pair clears AA.
//
// Everything here is a PURE function so the fix is provable by computation (a unit
// test asserts each pair's exact ratio ≥ the AA floor), not by "looks fine".

/** Parse a `#rrggbb` (or `#rgb`) hex string into 0–255 channels. */
export function hexToRgb(hex: string): { r: number; g: number; b: number } {
  let h = hex.trim().replace(/^#/, '');
  if (h.length === 3) {
    h = h
      .split('')
      .map((c) => c + c)
      .join('');
  }
  if (!/^[0-9a-fA-F]{6}$/.test(h)) {
    throw new Error(`invalid hex colour: ${hex}`);
  }
  return {
    r: parseInt(h.slice(0, 2), 16),
    g: parseInt(h.slice(2, 4), 16),
    b: parseInt(h.slice(4, 6), 16),
  };
}

/** sRGB → linear, per WCAG 2.x. */
function gammaExpand(channel8: number): number {
  const c = channel8 / 255;
  return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

/**
 * Relative luminance of a colour, per the WCAG 2.x definition.
 * Matches what axe-core and Mantine's own `luminance()` compute.
 */
export function relativeLuminance(hex: string): number {
  const { r, g, b } = hexToRgb(hex);
  return 0.2126 * gammaExpand(r) + 0.7152 * gammaExpand(g) + 0.0722 * gammaExpand(b);
}

/**
 * WCAG 2.x contrast ratio between two colours (1..21).
 * (L_lighter + 0.05) / (L_darker + 0.05).
 */
export function contrastRatio(a: string, b: string): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  const hi = Math.max(la, lb);
  const lo = Math.min(la, lb);
  return (hi + 0.05) / (lo + 0.05);
}

/** AA floors (§4.5): 4.5:1 normal text, 3:1 large text / UI components. */
export const AA_NORMAL = 4.5;
export const AA_LARGE = 3.0;

export const WHITE = '#ffffff';
export const BLACK = '#000000';

// ---------------------------------------------------------------------------
// The AA overrides.
//
// Light scheme only (the app is `defaultColorScheme="light"`). Each value below
// keeps the Mantine hue family and only moves to a darker SHADE of the SAME hue
// so that white-on-fill clears 4.5:1. The luminance numbers are asserted in
// theme.contrast.test.ts so a future palette edit that regresses contrast fails
// the unit suite — not just the visual harness.
// ---------------------------------------------------------------------------

/**
 * Filled-variant background overrides for the LIGHT scheme.
 *
 * Mantine light-scheme default `--mantine-color-<c>-filled` = shade 6, which fails
 * AA with white text for these saturated brand hues (indigo6 4.32, blue6 3.56,
 * grape6 4.02, red6 3.28). We point the filled var (and its hover) at the first
 * darker shade of the SAME hue whose white-on-fill ratio ≥ 4.5:1.
 *
 *   indigo → shade 7 (#4263eb, 4.98:1)   blue  → shade 8 (#1971c2, 5.02:1)
 *   grape  → shade 7 (#ae3ec9, 4.85:1)   red   → shade 8 (#e03131, 4.51:1)
 *
 * Light fills (green/orange/yellow/teal/cyan) are NOT bumped — `autoContrast`
 * auto-selects BLACK text on them, which already clears AA by a wide margin.
 */
export const FILLED_AA: Record<string, { filled: string; hover: string }> = {
  // hue : { filled = AA-passing shade, hover = one step darker }
  indigo: { filled: '#4263eb', hover: '#3b5bdb' }, // 7 / 8
  blue: { filled: '#1971c2', hover: '#1864ab' }, // 8 / 9
  grape: { filled: '#ae3ec9', hover: '#9c36b5' }, // 7 / 8
  red: { filled: '#e03131', hover: '#c92a2a' }, // 8 / 9
  // brand primary (UI redesign 2026-12): pinned to shade 6 (#3d5bd6, white 5.73:1) — the approved button/active blue.
  // Without the pin Mantine would resolve `-filled` at primaryShade 7 (darker than the design); the pin keeps the
  // designed blue AND states its AA proof here, where the other hues' proofs live. Hover = shade 7 (#3049b8, 7.58:1).
  brand: { filled: '#3d5bd6', hover: '#3049b8' }, // 6 / 7
};

/**
 * Filled buttons in the LIGHT hues must pin their SHADE explicitly (`color="orange.6"`).
 *
 * Why a component-level rule and not a CSS var: for `variant="filled"` Mantine
 * computes the TEXT colour from `parseThemeColor({color})`, which for an UNSHADED
 * `color="orange"` resolves at `primaryShade.light = 7` → orange.7 (luminance
 * ~0.295, just under `luminanceThreshold` 0.3) → autoContrast picks WHITE →
 * 3.04:1 FAIL (the "Retry" button). Overriding the `-filled` CSS var changes only
 * the BACKGROUND, not this computed text colour. Pinning the shade to 6 (luminance
 * 0.359 > 0.3) makes parseThemeColor report `isLight` → autoContrast picks BLACK →
 * orange.6 black = 8.17:1 AA, hue preserved. Exposed for an enforcement test that
 * greps for unshaded light-hue filled buttons.
 */
export const FILLED_BUTTON_SHADE = 6;
export const LIGHT_FILLED_BUTTON_HUES = ['orange', 'green', 'yellow', 'lime'] as const;

/**
 * `variant="light"` TEXT-colour overrides for the LIGHT scheme.
 *
 * The light variant renders shade-6 text on a 10%-opacity tint of the SAME hue.
 * shade-6 on that pale tint fails AA (e.g. the ACTIVE sidebar NavLink label —
 * indigo-6 on the indigo tint = 3.83:1, the dominant real defect found by the
 * visual harness). Mantine drives this via `--mantine-color-<c>-light-color`
 * (NOT `-filled`), so it needs its own override. We darken the text to a shade
 * of the SAME hue that clears 4.5:1 BOTH on the tint AND on plain white (so the
 * same token used as `c="<hue>"` text on white also passes):
 *
 *   indigo → 8 (#3b5bdb, tint 5.02 / white 5.67)  blue  → 9 (#1864ab, 5.42 / 6.09)
 *   grape  → 8 (#9c36b5, tint 5.14 / white 5.82)  red   → 9 (#c92a2a, 4.86 / 5.46)
 *
 * ORANGE / GREEN / YELLOW ARE IN THE TABLE SINCE 2026-09-24 (independent pass T-F1). They were left out with the note
 * that "the visual harness currently finds NO such failing pair" — and the harness could not have found one: it rendered
 * only the `healthy` scenario, while those hues carry the capacity-blocked, over-budget and unhealthy-source ALERTS,
 * whose TITLE renders in `--mantine-color-<c>-light-color` (Alert.css) as normal text. Measured at Mantine's shade 7,
 * the light-color default: yellow 1.85 on its own tint over the canvas, green 2.35, orange 2.56 — against 4.5. Each is
 * now a hue-true darker value that clears AA on the tint over white, on the tint over the canvas, and on plain white;
 * the harness renders those three scenarios too, so the claim is measured rather than assumed. Lime is not in the table
 * because nothing uses it — one `color="lime"` and this note is wrong again.
 */
export const LIGHT_TEXT_AA: Record<string, string> = {
  indigo: '#3b5bdb', // 8 (tint 5.02 / white 5.67)
  blue: '#1864ab', // 9 (tint 5.42 / white 6.09)
  grape: '#9c36b5', // 8 (tint 5.14 / white 5.82)
  // red and teal are one step darker than Mantine's darkest shade (2026-09-22). The table was proven against a tint of
  // shade 6 over WHITE; the light variant actually tints the theme's primaryShade (7), and light alerts sit on the page
  // CANVAS. Measured on the real render, red read 4.48:1 (a platform error alert, axe) and teal 4.22:1. Still hue-true.
  red: '#b92525', // tint-7 over white 5.49 / over canvas 5.14 / white 6.26 — Mantine red.9 #c92a2a was 4.48 on canvas
  violet: '#5f3dc4', // 9 (tint 6.25 / white 7.12)
  teal: '#077654', // tint-7 over white 5.06 / over canvas 4.75 / white 5.63 — Mantine teal.9 #087f5b was 4.49 on its own tint
  cyan: '#0b7285', // 9 (tint 5.08 / white 5.59) — default light-color (shade7) was 3.12
  brand: '#3049b8', // 7 (tint-7 over white 6.48 / over canvas 6.08 / white 7.58) — the active nav/tab text colour
  // 2026-09-24 (T-F1): hue-true darker values for the three alert hues, searched from Mantine's shade 9 by lowering
  // lightness until all three surfaces clear AA. Yellow reads as a dark amber — that is what AA costs for yellow text.
  orange: '#b53c0d', // tint-over-white 5.02 / over canvas 4.68 / white 5.81 — Mantine orange.7 (the default) was 2.56 on canvas
  green: '#247534', // 4.97 / 4.67 / 5.72 — green.7 was 2.35 on canvas
  yellow: '#9f5200', // 4.96 / 4.65 / 5.70 — yellow.7 was 1.85 on canvas
};

/**
 * Dimmed / secondary text token override (light scheme).
 *
 * Mantine default `--mantine-color-dimmed` (light) = gray.6 `#868e96` = 3.32:1 on
 * white → fails AA for normal text. `#5c636a` keeps the "muted gray" feel but
 * reads 6.09:1 on white / 5.78:1 on gray.0 cards — comfortably AA.
 */
export const DIMMED_AA = '#5c636a';

/**
 * The soft cool-grey PAGE CANVAS. Applied ONLY to
 * `AppShell.Main` (not to `--mantine-color-body`) so white Paper/Card surfaces keep
 * their default white and visibly float over it. Text sits on this canvas (captions,
 * table zebra), so the AA invariant `DIMMED_AA on PAGE_CANVAS_AA ≥ 4.5:1` is asserted
 * in theme.contrast.test.ts (5.69:1) — the same rigor as the on-white/on-card checks.
 */
export const PAGE_CANVAS_AA = '#f6f7fb';

/**
 * `c="<hue>"` coloured-TEXT overrides for the LIGHT scheme.
 *
 * Plain `c="green"` text resolves to `--mantine-color-<c>-text`, which in light
 * mode points at the (now-bumped) `-filled` shade. For LARGE coloured numbers
 * (e.g. the Cost cards' `fz="xl"` figures) that still under-shoots, so we darken
 * the text token to shade 9 — the darkest hue-true shade. This clears the 3:1
 * LARGE-text floor for green/orange (4.37 / 4.30 on white) and the 4.5:1 floor for
 * the darker hues. SMALL coloured body text in green/orange/yellow cannot reach
 * 4.5:1 hue-true (the hue would shift to brown/olive); those few spots use the AA
 * dimmed/neutral token instead — the WORDS carry the meaning (WCAG 1.4.1), so the
 * colour is not the sole signal. (Owner-refinable if a true accessible warm accent
 * is wanted — that is a brand-palette decision, deliberately not invented here.)
 */
export const TEXT_AA: Record<string, string> = {
  // 2026-09-24 (D18): `c="red"` had no entry, so plain red TEXT fell back to Mantine's default and the visual
  // harness failed a destructive-confirmation line on contrast. The value is the one already measured for the
  // light-alert table below — 6.26:1 on white as normal text — so this wires the existing measurement to the
  // token `<Text c="red">` actually reads. An explicit SHADE (`c="red.8"`) bypasses this and is the defect shape.
  red: '#b92525',
  // 2026-09-25: `c="orange"` resolved to shade 9 (#d9480f, 4.30) — LARGE-text AA only, so a 14px warning line
  // failed the gate. This is the value already measured for the light-alert table below: 5.81 on white as
  // normal text, and hue-true. Same move as red above, same reason.
  orange: '#b53c0d',
  green: '#2b8a3e', // 9 — large-text AA (4.37 on white)
  yellow: '#e67700', // 9 — best hue-true (3.00; small yellow text is avoided)
  teal: '#087f5b', // 9 — 5.00, AA normal
  brand: '#3049b8', // 7 — 7.58 on white, AA normal (c="brand" brand-coloured text)
};

/** The pale 10%-opacity tint a `variant="light"` surface blends to over white. */
export function lightTintOverWhite(hex: string): string {
  return lightTintOver(hex, WHITE);
}

/**
 * The same tint over any surface — the page CANVAS included, where light alerts and badges actually sit. Proving the
 * table against white only is how a 4.48:1 red passed its own test.
 */
export function lightTintOver(hex: string, surface: string): string {
  const { r, g, b } = hexToRgb(hex);
  const under = hexToRgb(surface);
  const blend = (c: number, s: number): number => Math.round(c * 0.1 + s * 0.9);
  return (
    '#' +
    [blend(r, under.r), blend(g, under.g), blend(b, under.b)]
      .map((v) => v.toString(16).padStart(2, '0'))
      .join('')
  );
}
