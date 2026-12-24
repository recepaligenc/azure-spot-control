/**
 * EXPERIMENTAL — fixture-only; not wired to live events (design/EVICTION-EVIDENCE-DESIGN.md §2, slice 1).
 *
 * Instants, JSON-domain checks and canonical serialization. Pure: no clock, no I/O.
 */
import { createHash } from 'node:crypto';

/** The supported instant range (§3.3 step 2): years 1970–9999, so every sum the core forms stays representable. */
export const MIN_INSTANT_MS = Date.UTC(1970, 0, 1, 0, 0, 0, 0);
export const MAX_INSTANT_MS = Date.UTC(9999, 11, 31, 23, 59, 59, 999);
export const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;
/**
 * The latest supported OCCURRENCE (code review C1-6): F = occurredAt + healthAfter + lateness, each at most 30 days,
 * so an occurrence later than this could put a timer past 9999-12-31 and outside the normalized output grammar.
 */
export const MAX_OCCURRED_MS = MAX_INSTANT_MS - 2 * THIRTY_DAYS_MS;

const INSTANT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|[+-]\d{2}:\d{2})$/;

export type ParsedInstant = { ok: true; ms: number } | { ok: false; reason: 'bad-instant' | 'instant-out-of-range' };

/**
 * An ISO-8601 instant WITH a zone (`Z` or `±hh:mm`). A local time without a zone is rejected rather than guessed,
 * and impossible calendar values (month 13, 31 February, minute 60) are rejected rather than rolled over. Fractions
 * beyond milliseconds are truncated: the core compares milliseconds (design approval note 8).
 */
export function parseInstant(value: unknown): ParsedInstant {
  if (typeof value !== 'string') return { ok: false, reason: 'bad-instant' };
  const m = INSTANT.exec(value);
  if (!m) return { ok: false, reason: 'bad-instant' };
  // indexed reads, not array destructuring: destructuring calls the iterator's `return`, which a polluted
  // Object.prototype could supply (code review C3-1, round 6)
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = m[6] === undefined ? 0 : Number(m[6]);
  const millis = m[7] === undefined ? 0 : Number(m[7].slice(0, 3).padEnd(3, '0'));
  if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) return { ok: false, reason: 'bad-instant' };
  const local = Date.UTC(year, month - 1, day, hour, minute, second, millis);
  const check = new Date(local);
  // Date.UTC maps years 0–99 onto 1900–1999; such years are out of range anyway, so a mismatch is simply invalid.
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) {
    return { ok: false, reason: year < 1970 || year > 9999 ? 'instant-out-of-range' : 'bad-instant' };
  }
  let offsetMinutes = 0;
  if (m[8] !== 'Z') {
    const sign = m[8][0] === '-' ? -1 : 1;
    const oh = Number(m[8].slice(1, 3));
    const om = Number(m[8].slice(4, 6));
    if (oh > 23 || om > 59) return { ok: false, reason: 'bad-instant' };
    offsetMinutes = sign * (oh * 60 + om);
  }
  const ms = local - offsetMinutes * 60_000;
  if (ms < MIN_INSTANT_MS || ms > MAX_INSTANT_MS) return { ok: false, reason: 'instant-out-of-range' };
  return { ok: true, ms };
}

