import { describe, expect, it } from 'vitest';
import {
  AA_LARGE,
  AA_NORMAL,
  BLACK,
  DIMMED_AA,
  FILLED_AA,
  LIGHT_TEXT_AA,
  PAGE_CANVAS_AA,
  TEXT_AA,
  WHITE,
  contrastRatio,
  hexToRgb,
  lightTintOverWhite,
  lightTintOver,
  relativeLuminance,
} from './theme.contrast';
import { DEFAULT_THEME } from '@mantine/core';
import { aaContrastResolver, theme } from './theme';

// Proves the colour-contrast fix by COMPUTATION (§4.5 / §1.3 — not "looks fine").
// Each fixed pair's WCAG ratio is asserted against the AA floor, and the formula
// itself is validated against reference values so the assertions are trustworthy.

describe('WCAG contrast helper (formula correctness)', () => {
  it('parses #rgb and #rrggbb hex', () => {
    expect(hexToRgb('#fff')).toEqual({ r: 255, g: 255, b: 255 });
    expect(hexToRgb('#000000')).toEqual({ r: 0, g: 0, b: 0 });
    expect(hexToRgb('#228be6')).toEqual({ r: 0x22, g: 0x8b, b: 0xe6 });
  });

  it('rejects malformed hex', () => {
    expect(() => hexToRgb('#12')).toThrow();
    expect(() => hexToRgb('nope')).toThrow();
  });

  it('relative luminance matches the WCAG reference endpoints', () => {
    expect(relativeLuminance(WHITE)).toBeCloseTo(1, 5);
    expect(relativeLuminance(BLACK)).toBeCloseTo(0, 5);
  });

  it('black-on-white is the maximal 21:1 ratio (reference)', () => {
    expect(contrastRatio(BLACK, WHITE)).toBeCloseTo(21, 1);
    // symmetric
    expect(contrastRatio(WHITE, BLACK)).toBeCloseTo(21, 1);
  });

  it('reproduces a known published ratio (#767676 on white ≈ 4.54:1, the AA boundary swatch)', () => {
    // #767676 is the canonical "smallest gray that passes AA on white" reference.
    expect(contrastRatio('#767676', WHITE)).toBeGreaterThanOrEqual(AA_NORMAL);
    expect(contrastRatio('#767676', WHITE)).toBeLessThan(4.6);
  });
});

describe('the DEFAULT Mantine light palette FAILS AA (the bug we fixed)', () => {
  // Documents WHY the fix is needed — these were the failing pairs in the finding.
  const failingDefaults: Array<[string, string]> = [
    ['indigo-6 #4c6ef5 + white', contrastRatioName('#4c6ef5')],
    ['blue-6 #228be6 + white', contrastRatioName('#228be6')],
    ['grape-6 #be4bdb + white', contrastRatioName('#be4bdb')],
    ['red-6 #fa5252 + white', contrastRatioName('#fa5252')],
    ['dimmed gray-6 #868e96 on white', contrastRatioName('#868e96')],
  ];
  function contrastRatioName(fill: string): string {
    return fill;
  }
  it.each(failingDefaults)('%s was below 4.5:1', (_label, fill) => {
    expect(contrastRatio(fill, WHITE)).toBeLessThan(AA_NORMAL);
  });
});

describe('fixed brand fills clear AA with white text', () => {
  it.each(Object.entries(FILLED_AA))(
    'white text on the AA-bumped %s fill is ≥ 4.5:1',
    (_hue, { filled, hover }) => {
      const r = contrastRatio(WHITE, filled);
      expect(r).toBeGreaterThanOrEqual(AA_NORMAL);
      // the hover shade is at least as dark → must also clear AA with white
      expect(contrastRatio(WHITE, hover)).toBeGreaterThanOrEqual(AA_NORMAL);
    },
  );

  it('the bumped fill is strictly higher-contrast than the failing default', () => {
    // The Mantine hues whose default filled shade FAILED with white. `brand` is not in this list: it is the
    // product's own ramp, designed to pass from the start, so it has no failing default to beat — its proof is the
    // AA loop above plus the two brand-specific checks below.
    const defaults: Record<string, string> = {
      indigo: '#4c6ef5',
      blue: '#228be6',
      grape: '#be4bdb',
      red: '#fa5252',
    };
    for (const [hue, failing] of Object.entries(defaults)) {
      expect(contrastRatio(WHITE, FILLED_AA[hue].filled)).toBeGreaterThan(contrastRatio(WHITE, failing));
    }
    // every FILLED_AA hue is either a bumped Mantine hue or the brand — nothing in the table goes unproven
    expect(Object.keys(FILLED_AA).sort()).toEqual([...Object.keys(defaults), 'brand'].sort());
  });

  it('the brand fill is the designed shade 6 and clears AA with white (5.73:1)', () => {
    const ramp = (theme.colors as Record<string, readonly string[]>).brand;
    expect(FILLED_AA.brand.filled).toBe(ramp[6]);
    expect(contrastRatio(WHITE, FILLED_AA.brand.filled)).toBeGreaterThanOrEqual(AA_NORMAL);
    expect(contrastRatio(WHITE, FILLED_AA.brand.hover)).toBeGreaterThanOrEqual(contrastRatio(WHITE, FILLED_AA.brand.filled));
  });

  it('the blue HEADER BAR (brand shade 5) carries white normal text at AA (4.94:1)', () => {
    const ramp = (theme.colors as Record<string, readonly string[]>).brand;
    expect(ramp[5]).toBe('#4666e1');
    expect(contrastRatio(WHITE, ramp[5])).toBeGreaterThanOrEqual(AA_NORMAL);
  });

  it('the primary colour is the brand ramp', () => {
    expect(theme.primaryColor).toBe('brand');
  });
});

