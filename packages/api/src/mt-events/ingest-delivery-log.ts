/**
 * PURE (§3.6) — decide WHAT of an inbound webhook delivery may be written down.
 *
 * WHY A DELIVERY LOG EXISTS AT ALL. Until now a delivery that was REJECTED left almost no trace: a bad signature
 * produced one `log.warn` carrying an opaque correlation id and nothing else, and an unknown endpoint, a rate limit,
 * an oversized body, a stale replay and a subscription mismatch produced nothing durable whatsoever. Only deliveries
 * that survived every gate became `EventRecordDoc`s. So the one question an operator actually asks — "Azure says it
 * is sending events; did anything arrive, and what happened to it?" — had no answer inside the system. The per-event
 * records answer "what did we DO", never "what CAME IN and was it turned away".
 *
 * WHY REDACTION IS THE HARD PART, and why it is an ALLOWLIST. A webhook request carries its own authentication in
 * its headers: Event Grid's `aeg-sas-token`/`aeg-sas-key`, the relay's HMAC signature, an `Authorization` bearer.
 * Writing headers down verbatim would copy live credentials into a log that is read far more casually than a secret
 * store — turning a diagnostic aid into a credential leak (§5.3). A blocklist cannot be trusted here because the
 * next provider will invent a header nobody added to it; the failure mode of a missed blocklist entry is a leaked
 * secret, while the failure mode of a missed allowlist entry is a missing diagnostic line. Those costs are not
 * remotely equal, so this fails closed: unknown headers are DROPPED, and auth-bearing ones are recorded as nothing
 * more than "it was present".
 *
 * WHAT IT DELIBERATELY DOES NOT DO: it does not decide WHERE the row is stored. A delivery to an unknown endpoint
 * has no tenant, so it cannot go in a tenant's collection — that routing lives in the repo, not here.
 */

import { createHash, randomBytes } from 'node:crypto';

/** Headers worth keeping verbatim: they explain a delivery and none of them authenticates it. */
const HEADER_ALLOWLIST = new Set([
  'content-type',
  'content-length',
  'user-agent',
  'aeg-event-type',
  'aeg-subscription-name',
  'aeg-data-version',
  'aeg-metadata-version',
  'aeg-delivery-count',
  'ce-type',
  'ce-source',
  'ce-id',
  'ce-specversion',
  'webhook-request-origin',
  'x-spot-timestamp',
  'traceparent',
]);

/**
 * Headers whose PRESENCE is diagnostic but whose VALUE is credential material.
 *
 * Recorded as `present`/`absent` only. This distinction is the whole point of the delivery log for the commonest
 * failure: "401 and the signature header was absent" and "401 and the signature header was present but wrong" are
 * completely different problems — one is a misconfigured subscription, the other a key mismatch — and without this
 * an operator cannot tell them apart. Naming the header is safe; its value never is.
 */
const HEADER_PRESENCE_ONLY = [
  'authorization',
  'aeg-sas-token',
  'aeg-sas-key',
  'x-spot-signature',
  'x-spot-secret',
  'x-idlezero-secret',
  'x-api-key',
  'cookie',
  'set-cookie',
];

/**
 * A last-resort net for a header nobody listed. It only ever DOWNGRADES an allowlisted header to presence-only, so a
 * future `x-provider-secret` cannot be admitted by someone adding it to the allowlist without thinking.
 */
const SECRETISH = /(token|secret|signature|passwo?rd|credential|\bkey\b|auth|sas|bearer)/i;

export interface RedactedHeaders {
  /** Header name → value, for headers that are safe verbatim. */
  values: Record<string, string>;
  /** Header name → whether it was sent. Values are NEVER recorded here. */
  present: Record<string, boolean>;
  /** How many headers were dropped entirely (neither allowlisted nor presence-tracked). */
  droppedCount: number;
}

/** Split inbound headers into what may be stored verbatim, what may only be acknowledged, and what is discarded. */
export function redactHeaders(headers: Record<string, string | undefined>): RedactedHeaders {
  const values: Record<string, string> = {};
  const present: Record<string, boolean> = {};
  let droppedCount = 0;

  // Presence keys are recorded even when ABSENT — "the signature header never arrived" is the diagnostic, and a key
  // that simply vanishes from the row is indistinguishable from one nobody looked for.
  for (const k of HEADER_PRESENCE_ONLY) present[k] = false;

  for (const [rawKey, rawVal] of Object.entries(headers)) {
    const key = rawKey.toLowerCase();
    if (rawVal === undefined) continue;
    if (HEADER_PRESENCE_ONLY.includes(key)) {
      present[key] = true;
      continue;
    }
    if (HEADER_ALLOWLIST.has(key) && !SECRETISH.test(key)) {
      // Cap the stored value: a header is not a place to smuggle a megabyte into the log.
      values[key] = rawVal.slice(0, 512);
      continue;
    }
    if (SECRETISH.test(key)) {
      present[key] = true; // acknowledge an unlisted secretish header without ever writing its value
      continue;
    }
    droppedCount++;
  }
  return { values, present, droppedCount };
}

