// Browser SSE stand-in belongs entirely in the dev-only mock package, never in product components.
export function installMockNotificationStream(): void {
  const original = window.EventSource;
  const epoch = '00000000-0000-4000-8000-000000000001';
  const sources = new Set<DemoSource>();
  let seq = 0;
  const cursor = () => `demo.${epoch}.${seq}`;
  class DemoSource extends EventTarget {
    readonly CONNECTING = 0; readonly OPEN = 1; readonly CLOSED = 2;
    readyState = 0; onerror: (() => void) | null = null;
    constructor(readonly url: string, readonly withCredentials: boolean) {
      super(); sources.add(this);
      queueMicrotask(() => {
        if (this.readyState === 2) return;
        this.readyState = 1;
        const previous = new URL(url, window.location.origin).searchParams.get('cursor');
        this.notice(previous === cursor() ? 'ready' : 'reset');
      });
    }
    notice(kind: string) {
      if (this.readyState !== 1) return;
      this.dispatchEvent(new MessageEvent(kind, { data: '{}', lastEventId: cursor() }));
    }
    close() { this.readyState = 2; sources.delete(this); }
  }
  window.addEventListener('mock:notify', () => {
    seq++;
    for (const source of sources) source.notice('invalidate');
  });
  const factory = function(url: string | URL, options?: EventSourceInit): EventSource {
    const value = String(url);
    if (new URL(value, window.location.origin).pathname !== '/api/mt/notifications/stream') {
      return new original(url, options);
    }
    return new DemoSource(value, options?.withCredentials ?? false) as unknown as EventSource;
  };
  Object.assign(factory, { CONNECTING: 0, OPEN: 1, CLOSED: 2 });
  window.EventSource = factory as unknown as typeof EventSource;
}
