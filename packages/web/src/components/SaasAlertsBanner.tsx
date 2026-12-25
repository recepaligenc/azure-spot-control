import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Alert as MAlert, Stack, Group, Text, ActionIcon } from '@mantine/core';
import {
  IconAlertOctagon,
  IconAlertTriangle,
  IconInfoCircle,
  IconCurrencyDollar,
  IconBolt,
  IconServer2,
  IconCpu,
  IconActivity,
  IconX,
} from '../icons';
import { api } from '../api';
import type { Alert, AlertSeverity, AlertCategory } from '@idlezero/contracts';

/**
 * The multi-tenant SaaS-shell proactive alerts banner. Rendered CROSS-PAGE at the top of the shell (above the
 * view switch), it consumes GET /mt/alerts (`api.mt.alerts()`), DERIVED live by the backend from current org
 * ground state, and polled every 30s (like the single-tenant AlertsBanner). Alerts are ranked critical → warning
 * → info; each carries a per-CATEGORY icon and an AA-safe per-SEVERITY colour, and is dismissable for the session
 * (a UI ack — the alert STAYS dismissed while its id persists across polls; a genuinely new alert id surfaces, and
 * dismissed ids are pruned once the alert clears). Renders NOTHING when the fleet is quiet (empty alerts) so a
 * healthy org sees no banner.
 *
 * RBAC: this shows the org's OWN operational alerts — any member may see them (no role gate); the sensitive
 * cross-tenant/oversight surfaces are gated elsewhere (§5.2). Server-side authz still scopes /mt/alerts to the org.
 *
 * A11Y + CONTRAST (§4.5): severity is conveyed by ICON + WORD, never colour alone (WCAG 1.4.1). Colours follow the
 * StatusBadge / theme.contrast pattern so text clears WCAG 2 AA (4.5:1): red/blue use the light variant (their
 * `-light-color` text token is AA-darkened by the theme); orange (warning) has no AA-safe light-text token, so it
 * renders FILLED at shade 6 where autoContrast picks BLACK (8.17:1) — the only hue-true AA path (see StatusBadge).
 */

// Per-severity AA-safe {variant,color} for the Mantine Alert. light-reachable hues (red/blue) → light variant;
// orange (warning) cannot reach AA as small light-variant text, so it goes FILLED at shade 6 (autoContrast → black).
const SEVERITY_ALERT: Record<AlertSeverity, { variant: 'light' | 'filled'; color: string }> = {
  critical: { variant: 'light', color: 'red' }, // red-light-color is AA-darkened by the theme
  warning: { variant: 'filled', color: 'orange.6' }, // filled → black autoContrast (hue-true AA)
  info: { variant: 'light', color: 'blue' }, // blue-light-color is AA-darkened by the theme
};

// Severity icon (the non-colour signal for the severity, WCAG 1.4.1).
const SEVERITY_ICON: Record<AlertSeverity, typeof IconAlertTriangle> = {
  critical: IconAlertOctagon,
  warning: IconAlertTriangle,
  info: IconInfoCircle,
};

// Per-CATEGORY icon so each distinct spot/finance/health concern is visually recognizable at a glance (DOMAIN §4 —
// eviction ≠ capacity ≠ quota ≠ budget ≠ worker-stalled). Falls back to the severity icon for an unknown category.
const CATEGORY_ICON: Record<AlertCategory, typeof IconAlertTriangle> = {
  budget: IconCurrencyDollar,
  eviction: IconBolt,
  capacity: IconServer2,
  quota: IconCpu,
  'worker-stalled': IconActivity,
  'cost-access': IconCurrencyDollar, // untracked spend (PERMISSIONS-AT-CONNECT D4) — a money concern, same glyph family as budget
};

function sevRank(s: AlertSeverity): number {
  return s === 'critical' ? 3 : s === 'warning' ? 2 : 1;
}

export function SaasAlertsBanner() {
  const [dismissed, setDismissed] = useState<Set<string>>(new Set());
  const q = useQuery({ queryKey: ['mt-alerts'], queryFn: () => api.mt.alerts(), refetchInterval: 30_000 });

  // Prune dismissed ids no longer present so the Set can't grow unbounded over a long session (vm-scoped ids
  // churn as boxes come and go) — the same guard as the single-tenant banner.
  const present = q.data?.alerts;
  useEffect(() => {
    if (!present) return;
    const live = new Set(present.map((a) => a.id));
    setDismissed((d) => {
      const next = new Set([...d].filter((id) => live.has(id)));
      return next.size === d.size ? d : next;
    });
  }, [present]);

  const alerts = (q.data?.alerts ?? [])
    .filter((a) => !dismissed.has(a.id))
    .sort((a, b) => sevRank(b.severity) - sevRank(a.severity)); // critical → warning → info
  if (alerts.length === 0) return null; // quiet when the org is healthy — no banner at all

  return (
    // aria-live so assistive tech ANNOUNCES newly-polled alerts (they arrive async).
    <Stack gap="xs" mb="md" role="region" aria-label="Active alerts" aria-live="polite">
      {alerts.map((a: Alert) => {
        const CatIcon = CATEGORY_ICON[a.category] ?? SEVERITY_ICON[a.severity];
        const sevStyle = SEVERITY_ALERT[a.severity];
        return (
          <MAlert
            key={a.id}
            variant={sevStyle.variant}
            color={sevStyle.color}
            icon={<CatIcon size={18} />}
            title={
              <Group gap="xs" wrap="wrap" style={{ minWidth: 0 }}>
                {/* Category + severity as plain uppercase labels that INHERIT the alert's own AA-safe foreground
                    (autoContrast black on the filled warning; the AA-darkened -light-color on the red/blue light
                    alerts). A coloured StatusBadge here failed axe: its light-variant tint (AA-tuned for a WHITE bg)
                    blends into the light alert background and drops below 4.5:1 — a chip on a coloured surface can't
                    carry the badge's white-bg AA guarantee, so the category rides the alert foreground instead. */}
                <Text span fw={700} size="xs" tt="uppercase" style={{ letterSpacing: '0.04em' }}>
                  {a.category}
                </Text>
                <Text span fw={600} size="xs" tt="uppercase">
                  {a.severity}
                </Text>
                <Text fw={600} size="sm" style={{ wordBreak: 'break-word' }}>
                  {a.title}
                </Text>
              </Group>
            }
            withCloseButton={false}
          >
            <Group justify="space-between" align="flex-start" wrap="nowrap">
              <Text size="sm" style={{ minWidth: 0, wordBreak: 'break-word' }}>
                {a.detail}
              </Text>
              <ActionIcon
                variant="subtle"
                // On a FILLED alert (warning → orange.6 with black autoContrast text) a gray icon is low-contrast;
                // use a dark icon so the close control matches the alert's black foreground (§4.5). Light variants
                // (critical/info) sit on a pale bg where gray is fine.
                color={sevStyle.variant === 'filled' ? 'dark' : 'gray'}
                aria-label={`Dismiss ${a.title}`}
                onClick={() => setDismissed((d) => new Set(d).add(a.id))}
              >
                <IconX size={16} />
              </ActionIcon>
            </Group>
          </MAlert>
        );
      })}
    </Stack>
  );
}
