// Global §4.8 (format-known inputs assist the user) for 24h wall-clock fields. Times are NOT a
// grouped mask (a [2,2] mask would turn the natural "9:30" into "93:0" — typed separators carry
// meaning here): assist = filter impossible characters while typing + canonicalize on blur.

/** onChange filter for a time field: digits + the separators normalizeTimeInput understands.
 *  Deliberately NO length cap (codex R2-2): truncating '12:345' to '12:34' would silently turn an
 *  invalid paste into a valid time — over-long input stays visible and submit NAMES it instead. */
export function timeKeep(raw: string): string {
  return raw.replace(/[^0-9:.,;]/g, '');
}

/** Canonicalize a typed 24h time into HH:MM — accepts 9 · 9:5 · 09:30 · 930 · 0930 · 9.30 (and
 *  ,/; separators). Returns null when the digits cannot form a valid time (submit-side validation
 *  then names the problem — normalization never invents a value). */
export function normalizeTimeInput(raw: string): string | null {
  const s = raw.trim();
  let h: number, m: number;
  const sep = /^(\d{1,2})[:.,;](\d{1,2})$/.exec(s);
  if (sep) {
    h = Number(sep[1]);
    m = Number(sep[2]);
  } else if (/^\d{1,2}$/.test(s)) {
    h = Number(s);
    m = 0;
  } else if (/^\d{3}$/.test(s)) {
    h = Number(s.slice(0, 1));
    m = Number(s.slice(1));
  } else if (/^\d{4}$/.test(s)) {
    h = Number(s.slice(0, 2));
    m = Number(s.slice(2));
  } else {
    return null;
  }
  if (h > 23 || m > 59) return null;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}
