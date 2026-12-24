/**
 * A request the application REFUSED BEFORE ITS HANDLER RAN — published as a fact, not as a log row.
 *
 * WHY A PORT AND NOT A DIRECT WRITE. The global exception filter is the only place that knows a request reached
 * this process, that it was refused, and how it was classified for HTTP. That makes it the right OBSERVER. It is
 * emphatically not the right place to decide what such a rejection MEANS to a subsystem — a filter that imports
 * an ingest repository and writes an ingest row has taken on a policy that is not its own. "Shared" describes
 * blast radius, not ownership, and refusing to touch a shared surface at all is how a real defect becomes
 * documentation debt (review, 2026-08-31).
 *
 * TWO THINGS THIS PORT DELIBERATELY DOES NOT CARRY, each a finding rather than an omission:
 *
 * 1. NO error classification. The design this came from had the filter publish `kind: 'parse'`. It cannot: by the
 *    time an exception reaches the filter, a body-parser `SyntaxError` is already a Nest `BadRequestException`
 *    with no `cause` — measured, not assumed. Guessing from the message would couple correctness to copy.
 * 2. NO "was it handled" boolean. The second version published one, computed by reading an INGEST-specific field
 *    name inside the filter — the very coupling this port exists to prevent, while its own comment claimed
 *    otherwise. A subscriber reads its OWN mark; the filter names nobody's fields.
 */

/**
 * A MARK a handler leaves on a request so a later observer can tell it ran.
 *
 * Symbols, in a WeakMap keyed by the request — NOT a property on the request, and above all not the request
 * itself. An earlier version published the live request object as an opaque record: that hands a subscriber the
 * cookies, the session, the body and every mutable method on it, and it is not even a snapshot — the values
 * could change before the observer reads them. It replaced a narrow coupling with a broad capability leak, which
 * is worse than the thing it fixed (review, 2026-08-31).
 */
const MARKS = new WeakMap<object, Set<symbol>>();

/** Record that this request was handled by whoever owns `mark`. Safe to call more than once. */
export function markInboundRequest(req: object, mark: symbol): void {
  const set = MARKS.get(req);
  if (set) set.add(mark);
  else MARKS.set(req, new Set([mark]));
}

/**
 * A FROZEN ARRAY, not a `ReadonlySet` — and the difference is runtime, not taste.
 *
 * `ReadonlySet` exists only at compile time: one observer can cast it and call `delete`, changing what the NEXT
 * observer sees, and `Object.freeze` does not disable `Set.prototype.add`. A frozen array of symbols is actually
 * immutable at runtime (review, 2026-08-31).
 */
export function snapshotInboundMarks(req: object): readonly symbol[] {
  const set = MARKS.get(req);
  return Object.freeze(set ? [...set] : []);
}

/** What the filter can say about a refused request without knowing what it was for. A SNAPSHOT, not a view. */
export interface InboundRejection {
  /** The correlation id already on the response and the log line — the operator's join key. */
  readonly requestId: string | undefined;
  readonly method: string;
  /** The path as received, prefix included. Subscribers match on it; the filter does not interpret it. */
  readonly url: string;
  readonly status: number;
  /**
   * COPIED and frozen at publish time, VALUES INCLUDED. A header can legitimately be an array in Node, and a
   * shallow freeze leaves that array aliasing the live request — an observer mutating it would change both the
   * event and the request itself, which is the leak this port exists to prevent wearing a smaller hat (review,
   * 2026-08-31, reopening its own earlier finding).
   */
  readonly headers: Readonly<Record<string, string | readonly string[] | undefined>>;
  /** Which handlers marked this request — a frozen array, immutable at RUNTIME, with no path back to it. */
  readonly marks: readonly symbol[];
  readonly at: Date;
}

/**
 * Implemented by whoever cares.
 *
 * `void | Promise<void>` rather than `void`, because a `void` return lets a subscriber hand back a rejected
 * promise that nothing observes — TypeScript permits that mistake easily, and an unobserved rejection is a
 * process-level warning at best and a crash at worst under some Node settings (review, 2026-08-31). The
 * dispatcher normalises and observes whatever comes back.
 *
 * MUST NOT block the event loop. The dispatcher contains exceptions, both synchronous and asynchronous; it cannot
 * contain CPU: a subscriber that computes synchronously delays everything else on the event loop — other
 * requests, timers, I/O. What it does NOT delay is the rejected request's OWN response: the filter writes that in
 * the same synchronous pass that queues the subscribers, and the bytes reach the socket before they run (measured 2026-09-19, `all-exceptions.filter.latency.spec.ts`).
 * (This paragraph used to say the response flush was delayed too; the measurement said otherwise.) Real latency isolation is NOT
 * built, and an in-process queue would not supply it either — draining one on the same event loop moves the
 * stall rather than removing it. Genuine CPU isolation needs a worker thread, or a rule against synchronous
 * subscribers that something actually enforces (review, 2026-08-31).
 *
 * THE DELIVERY GUARANTEE, stated at its real strength: BEST-EFFORT, AT-MOST-ONCE ATTEMPT. Within one dispatcher
 * invocation each observer in the frozen registration list receives at most one invocation attempt; failures are
 * contained and nothing is retried. It is NOT exactly-once and not delivery: a crash delivers nothing, a
 * subscriber returning a promise has been INVOKED rather than completed, and shutdown abandons whatever is
 * pending. "Each observer is called once" would overstate every one of those.
 *
 * SO IT IS FIT FOR ADVISORY USE ONLY — telemetry, a diagnostic breadcrumb, a hint. Anything an operator or a
 * customer must be able to RELY on (audit, alerting, remediation, billing, a state transition) needs a durable
 * handoff first: atomic persistence with the transition, a stable event id with a uniqueness constraint,
 * retry with backoff, per-subscriber delivery state, and a dead-letter path. A single "published" bit cannot
 * both prevent a duplicate broadcast and guarantee every subscriber received it.
 */
export interface InboundRejectionObserver {
  onRejected(rejection: InboundRejection): void | Promise<void>;
}

/**
 * The mark the FILTER sets once it has published a request's rejection.
 *
 * Publishing twice for one request would become two rows in any subscriber that writes one, and a fresh id per
 * write makes datastore-level deduplication impossible. No ordinary path publishes twice — but "I could not find
 * one" is not a mechanism, and a duplicated observer registration or a second filter registration would be enough
 * (review, 2026-08-31).
 *
 * ITS MEANING IS EXACTLY "DISPATCH ATTEMPTED", said plainly because the reviewer asked which of three things it
 * could mean. It does NOT mean queued, and it does NOT mean persisted. That is the right level here: a subscriber
 * owns its own durability, and a mark meaning "persisted" set before durable admission would suppress a retry and
 * lose the attempt — the failure mode the mark is supposed to prevent, inverted.
 */
export const REJECTION_PUBLISHED = Symbol('common.rejection-published');

/** DI token. Optional by design: with no subscriber the filter behaves exactly as it did before. */
export const INBOUND_REJECTION_OBSERVERS = Symbol('INBOUND_REJECTION_OBSERVERS');
