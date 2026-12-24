import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startNotificationUpdates, type NotificationSource } from './notification-updates';

class Source implements NotificationSource {
  handlers = new Map<string, (event: { lastEventId: string }) => void>();
  onerror: ((event: Event) => void) | null = null;
  closed = false;
  close() { this.closed = true; }
  addEventListener(kind: string, handler: (event: { lastEventId: string }) => void) { this.handlers.set(kind, handler); }
  emit(kind: string, id = 'org.epoch.1') { this.handlers.get(kind)?.({ lastEventId: id }); }
}
const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
};
let dispose: (() => void) | undefined;
beforeEach(() => { vi.useFakeTimers(); Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' }); });
afterEach(() => { dispose?.(); dispose = undefined; vi.useRealTimers(); });
function start(load = vi.fn().mockResolvedValue(['initial'])) {
  const sources: Source[] = [];
  const connect = vi.fn(() => { const s = new Source(); sources.push(s); return s; });
  const data = vi.fn(), error = vi.fn(), status = vi.fn();
  dispose = startNotificationUpdates({ load, connect, data, error, status });
  return { sources, connect, load, data, error, status };
}
describe('Notification stream lifecycle', () => {
  it('repairs a snapshot racing initial capture and coalesces a burst without dropping the final refresh', async () => {
    const first = deferred<string[]>(), second = deferred<string[]>();
    const load = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const x = start(load);
    x.sources[0].emit('reset'); x.sources[0].emit('invalidate', 'org.epoch.2'); x.sources[0].emit('invalidate', 'org.epoch.3');
    expect(load).toHaveBeenCalledTimes(1);
    first.resolve(['before']); await vi.advanceTimersByTimeAsync(0);
    expect(load).toHaveBeenCalledTimes(2);
    second.resolve(['latest']); await vi.advanceTimersByTimeAsync(0);
    expect(x.data).toHaveBeenLastCalledWith(['latest']);
  });
  it('dedupes repeated invalidations but still honors an explicit reset at the same position', async () => {
    const x = start(); await vi.advanceTimersByTimeAsync(0);
    x.sources[0].emit('ready'); x.sources[0].emit('invalidate'); await vi.advanceTimersByTimeAsync(0);
    expect(x.load).toHaveBeenCalledTimes(2);
    x.sources[0].emit('reset'); await vi.advanceTimersByTimeAsync(0);
    expect(x.load).toHaveBeenCalledTimes(3);
  });
  it('reconnects with its last position, backs off and stops fallback polling on a healthy stream', async () => {
    const x = start(); x.sources[0].emit('ready', 'org.epoch.42');
    x.sources[0].onerror?.(new Event('error')); expect(x.sources[0].closed).toBe(true);
    await vi.advanceTimersByTimeAsync(1500);
    expect(x.connect).toHaveBeenLastCalledWith('org.epoch.42');
    x.sources[1].emit('ready', 'org.epoch.42');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(x.load).toHaveBeenCalledTimes(3); expect(x.status).toHaveBeenLastCalledWith('live');
  });
  it('polls every15seconds during an outage without unbounded reconnect timers', async () => {
    const load = vi.fn().mockResolvedValue(['snapshot']);
    const connect = vi.fn(() => { throw Error('offline'); });
    dispose = startNotificationUpdates({ load, connect, data: vi.fn(), error: vi.fn(), status: vi.fn() });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(load).toHaveBeenCalledTimes(5);
    expect(connect.mock.calls.length).toBeLessThanOrEqual(7);
  });
  it('closes and stops all periodic work while hidden, then reloads on visibility/focus', async () => {
    const x = start(); await vi.advanceTimersByTimeAsync(0);
    x.sources[0].onerror?.(new Event('error'));
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(x.load).toHaveBeenCalledTimes(1); expect(x.connect).toHaveBeenCalledTimes(1);
    expect(x.status).toHaveBeenLastCalledWith('paused');
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    document.dispatchEvent(new Event('visibilitychange')); await vi.advanceTimersByTimeAsync(0);
    expect(x.load).toHaveBeenCalledTimes(2);
    window.dispatchEvent(new Event('focus')); await vi.advanceTimersByTimeAsync(0);
    expect(x.load).toHaveBeenCalledTimes(3);
  });
  it('preserves stale data on refresh failure and ignores in-flight callbacks after unmount', async () => {
    const late = deferred<string[]>();
    const load = vi.fn().mockResolvedValueOnce(['known']).mockRejectedValueOnce(Error('unavailable')).mockReturnValueOnce(late.promise);
    const x = start(load); await vi.advanceTimersByTimeAsync(0);
    x.sources[0].emit('reset'); await vi.advanceTimersByTimeAsync(0);
    expect(x.error).toHaveBeenCalled(); expect(x.data).toHaveBeenLastCalledWith(['known']);
    x.sources[0].emit('invalidate', 'org.epoch.2'); dispose?.();
    late.resolve(['wrong organization']); await vi.advanceTimersByTimeAsync(0);
    expect(x.data).toHaveBeenCalledTimes(1); expect(x.sources[0].closed).toBe(true);
  });
});