describe('autoContrast picks a passing text colour on the light fills', () => {
  // luminanceThreshold = 0.3 (theme.ts). Mantine: isLight = wcagLuminance > thr;
  // isLight ? black-text : white-text. Verify the auto-picked colour clears AA.
  const THRESHOLD = 0.3;
  const lightFills: Array<[string, string]> = [
    ['green-6', '#40c057'],
    ['orange-6', '#fd7e14'],
    ['yellow-6', '#fab005'],
    ['teal-6', '#12b886'],
    ['cyan-6', '#15aabf'],
  ];
  it.each(lightFills)('%s gets BLACK auto-text and clears AA', (_n, fill) => {
    const isLight = relativeLuminance(fill) > THRESHOLD;
    const text = isLight ? BLACK : WHITE;
    expect(text).toBe(BLACK); // these fills are light → black text
    expect(contrastRatio(text, fill)).toBeGreaterThanOrEqual(AA_NORMAL);
  });

  it.each(Object.entries(FILLED_AA))(
    'the dark brand %s fill keeps WHITE auto-text (and that clears AA)',
    (_hue, { filled }) => {
      const isLight = relativeLuminance(filled) > THRESHOLD;
      const text = isLight ? BLACK : WHITE;
      expect(text).toBe(WHITE); // saturated brand fills are dark → white text retained
      expect(contrastRatio(text, filled)).toBeGreaterThanOrEqual(AA_NORMAL);
    },
  );
});

describe('variant="light" TEXT (and c="<hue>" text) clears AA after the override', () => {
  /**
   * The SUPERSEDED model used to live here: a hand-copied map of Mantine shade-6 values, tinted over white. It was
   * wrong twice over — the light variant tints the theme's primaryShade (7), and a light element sits on the page canvas
   * as often as on white (2026-09-22) — and its hand-copied map then reported a "missing tint base" when three hues were
   * added (2026-09-24). Removed: the test below derives the ramp per hue from the theme itself, so a hue cannot be added
   * without being measured. One assertion from it is kept, because it records what the override exists to fix.
   */
  it('the DEFAULT shade-6 light-color failed on its tint (the bug — active NavLink label)', () => {
    expect(contrastRatio('#4c6ef5', lightTintOverWhite('#4c6ef5'))).toBeLessThan(AA_NORMAL); // indigo-6 read 3.83:1
  });

  /**
   * THE MODEL THE TESTS ABOVE GOT WRONG (2026-09-22). They tint shade 6 over WHITE. The light variant actually tints
   * the theme's primaryShade — 7 in this theme — and a light alert or badge sits on the page CANVAS as often as on a
   * white card. On the real render axe measured a red alert title at 4.48:1 while the test above said 4.86. So this
   * one derives the tint from the theme itself, and checks both surfaces a light element really sits on.
   */
  it.each(Object.entries(LIGHT_TEXT_AA))(
    '%s light-variant text clears AA on the REAL tint (theme primaryShade) over white AND over the page canvas',
    (hue, text) => {
      const shade = (theme.primaryShade as { light: number }).light;
      const ramp = (theme.colors as Record<string, readonly string[]> | undefined)?.[hue] ?? (DEFAULT_THEME.colors as Record<string, readonly string[]>)[hue];
      const base = ramp[shade];
      expect(contrastRatio(text, lightTintOver(base, WHITE))).toBeGreaterThanOrEqual(AA_NORMAL);
      expect(contrastRatio(text, lightTintOver(base, PAGE_CANVAS_AA))).toBeGreaterThanOrEqual(AA_NORMAL);
    },
  );
});

