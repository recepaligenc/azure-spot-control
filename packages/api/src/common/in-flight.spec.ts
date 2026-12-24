import { InFlight } from './in-flight';

/** Lets every already-queued promise continuation run, so "still pending" is a measured state, not a guess. */
const flush = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) await new Promise<void>((resolve) => setImmediate(resolve));
};

function barrier(): { wait: Promise<void>; release: () => void } {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  return { wait, release };
}

describe('InFlight', () => {
  it('drain() resolves immediately when no pass is running', async () => {
    await expect(new InFlight().drain()).resolves.toBeUndefined();
  });

  it('drain() stays pending while a pass is suspended on a barrier, and resolves once it ends', async () => {
    const inFlight = new InFlight();
    const gate = barrier();
    const end = inFlight.begin();
    expect(end).toBeDefined();
    const pass = (async () => { try { await gate.wait; } finally { end!(); } })();

    let drained = false;
    const drain = inFlight.drain().then(() => { drained = true; });
    await flush();
    expect(drained).toBe(false);
    expect(inFlight.inFlight).toBe(1);

    gate.release();
    await pass;
    await drain;
    expect(drained).toBe(true);
    expect(inFlight.inFlight).toBe(0);
  });

  it('refuses to start a pass once stopped, and a refused begin() leaves nothing to drain', async () => {
    const inFlight = new InFlight();
    inFlight.stop();
    expect(inFlight.stopping).toBe(true);
    expect(inFlight.begin()).toBeUndefined();
    expect(inFlight.inFlight).toBe(0);
    await expect(inFlight.drain()).resolves.toBeUndefined();
  });

  it('a pass admitted before stop() is still drained after stop()', async () => {
    const inFlight = new InFlight();
    const gate = barrier();
    const end = inFlight.begin()!;
    const pass = (async () => { try { await gate.wait; } finally { end(); } })();

    let stopped = false;
    const stopAndDrain = inFlight.stopAndDrain().then(() => { stopped = true; });
    await flush();
    expect(stopped).toBe(false);
    expect(inFlight.begin()).toBeUndefined(); // stopped: no new pass while the old one still runs

    gate.release();
    await pass;
    await stopAndDrain;
    expect(stopped).toBe(true);
  });

  it('a pass that REJECTS does not reject drain() (the worker logs its own failure; other hooks must still run)', async () => {
    const inFlight = new InFlight();
    const gate = barrier();
    const end = inFlight.begin()!;
    const pass = (async () => { try { await gate.wait; throw new Error('pass failed'); } finally { end(); } })();
    const drain = inFlight.stopAndDrain();
    gate.release();
    await expect(pass).rejects.toThrow('pass failed');
    await expect(drain).resolves.toBeUndefined();
  });

  it('end() is idempotent: a second call neither goes negative nor releases a drain early', async () => {
    const inFlight = new InFlight();
    const first = inFlight.begin()!;
    const second = inFlight.begin()!;
    first();
    first(); // a double end must not count as the second pass ending
    expect(inFlight.inFlight).toBe(1);

    let drained = false;
    const drain = inFlight.drain().then(() => { drained = true; });
    await flush();
    expect(drained).toBe(false);
    second();
    await drain;
    expect(drained).toBe(true);
  });

  it('wakes every waiting drain() when the last pass ends', async () => {
    const inFlight = new InFlight();
    const end = inFlight.begin()!;
    const a = inFlight.drain();
    const b = inFlight.drain();
    end();
    await expect(Promise.all([a, b])).resolves.toEqual([undefined, undefined]);
  });
});
