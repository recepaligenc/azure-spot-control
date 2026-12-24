import { createHash } from 'node:crypto';

/**
 * A canonical JSON text of a value: object keys sorted at every depth, `undefined` members dropped (a JSON round-trip
 * would drop them too), arrays kept in order. Two payloads that mean the same thing hash the same, whatever order the
 * client wrote the keys in. NaN / ±Infinity are refused — JSON would turn them into `null`, which would make
 * {size: NaN} and {size: null} the same payload.
 */
export function canonicalJson(value: unknown): string {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'string': return JSON.stringify(value);
    case 'boolean': return value ? 'true' : 'false';
    case 'number':
      if (!Number.isFinite(value)) throw new TypeError('cannot hash a non-finite number');
      return JSON.stringify(value);
    case 'object': {
      if (Array.isArray(value)) return `[${value.map((v) => (v === undefined ? 'null' : canonicalJson(v))).join(',')}]`;
      const entries = Object.entries(value as Record<string, unknown>)
        .filter(([, v]) => v !== undefined)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
    }
    default:
      throw new TypeError(`cannot hash a value of type ${typeof value}`);
  }
}

/** sha256 (hex) of the canonical JSON — the replay identity of a payload (same id + same hash = the same request). */
export function payloadHash(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex');
}
