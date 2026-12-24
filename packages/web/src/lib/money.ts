/** Format a money amount, or "—" when unavailable. */
export function formatMoney(n: number | null | undefined, currency = 'USD'): string {
  if (n == null || Number.isNaN(n)) return '—';
  if (currency === 'USD') return `$${n.toFixed(2)}`;
  return `${n.toFixed(2)} ${currency}`;
}
