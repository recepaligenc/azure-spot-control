/**
 * The month-to-date window a COST export must ask for, computed the way the server checks it.
 *
 * WHY THE CLIENT HAS TO KNOW THIS. The server refuses a cost export whose range is not the current MTD window,
 * and it refuses for a good reason: the cost reader only ever returns month-to-date figures, so honouring an
 * arbitrary range would mean labelling this month's numbers with somebody else's dates. A silent cost lie is
 * exactly what DOMAIN §3 forbids. The refusal is therefore correct and permanent, and the UI's job is to ask
 * for the window that exists rather than offer a date picker that mostly produces errors.
 *
 * The rule, from `isCurrentMtdRange` in observability.service.ts: `from` must be EXACTLY the first instant of
 * the current month in UTC, and `to` must reach at least the start of today and stay strictly inside the month.
 * Both halves are UTC — the server compares against UTC month boundaries, so a local-midnight range would be
 * refused for everyone east or west of UTC, which is the kind of bug that only shows up in another timezone.
 */
export interface MtdRange {
  from: string;
  to: string;
}

export function currentMtdRange(now: Date = new Date()): MtdRange {
  const from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0, 0));
  // `to` is NOW, which always satisfies "at least the start of today" and is always strictly inside the month.
  // Deliberately not end-of-today: a `to` in the future would claim a window that has not happened yet.
  return { from: from.toISOString(), to: new Date(now.getTime()).toISOString() };
}

/** How the window reads to a person, e.g. "1–19 September (UTC)". */
export function describeMtdRange(now: Date = new Date()): string {
  const month = new Intl.DateTimeFormat('en', { month: 'long', timeZone: 'UTC' }).format(now);
  return `1–${now.getUTCDate()} ${month} (UTC)`;
}