describe('c="<hue>" coloured TEXT token (-text) clears the right AA floor', () => {
  // WHICH HUES REACH FULL AA AS NORMAL TEXT — kept as an explicit partition, so a hue cannot quietly
  // change class. `orange` moved into this group on 2026-09-25 (it was LARGE-only): a 14px warning line
  // failed the gate, and the token was set to the value already measured for the light-alert table.
  it.each(['teal', 'red', 'orange', 'brand'] as const)(
    '%s text clears the NORMAL floor (4.5:1)',
    (hue) => {
      expect(contrastRatio(TEXT_AA[hue], WHITE)).toBeGreaterThanOrEqual(AA_NORMAL);
    },
  );

  it('green text clears the LARGE floor (3:1) but NOT normal — used only for large numbers', () => {
    // Honest boundary: green clears LARGE (3:1, the Cost cards' fz="xl" figures) but NOT NORMAL (4.5)
    // on white — so SMALL green text is avoided in components (it uses the neutral AA token + bold
    // instead). Asserting the ceiling keeps that constraint visible: if green is ever darkened to full
    // AA this test fails and the "large only" rule above it must be retired in the same pass.
    expect(contrastRatio(TEXT_AA.green, WHITE)).toBeGreaterThanOrEqual(AA_LARGE);
    expect(contrastRatio(TEXT_AA.green, WHITE)).toBeLessThan(AA_NORMAL);
  });

  it('yellow text is darkened to its darkest hue-true shade (documented ceiling)', () => {
    // Yellow is the worst hue: even shade 9 is ~2.998:1 on white — below every floor.
    // No component renders c="yellow" TEXT (yellow appears only as filled status
    // badges, which pass via autoContrast→black). The token is set defensively to the
    // darkest hue-true value; a true accessible yellow-as-text accent is owner-refinable.
    expect(contrastRatio(TEXT_AA.yellow, WHITE)).toBeGreaterThan(2.9);
  });
});

describe('dimmed / secondary text token clears AA', () => {
  it('the AA dimmed token is ≥ 4.5:1 on white', () => {
    expect(contrastRatio(DIMMED_AA, WHITE)).toBeGreaterThanOrEqual(AA_NORMAL);
  });
  it('the AA dimmed token is ≥ 4.5:1 on the gray.0 card surface (#f8f9fa)', () => {
    expect(contrastRatio(DIMMED_AA, '#f8f9fa')).toBeGreaterThanOrEqual(AA_NORMAL);
  });
  it('the AA dimmed token is ≥ 4.5:1 on the PAGE CANVAS (#f6f7fb) — captions/table text sit on it', () => {
    // The gray AppShell.main canvas is a NEW text-background invariant (§1.3): secondary
    // text (cost captions, table meta) renders directly on it. 5.69:1 — comfortably AA.
    expect(contrastRatio(DIMMED_AA, PAGE_CANVAS_AA)).toBeGreaterThanOrEqual(AA_NORMAL);
  });
  it('stays visibly "dimmed" — not black (keeps the muted look while compliant)', () => {
    // ≥ AA but clearly lighter than full black text (so it still reads as secondary)
    expect(contrastRatio(DIMMED_AA, WHITE)).toBeLessThan(contrastRatio(BLACK, WHITE));
    // and at least clears the 3:1 large/UI floor with margin
    expect(contrastRatio(DIMMED_AA, WHITE)).toBeGreaterThanOrEqual(AA_LARGE);
  });
});

describe('aaContrastResolver emits the expected light-scheme CSS variables', () => {
  it('sets the dimmed token and every brand filled/-hover/-light-color var to the AA values', () => {
    const out = aaContrastResolver({} as never);
    expect(out.light['--mantine-color-dimmed']).toBe(DIMMED_AA);
    for (const [hue, { filled, hover }] of Object.entries(FILLED_AA)) {
      expect(out.light[`--mantine-color-${hue}-filled`]).toBe(filled);
      expect(out.light[`--mantine-color-${hue}-filled-hover`]).toBe(hover);
    }
    for (const [hue, text] of Object.entries(LIGHT_TEXT_AA)) {
      expect(out.light[`--mantine-color-${hue}-light-color`]).toBe(text);
    }
    for (const [hue, text] of Object.entries(TEXT_AA)) {
      expect(out.light[`--mantine-color-${hue}-text`]).toBe(text);
    }
    // does not touch the dark scheme or shared variables (light app only)
    expect(out.dark).toEqual({});
    expect(out.variables).toEqual({});
  });

  it('every filled var it emits clears AA with white text (resolver ↔ proof in sync)', () => {
    const out = aaContrastResolver({} as never);
    for (const hue of Object.keys(FILLED_AA)) {
      const fill = out.light[`--mantine-color-${hue}-filled`];
      expect(contrastRatio(WHITE, fill)).toBeGreaterThanOrEqual(AA_NORMAL);
    }
  });
});