/** The maximum stored body preview. Big enough for an Event Grid batch header, small enough not to grow the DB. */
export const BODY_PREVIEW_MAX = 4096;

/**
 * A size-capped, secret-scrubbed preview of the request body.
 *
 * The body is kept as TEXT rather than a parsed object on purpose: when a delivery is rejected as malformed, the
 * malformed bytes ARE the evidence, and parsing them into a shape would destroy exactly what needs looking at.
 * Truncation is marked rather than silent — a preview that quietly ends looks like a payload that quietly ended.
 */
export function bodyPreview(raw: Buffer | string): { text: string; truncated: boolean; bytes: number } {
  const buf = typeof raw === 'string' ? Buffer.from(raw, 'utf8') : raw;
  const bytes = buf.length;
  const truncated = bytes > BODY_PREVIEW_MAX;
  let text = buf.subarray(0, BODY_PREVIEW_MAX).toString('utf8');
  text = scrubSecretsInText(text);
  return { text, truncated, bytes };
}

/**
 * Blank the VALUE of any JSON field whose NAME looks like a secret, leaving the field visible.
 *
 * Event Grid's own eviction payloads carry no credentials, but this log also records bodies from misconfigured or
 * hostile senders, and a body is the one part of a request an attacker fully controls. Keeping the key while
 * dropping the value preserves the diagnostic ("it sent a `token` field") without storing the material.
 */
export function scrubSecretsInText(text: string): string {
  return text.replace(
    /("(?:[^"\\]|\\.)*(?:token|secret|signature|passwo?rd|credential|key|auth|sas)(?:[^"\\]|\\.)*"\s*:\s*)"(?:[^"\\]|\\.)*"/gi,
    '$1"[REDACTED]"',
  );
}

/**
 * What an endpoint id may be written as.
 *
 * The endpoint id in the URL is not an identifier, it is the CREDENTIAL: possession of the URL is what authorises a
 * delivery (design §4.1). For a delivery that RESOLVED to a real source, the id is already that tenant's own primary
 * key and its own log is the right place for it. For one that did NOT resolve, the value is an outsider's guess and
 * storing it whole would build a searchable list of near-misses against live endpoints, so only a short digest is
 * kept — enough to see "the same wrong id, ten thousand times", never enough to replay one.
 */
export function endpointIdForLog(endpointId: string, resolved: boolean): string {
  if (resolved) return endpointId;
  return 'unresolved:' + simpleDigest(endpointId).slice(0, 16);
}

/** A short, non-reversible digest. Not a password hash — it protects a probe value, not a stored secret. */
function simpleDigest(s: string): string {
  return createHash('sha256').update(s).digest('hex');
}

/** Every way a delivery can end. `validated` is the Event Grid subscription handshake, not a real event delivery. */
export type DeliveryOutcome = 'accepted' | 'validated' | 'rejected' | 'error';

/** One action the system took because of this delivery — the "hangi aksiyon alındı" half of the record. */
export interface DeliveryAction {
  /** What was done: `evicted`, `recovered`, `superseded`, `deduped`, `rejected`, … */
  action: string;
  /** The VM it was done to, when the event named one. */
  vmAzureId?: string;
  /** Why, when the action was a refusal (`sub-mismatch`, `not-managed`, `retry-exhausted`, …). */
  reason?: string;
  /** The durable per-event record this action belongs to, so the two logs join. */
  recordId?: string;
}

/**
 * The scratchpad the ingest service fills in while handling a delivery, so the controller can write ONE row that
 * covers both halves of the operator's question.
 *
 * WHY A MUTABLE OBJECT RATHER THAN A RETURN VALUE: most of what makes a delivery worth logging is learned on paths
 * that THROW — the org is resolved before the signature is checked, so a 401 already knows which tenant was being
 * impersonated. A return value carries nothing out of a thrown path, and wrapping every gate in its own try/catch
 * would spread the logging concern across every rejection in the service. The controller already has the one place
 * that sees both outcomes: the catch.
 */
export interface DeliveryTrace {
  /** Set once the endpoint resolves to a real source — before authentication, so a 401 is still attributable. */
  orgId?: string;
  resolved: boolean;
  actions: DeliveryAction[];
  eventsTotal?: number;
  accepted?: number;
  deduped?: number;
}

/** A fresh trace for one delivery. */
export function newDeliveryTrace(): DeliveryTrace {
  return { resolved: false, actions: [] };
}

/**
 * THE CORRELATION ID — one canonical rule, because it is now a CURSOR as well as a key.
 *
 * `_id` is this string, and the delivery log pages with a keyset cursor whose second half is a caller-supplied
 * `_id`. Mongo brackets comparisons BY BSON TYPE: a string operand does not compare against an ObjectId or a
 * BinData at all, it simply matches nothing. So a cursor half of the wrong type does not error — it silently
 * drops every tied row, which is precisely the loss the tie-break exists to prevent (review, 2026-08-31).
 *
 * What makes the cursor safe is therefore not the declared TypeScript type, which no writer is obliged to honour,
 * but that both the generator and every validator go through the one rule below. Two call sites were each
 * spelling the generator out by hand; a third place, the route, was checking an unrelated grammar it had borrowed
 * from the endpoint id.
 */