/** The normalized form `YYYY-MM-DDTHH:mm:ss.sssZ`. Only called with in-range values. */
export function toIso(ms: number): string {
  return new Date(ms).toISOString();
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Copies `root` into plain data, or returns `undefined` when it is not a JSON value: null, boolean, finite number,
 * string, array without holes, or plain object with string keys and DATA properties only — and no cycles. Getters are
 * never invoked (an accessor property makes the input non-JSON), so the copy is the only thing later steps read: a
 * proxy or accessor cannot change its answers between two reads (code review C1-5). Iterative, so a deeply nested
 * input cannot overflow the stack. A value shared twice without a cycle is copied twice, as JSON would repeat it.
 * Reflective traps of a proxy may still throw; the caller turns that into `non-json-input` (pipeline.ts step 1).
 */
/**
 * A data-property descriptor with NO prototype: `Object.defineProperty` reads `get`/`set` from the descriptor, so a
 * descriptor literal would inherit those keys if other code had added them to `Object.prototype` (code review C3-1,
 * round 4). The only option object the core hands to a built-in.
 */
function dataDescriptor(value: unknown): PropertyDescriptor {
  const d = Object.create(null) as PropertyDescriptor;
  d.value = value;
  d.enumerable = true;
  d.writable = true;
  d.configurable = true;
  return d;
}

export function toJsonClone(root: unknown): { ok: true; value: unknown } | { ok: false } {
  // Frames carry an OWN `kind`, and copies of objects have NO prototype: nothing here or downstream can read a value
  // through `Object.prototype`, even if other code in the process polluted it (code review C3-1).
  type Frame = { kind: 'value'; value: unknown; assign: (v: unknown) => void } | { kind: 'exit'; node: object };
  const onPath = new Set<object>();
  let result: unknown = null;
  const stack: Frame[] = [{ kind: 'value', value: root, assign: (v) => { result = v; } }];
  while (stack.length > 0) {
    const frame = stack.pop()!;
    if (frame.kind === 'exit') { onPath.delete(frame.node); continue; }
    const v = frame.value;
    if (v === null || typeof v === 'string' || typeof v === 'boolean') { frame.assign(v); continue; }
    if (typeof v === 'number') { if (!Number.isFinite(v)) return { ok: false }; frame.assign(v); continue; }
    if (typeof v !== 'object') return { ok: false }; // undefined, bigint, function, symbol
    if (onPath.has(v)) return { ok: false };
    const isArray = Array.isArray(v);
    if (!isArray && !isPlainObject(v)) return { ok: false };
    if (Object.getOwnPropertySymbols(v).length > 0) return { ok: false };
    const descriptors = Object.getOwnPropertyDescriptors(v) as Record<string, PropertyDescriptor>;
    onPath.add(v);
    stack.push({ kind: 'exit', node: v });
    if (isArray) {
      // the length comes from the descriptor already captured, never from a second read a proxy could answer
      // differently (code review C1-5)
      const lengthDescriptor = Object.hasOwn(descriptors, 'length') ? descriptors.length : undefined;
      const length: unknown = lengthDescriptor && Object.hasOwn(lengthDescriptor, 'value') ? lengthDescriptor.value : undefined;
      if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 0) return { ok: false };
      // Only canonical index strings ("0", "1", …) count as elements: "00" or "1.0" is an extra key (code review C1-5).
      const ownKeys = Object.keys(descriptors);
      for (let j = 0; j < ownKeys.length; j++) {
        const k = ownKeys[j];
        if (k === 'length') continue;
        const n = Number(k);
        if (!(k === String(n) && Number.isInteger(n) && n >= 0 && n < length)) return { ok: false };
      }
      const copy: unknown[] = new Array<unknown>(length);
      frame.assign(copy);
      for (let i = 0; i < length; i++) {
        const key = String(i);
        const d = Object.hasOwn(descriptors, key) ? descriptors[key] : undefined;
        if (!d || !Object.hasOwn(d, 'value')) return { ok: false }; // a hole or an accessor
        stack.push({ kind: 'value', value: d.value, assign: (x) => { copy[i] = x; } });
      }
      continue;
    }
    const copy = Object.create(null) as Record<string, unknown>;
    frame.assign(copy);
    const keys = Object.keys(descriptors);
    for (let j = 0; j < keys.length; j++) {
      const key = keys[j];
      const d = descriptors[key];
      if (!Object.hasOwn(d, 'value') || d.enumerable !== true) return { ok: false };
      // defineProperty, never `copy[key] = x`: a JSON key "__proto__" must become an own field like any other, not
      // invoke the prototype setter and vanish (code review C2-1).
      stack.push({ kind: 'value', value: d.value, assign: (x) => { Object.defineProperty(copy, key, dataDescriptor(x)); } });
    }
  }
  return { ok: true, value: result };
}

/** UTF-16 code-unit order — JavaScript's own string order, stated once so every sort uses it (approval note 8). */
export function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Canonical JSON: object keys sorted, `undefined` properties omitted (`undefined` elsewhere becomes `null`). Callers
 * sort lists themselves (§7 names each list's order), because a list's meaning decides its order and a serializer
 * cannot know it. Iterative like `toJsonClone`: a rejected item is hashed with this, and a deeply nested one must be
 * rejected, never crash the call. Only called on plain data `toJsonClone` produced, so there are no cycles.
 */
export function canonicalJson(root: unknown): string {
  const out: string[] = [];
  type Frame = { kind: 'value'; value: unknown } | { kind: 'text'; text: string };
  const stack: Frame[] = [{ kind: 'value', value: root }];
  while (stack.length > 0) {
    const frame = stack.pop()!;
    if (frame.kind === 'text') { out.push(frame.text); continue; }
    const v = frame.value;
    if (v === undefined) { out.push('null'); continue; }
    if (v === null || typeof v !== 'object') { out.push(JSON.stringify(v)); continue; }
    if (Array.isArray(v)) {
      stack.push({ kind: 'text', text: ']' });
      for (let i = v.length - 1; i >= 0; i--) {
        stack.push({ kind: 'value', value: v[i] });
        if (i > 0) stack.push({ kind: 'text', text: ',' });
      }
      stack.push({ kind: 'text', text: '[' });
      continue;
    }
    const obj = v as Record<string, unknown>;
    const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort(compareStrings);
    stack.push({ kind: 'text', text: '}' });
    for (let i = keys.length - 1; i >= 0; i--) {
      stack.push({ kind: 'value', value: obj[keys[i]] });
      stack.push({ kind: 'text', text: `${JSON.stringify(keys[i])}:` });
      if (i > 0) stack.push({ kind: 'text', text: ',' });
    }
    stack.push({ kind: 'text', text: '{' });
  }
  return out.join('');
}

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}
