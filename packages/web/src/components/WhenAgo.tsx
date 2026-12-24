import { ago } from '../lib/time';

/**
 * A past instant, shown relative ("4m ago") with the exact time on hover and in the markup.
 *
 * The feeds send ISO instants. Two screens printed them as they came, so a real server showed
 * "2026-09-19T08:12:03.123Z" while the mock — which sent "4m ago" — made the screens look finished (2026-09-19).
 * An unparseable value is shown as it came, with no tooltip claiming a time it does not have.
 */
export function WhenAgo({ iso }: { iso: string }) {
  const t = new Date(iso);
  if (Number.isNaN(t.getTime())) return <>{iso}</>;
  // Never split across lines: "4m / ago" in a narrow table column reads as two values.
  return <time dateTime={iso} title={t.toLocaleString()} style={{ whiteSpace: 'nowrap' }}>{ago(iso)}</time>;
}