export const CORRELATION_ID_RE = /^evt-[0-9a-f]{24}$/;

/** Mint one. The ONLY place the shape is produced, so `isCorrelationId` can be believed. */
export function newCorrelationId(): string {
  return 'evt-' + randomBytes(12).toString('hex');
}

/** Whether a value is a correlation id — a STRING of the minted shape, so it is usable as a cursor half. */
export function isCorrelationId(v: unknown): v is string {
  return typeof v === 'string' && CORRELATION_ID_RE.test(v);
}

/**
 * Force a value into the shape `_id` must hold — and be honest about which values HAVE a derivable identity.
 *
 * WHY AT ALL: `_id` is a cursor half, and a row whose id is not of the minted shape is worse than one row lost —
 * as the LAST row of a page it makes the caller's next cursor invalid and pagination STOPS. So it is normalised
 * at the storage boundary rather than persisted and complained about.
 *
 * A STRING gets a digest, because `_id` also carries IDEMPOTENCY: `record()` upserts on it, so the same delivery
 * retried must land on the same row. The basis is TYPE-TAGGED, which the first version was not — it hashed
 * `delivery-id:${basis}` over `JSON.stringify`, so the string `"1"` and the number `1` produced the SAME id and
 * two distinct deliveries merged into one row. That is silent undercounting, which is worse than the paging
 * fault it was fixing (review, 2026-08-31, round 4). It also threw on a cyclic object and on a BigInt, inside a
 * method documented never to throw.
 *
 * ANYTHING ELSE gets a FRESH id, deliberately. A non-string `_id` is a type-system violation no real path can
 * produce, and there is no canonical form of an arbitrary value that is both total and injective — every cheap
 * attempt aliases distinct values together. So the cost is taken where it is smallest: a retried non-string id
 * writes a SECOND row rather than merging two different deliveries into one. A duplicate is visible and
 * countable; a merge is neither.
 */
export function coerceCorrelationId(v: unknown): string {
  if (isCorrelationId(v)) return v;
  // EVERY string, including the empty one: it has an unambiguous byte representation, and excluding it broke the
  // `record(x)` → `getForOrg(x)` symmetry that the normalisation exists to preserve (review, round 5).
  if (typeof v === 'string') {
    return 'evt-' + createHash('sha256').update(`delivery-id:str:${v}`).digest('hex').slice(0, 24);
  }
  return newCorrelationId();
}

/**
 * A bounded, always-safe rendering of whatever the caller passed, for the diagnostic field beside the derived id.
 *
 * Storing the raw value would put arbitrary BSON — possibly enormous, possibly unserialisable — into the log. But
 * the first version bounded only the RESULT: it called `String(v)` on anything, which runs a hostile or looping
 * `toString`, and can allocate an enormous intermediate before the slice ever happens (review, round 5). A
 * try/catch establishes that it does not throw; it establishes nothing about the work done first.
 *
 * So user code is never invoked — and the SECOND version still did: reading a prototype's constructor name runs
 * a Proxy's `getPrototypeOf` trap, or a getter on `constructor`, neither of which a hostile-`toString` test
 * covers. There is no way to inspect a hostile object safely, so an object is not inspected at all.
 */
export function describeMalformedId(v: unknown): string {
  if (typeof v === 'string') return v.slice(0, 200);
  if (v === null) return 'null';
  if (typeof v === 'object') return 'object'; // constant: any inspection of it can run its code
  if (typeof v === 'symbol' || typeof v === 'function' || typeof v === 'bigint') return `${typeof v}`;
  return `${typeof v}:${String(v)}`.slice(0, 200); // number | boolean | undefined — no user code to run
}

/** One inbound HTTP delivery, as stored. */
export interface IngestDeliveryDoc {
  _id: string; // the correlation id — the same opaque id the per-event records and the app log already carry
  malformedSourceId?: string; // set ONLY when the caller's id was not a correlation id and had to be derived
  orgId?: string; // absent when the delivery never resolved to a tenant
  receivedAt: Date;
  provider: string;
  endpointId: string; // raw for a resolved source; a digest otherwise (see endpointIdForLog)
  sourceIp?: string;
  httpStatus: number;
  outcome: DeliveryOutcome;
  rejectCode?: string; // BAD_AUTH | RATE_LIMITED | UNKNOWN_ENDPOINT | BODY_TOO_LARGE | REPLAY_STALE | SUB_MISMATCH …
  headers: RedactedHeaders;
  body: { text: string; truncated: boolean; bytes: number };
  eventsTotal?: number;
  accepted?: number;
  deduped?: number;
  actions: DeliveryAction[];
  durationMs: number;
}
