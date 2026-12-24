/**
 * U6 — the bounded event sink, and the gate that stops a SIXTH bus reintroducing an unbounded array.
 *
 * The audit found five in-process buses each keeping a plain `T[]` that only ever grew: all singleton providers,
 * `drain()`/`peek()` with zero production callers. This pins the replacement's behaviour and makes the old shape
 * fail the build.
 */
import { BoundedEventSink, DEFAULT_EVENT_SINK_CAP } from './bounded-event-sink';

describe('BoundedEventSink', () => {
  it('retains up to the cap', () => {
    const s = new BoundedEventSink<number>(3);
    for (const n of [1, 2, 3]) s.push(n);
    expect(s.peek()).toEqual([1, 2, 3]);
    expect(s.droppedCount).toBe(0);
  });

  it('drops the OLDEST past the cap — the most recent events are the ones diagnostics want', () => {
    const s = new BoundedEventSink<number>(3);
    for (const n of [1, 2, 3, 4, 5]) s.push(n);
    expect(s.peek()).toEqual([3, 4, 5]);
  });

  it('COUNTS what it dropped — a cap that hides its truncation reads as "we kept everything" (§1.3)', () => {
    const s = new BoundedEventSink<number>(2);
    for (let i = 0; i < 10; i++) s.push(i);
    expect(s.peek()).toHaveLength(2);
    expect(s.droppedCount).toBe(8);
  });

  it('never exceeds the cap however much is pushed', () => {
    const s = new BoundedEventSink<number>(5);
    for (let i = 0; i < 10_000; i++) s.push(i);
    expect(s.peek()).toHaveLength(5);
    expect(s.peek()[4]).toBe(9_999); // and the newest survived
  });

  it('drain empties it and returns what was held; peek does not', () => {
    const s = new BoundedEventSink<string>(4);
    s.push('a');
    s.push('b');
    expect(s.peek()).toEqual(['a', 'b']);
    expect(s.drain()).toEqual(['a', 'b']);
    expect(s.peek()).toEqual([]);
    expect(s.drain()).toEqual([]);
  });

  it('draining does NOT reset the dropped count — the loss is a fact about the stream, not the view', () => {
    const s = new BoundedEventSink<number>(1);
    for (const n of [1, 2, 3]) s.push(n);
    s.drain();
    expect(s.droppedCount).toBe(2);
  });

  it.each([0, -1, 1.5, NaN])('refuses a nonsensical cap (%s) rather than silently picking one', (bad) => {
    expect(() => new BoundedEventSink<number>(bad)).toThrow(/positive integer/);
  });

  it('has a default cap', () => {
    expect(new BoundedEventSink<number>().capacity).toBe(DEFAULT_EVENT_SINK_CAP);
  });
});

// The GATE lives in `event-bus-retention.gate.spec.ts` — an AST check. The regex version that used to sit here
// was replaced after codex named four ways to evade it (renamed file, renamed class, renamed field, `= [] as T[]`);
// keeping a weaker second gate beside a stronger one just invites edits to satisfy the weak one.
