import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import { StatusBadge, statusBadgeColor } from './StatusBadge';
import { theme } from '../theme';
import {
  contrastRatio,
  AA_NORMAL,
  BLACK,
  WHITE,
  LIGHT_FILLED_BUTTON_HUES,
  FILLED_BUTTON_SHADE,
} from '../theme.contrast';

// statusBadgeColor is the AA-safety decision for status badges (§4.5). The three
// light-impossible hues must render FILLED at shade 6 (autoContrast → black text,
// AA); every other hue stays the light variant (its text token is AA-darkened by
// the theme). Proven by the WCAG math, not "looks fine".

describe('statusBadgeColor — AA-safe variant/shade per hue', () => {
  // The hue list AND the shade come from the shared theme.contrast constants — the
  // single source of truth, so the AA-safety decision and its enforcement can't drift.
  it.each(LIGHT_FILLED_BUTTON_HUES)(
    `%s → filled at shade ${FILLED_BUTTON_SHADE} (the only hue-true AA path for these light hues)`,
    (hue) => {
      expect(statusBadgeColor(hue)).toEqual({
        variant: 'filled',
        color: `${hue}.${FILLED_BUTTON_SHADE}`,
      });
    },
  );

  it.each(['blue', 'indigo', 'grape', 'red', 'violet', 'gray', 'teal', 'cyan'])(
    '%s → light variant (its text token is AA-darkened by the theme)',
    (hue) => {
      expect(statusBadgeColor(hue)).toEqual({ variant: 'light', color: hue });
    },
  );

  it('undefined colour → light variant, primary hue', () => {
    expect(statusBadgeColor(undefined)).toEqual({ variant: 'light', color: undefined });
  });

  it('an explicitly-shaded light-impossible hue is still normalised to its filled .6', () => {
    expect(statusBadgeColor('orange.9')).toEqual({ variant: 'filled', color: 'orange.6' });
  });
});

describe('the filled status hues clear AA with the autoContrast text colour', () => {
  // luminanceThreshold 0.3 (theme.ts) → these shade-6 fills are light → BLACK text.
  it.each([
    ['green.6', '#40c057'],
    ['orange.6', '#fd7e14'],
    ['yellow.6', '#fab005'],
  ])('%s on black text ≥ 4.5:1', (_token, hex) => {
    // all three are light enough that autoContrast picks black
    expect(contrastRatio(BLACK, hex)).toBeGreaterThanOrEqual(AA_NORMAL);
    // and white would have FAILED — proving black is the required pick
    expect(contrastRatio(WHITE, hex)).toBeLessThan(AA_NORMAL);
  });
});

describe('no unshaded light-hue FILLED button regresses AA (enforcement)', () => {
  // A filled `color="orange"` button picks WHITE text at primaryShade 7 (orange.7
  // luminance < threshold) → 3.04:1 FAIL. Light filled buttons MUST pin the shade
  // (e.g. color="orange.6") so autoContrast picks black. Grep the source to fail
  // loudly if a new one is introduced unshaded.
  it('every filled Button/ThemeIcon/ActionIcon in a LITERAL light hue pins its shade', async () => {
    const { readFileSync, readdirSync } = await import('node:fs');
    const { join } = await import('node:path');
    const roots = [join(__dirname), join(__dirname, '..', 'pages')];
    const offenders: string[] = [];
    // Filled is the DEFAULT variant for Button/ThemeIcon/ActionIcon; an unshaded
    // light-hue literal computes WHITE text (orange.7 @ primaryShade 7 → 3.04 FAIL).
    // (color={expr} is dynamic — those go through statusBadgeColor, e.g. the sidebar
    // ThemeIcon — so we only gate the literal-string regression here.)
    // The hue list is the SHARED LIGHT_FILLED_BUTTON_HUES constant (single source of
    // truth in theme.contrast.ts), not a re-declared literal — so the invariant and
    // the override table can never drift apart.
    const re = new RegExp(
      `<(Button|ThemeIcon|ActionIcon)[^>]*\\bcolor="(${LIGHT_FILLED_BUTTON_HUES.join('|')})"(?![.\\d])[^>]*>`,
      'g',
    );
    for (const dir of roots) {
      for (const f of readdirSync(dir)) {
        if (!f.endsWith('.tsx') || f.endsWith('.test.tsx')) continue;
        const src = readFileSync(join(dir, f), 'utf8');
        let m: RegExpExecArray | null;
        while ((m = re.exec(src))) {
          // a light/subtle/outline/default variant is exempt (no white-on-fill)
          if (!/variant="(light|subtle|outline|transparent|default)"/.test(m[0])) {
            offenders.push(`${f}: ${m[0].slice(0, 70)}`);
          }
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});

describe('StatusBadge renders accessibly', () => {
  const wrap = (ui: React.ReactNode) =>
    render(<MantineProvider theme={theme}>{ui}</MantineProvider>);

  it('renders its label text', () => {
    wrap(<StatusBadge color="green">verified</StatusBadge>);
    expect(screen.getByText('verified')).toBeInTheDocument();
  });

  it('forwards role/aria-live for live status badges', () => {
    wrap(
      <StatusBadge color="red" role="status" aria-live="polite">
        offline
      </StatusBadge>,
    );
    const el = screen.getByRole('status');
    expect(el).toHaveTextContent('offline');
    expect(el).toHaveAttribute('aria-live', 'polite');
  });
});
