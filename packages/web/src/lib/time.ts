/**
 * Compact relative time, e.g. "18s ago", "4m ago", "2h ago", "3d ago".
 * An unparseable value is returned as it came rather than as "NaNd ago" — a wrong-looking time the reader can see is
 * better than a number that is not one.
 */
export function ago(iso: string | null | undefined): string {
  if (!iso) return 'never';
  const at = new Date(iso).getTime();
  if (Number.isNaN(at)) return iso;
  const secs = Math.max(0, Math.round((Date.now() - at) / 1000));
  if (secs < 60) return `${secs}s ago`;
  if (secs < 3600) return `${Math.round(secs / 60)}m ago`;
  if (secs < 86_400) return `${Math.round(secs / 3600)}h ago`;
  return `${Math.round(secs / 86_400)}d ago`;
}
