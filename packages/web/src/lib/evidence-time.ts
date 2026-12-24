/**
 * Day-honest evidence timestamps for verification marks (owner bucket-C, 2026-07-04).
 * A probe mark from a PREVIOUS day must never read as today's: HH:MM alone hides the day,
 * so "ok · 16:18" from yesterday looks fresh. Same-day evidence keeps the compact HH:MM;
 * anything older carries its calendar day. Pure function (now injectable — §4.6: never
 * globally mock Date in tests).
 */
export function evidenceTime(iso: string, now: Date = new Date()): string {
  const t = new Date(iso);
  if (Number.isNaN(t.getTime())) return '—';
  const sameDay = t.getFullYear() === now.getFullYear() && t.getMonth() === now.getMonth() && t.getDate() === now.getDate();
  const hhmm = t.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  if (sameDay) return hhmm;
  const sameYear = t.getFullYear() === now.getFullYear();
  const day = t.toLocaleDateString([], sameYear ? { month: 'short', day: 'numeric' } : { year: 'numeric', month: 'short', day: 'numeric' });
  return `${day}, ${hhmm}`;
}
