import { KeyedMutex } from './keyed-mutex';

describe('KeyedMutex', () => {
  it('serializes operations sharing a key (no interleaving)', async () => {
    const mutex = new KeyedMutex();
    const log: string[] = [];
    const op = (label: string) => async () => {
      log.push(`${label}:start`);
      await new Promise((r) => setTimeout(r, 5));
      log.push(`${label}:end`);
    };

    await Promise.all([mutex.run('vm', op('A')), mutex.run('vm', op('B'))]);

    // B must not start until A ends.
    expect(log).toEqual(['A:start', 'A:end', 'B:start', 'B:end']);
  });

  it('runs different keys concurrently', async () => {
    const mutex = new KeyedMutex();
    const order: string[] = [];
    await Promise.all([
      mutex.run('a', async () => {
        await new Promise((r) => setTimeout(r, 10));
        order.push('a');
      }),
      mutex.run('b', async () => {
        order.push('b'); // shorter, finishes first despite starting together
      }),
    ]);
    expect(order).toEqual(['b', 'a']);
  });

  it('a failing op does not deadlock the next waiter', async () => {
    const mutex = new KeyedMutex();
    await expect(
      mutex.run('vm', async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    await expect(mutex.run('vm', async () => 'ok')).resolves.toBe('ok');
  });

  describe('bounded retention — the map must not grow with every key ever seen', () => {
    it('releases a key once its work has settled', async () => {
      const mutex = new KeyedMutex();
      await mutex.run('vm-1', async () => 'ok');
      await Promise.resolve(); // let the release microtask run
      expect(mutex.size).toBe(0);
    });

    it('does not accumulate across MANY distinct keys — the leak that motivated this', async () => {
      const mutex = new KeyedMutex();
      for (let i = 0; i < 500; i++) await mutex.run(`vm-${i}`, async () => i);
      await Promise.resolve();
      expect(mutex.size).toBe(0); // before the fix this was 500, and rising for the life of the process
    });

    it('releases a key whose op THREW — a failure must not pin an entry forever', async () => {
      const mutex = new KeyedMutex();
      await expect(mutex.run('vm', async () => { throw new Error('boom'); })).rejects.toThrow('boom');
      await Promise.resolve();
      expect(mutex.size).toBe(0);
    });

    it('KEEPS the entry while a successor is queued — releasing early would break mutual exclusion', async () => {
      const mutex = new KeyedMutex();
      const order: string[] = [];
      let letFirstFinish!: () => void;
      const gate = new Promise<void>((r) => (letFirstFinish = r));
      const first = mutex.run('vm', async () => { await gate; order.push('first'); });
      const second = mutex.run('vm', async () => { order.push('second'); });
      expect(mutex.size).toBe(1); // both share the one key
      letFirstFinish();
      await Promise.all([first, second]);
      expect(order).toEqual(['first', 'second']); // exclusion held
      await Promise.resolve();
      expect(mutex.size).toBe(0); // and it was cleaned up afterwards
    });

    it('a key reused AFTER cleanup still serializes (the entry’s absence means "free", not "unlocked mid-flight")', async () => {
      const mutex = new KeyedMutex();
      await mutex.run('vm', async () => 'a');
      await Promise.resolve();
      const order: string[] = [];
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const p1 = mutex.run('vm', async () => { await gate; order.push('1'); });
      const p2 = mutex.run('vm', async () => { order.push('2'); });
      release();
      await Promise.all([p1, p2]);
      expect(order).toEqual(['1', '2']);
    });
  });
});
