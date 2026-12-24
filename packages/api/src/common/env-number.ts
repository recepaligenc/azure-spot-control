import { Logger } from '@nestjs/common';

/**
 * ONE rule for a numeric setting read from the environment (2026-09-22).
 *
 * WHY IT EXISTS. Twenty-five settings were read three different ways: `Number(x ?? d)`, `Number(x ?? d) || d`, and
 * a finite-and-floor check. The first turns an empty value into 0 and a typo into NaN; the second catches those but
 * accepts a negative. The consequences were not cosmetic: an interval of 0 or NaN makes `setInterval` fire in a tight
 * loop against Azure, a NaN "check every" makes `now - at >= NaN` false forever — the worker runs and silently checks
 * nothing — and a TTL of 0 days deletes the delivery log on sight. A type check (`typeof === 'number'`) admits every
 * one of those values, which is why the rule is VALIDITY, not type (global §1.6, author rule 3).
 *
 * THE RULE. The first of `names` that is set and non-blank is read. Absent or blank → `fallback`, quietly (that is the
 * normal case). Present but not a finite number, not an integer where one is required, or below `min` → `fallback`,
 * and a warning names the setting and the rejected value once, so a misconfiguration is visible instead of silently
 * becoming a different behaviour.
 */
export interface EnvNumberOptions {
  /** Smallest accepted value, inclusive. Default 1 — every current setting is a positive count, size or duration. */
  min?: number;
  /** Require a whole number (counts, ports, days). Default false. */
  integer?: boolean;
  /**
   * Largest accepted value, inclusive. Default 2_147_483_647 — the largest delay a Node timer accepts. Above it Node
   * does not wait longer, it clamps to 1ms: a "very long" interval becomes the tight loop this helper exists to prevent
   * (same-model falsification S5, measured 157 firings in 200ms at 3e9). Sites with a tighter physical limit pass it.
   */
  max?: number;
}

/** The largest delay Node's timers accept; anything above fires after 1ms. */
export const MAX_TIMER_DELAY_MS = 2_147_483_647;

const warned = new Set<string>();

export function envNumber(names: string | readonly string[], fallback: number, opts: EnvNumberOptions = {}): number {
  const min = opts.min ?? 1;
  const max = opts.max ?? MAX_TIMER_DELAY_MS;
  const list = typeof names === 'string' ? [names] : names;
  const name = list.find((n) => (process.env[n] ?? '').trim() !== '');
  if (name === undefined) return fallback;
  const raw = (process.env[name] as string).trim();
  const value = Number(raw);
  const valid = Number.isFinite(value) && value >= min && value <= max && (!opts.integer || Number.isInteger(value));
  if (valid) return value;
  const key = `${name}=${raw}`;
  if (!warned.has(key)) {
    warned.add(key);
    new Logger('EnvNumber').warn(
      `${name}=${JSON.stringify(raw)} is not a usable value (${opts.integer ? 'a whole number' : 'a number'} from ${min} to ${max}) — using ${fallback}`,
    );
  }
  return fallback;
}
