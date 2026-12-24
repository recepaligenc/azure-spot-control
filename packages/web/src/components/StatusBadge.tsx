import { Badge, type BadgeProps } from '@mantine/core';
import type { AriaRole, ReactNode } from 'react';

/**
 * A status badge that is GUARANTEED to meet WCAG 2 AA contrast (§4.5) while
 * preserving the brand HUE — the single source of truth for status-badge colour.
 *
 * Why this exists: Mantine's `variant="light"` renders small (~11px uppercase)
 * text on a 10%-opacity tint of the same hue. The theme's `-light-color` override
 * (see theme.contrast.ts) darkens that text to an AA-passing shade for hues that
 * CAN reach 4.5:1 on the pale tint (blue/indigo/grape/red/violet/gray/teal/cyan).
 *
 * But three Mantine hues — green, orange, yellow — are intrinsically too light to
 * reach 4.5:1 as small text on their tint (or even on white) at ANY in-scale
 * shade, and darkening them far enough shifts the perceived hue toward brown/olive.
 * For those three we keep the hue TRUE by switching to `variant="filled"` at shade
 * 6, where `autoContrast` (luminanceThreshold 0.3) picks BLACK text:
 *   green.6  → black 8.90:1   orange.6 → black 8.17:1   yellow.6 → black 11.28:1
 * (orange.7/unshaded would pick WHITE → 3.04:1 and fail — shade 6 is required.)
 *
 * A variant swap is NOT a hue change — the green/orange/yellow stay the same hue
 * family, they just render as a solid chip instead of a tint. This keeps the
 * colour-contrast gate fully green with zero brand redesign.
 */

/** Hues that cannot reach AA as small light-variant text without a hue shift. */
const FILLED_AA_HUES = new Set(['green', 'orange', 'yellow', 'lime']);

export interface StatusBadgeProps extends Omit<BadgeProps, 'variant' | 'color'> {
  /** Mantine colour name (e.g. 'green', 'blue', 'red'). May be undefined → primary. */
  color?: string;
  children: ReactNode;
  /** Pass-through ARIA/role for live status badges (e.g. role="status"). */
  role?: AriaRole;
  'aria-live'?: 'off' | 'polite' | 'assertive';
}

/**
 * Resolve the AA-safe `{ variant, color }` for a status hue. Exported for tests.
 * - light-reachable hue → light variant (the theme darkens its text token), hue kept.
 * - green/orange/yellow  → filled at shade 6 (autoContrast → black text), hue kept.
 */
export function statusBadgeColor(color?: string): {
  variant: 'light' | 'filled';
  color?: string;
} {
  // A shade was pinned explicitly (e.g. "orange.6") → respect the caller.
  const base = color?.split('.')[0];
  if (base && FILLED_AA_HUES.has(base)) {
    return { variant: 'filled', color: `${base}.6` };
  }
  return { variant: 'light', color };
}

export function StatusBadge({ color, children, ...rest }: StatusBadgeProps): JSX.Element {
  const resolved = statusBadgeColor(color);
  return (
    <Badge variant={resolved.variant} color={resolved.color} {...rest}>
      {children}
    </Badge>
  );
}
