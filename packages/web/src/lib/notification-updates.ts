export type NotificationConnection = 'connecting' | 'live' | 'polling' | 'paused';
interface Notice { lastEventId: string }
export interface NotificationSource {
  addEventListener(event: string, handler: (event: Notice) => void): void;
  close(): void;
  onerror: ((event: Event) => void) | null;
}
interface Options<T> {
  load: () => Promise<T>;
  connect: (cursor?: string) => NotificationSource;
  data: (data: T) => void;
  error: (error: unknown) => void;
  status: (status: NotificationConnection) => void;
}

/** One visible-screen subscription, a coalesced snapshot load, bounded reconnect and polling fallback. */
export function startNotificationUpdates<T>(options: Options<T>): () => void {
  let disposed = false; let source: NotificationSource | undefined; let cursor: string | undefined;
  let loading = false; let again = false; let delay = 1500;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let poll: ReturnType<typeof setInterval> | undefined;
  const visible = () => !disposed && document.visibilityState !== 'hidden';
  const refresh = async () => {
    if (!visible()) return;
    if (loading) { again = true; return; }
    loading = true;
    try { const value = await options.load(); if (!disposed) options.data(value); }
    catch (error) { if (!disposed) options.error(error); }
    finally {
      loading = false;
      if (again) { again = false; void refresh(); }
    }
  };
  const live = () => { clearInterval(poll); poll = undefined; delay = 1500; options.status('live'); };
  const failed = () => {
    source?.close(); source = undefined;
    if (!visible()) return;
    options.status('polling');
    poll ??= setInterval(() => { void refresh(); }, 15_000);
    if (!retry) {
      retry = setTimeout(() => { retry = undefined; open(); }, delay);
      delay = Math.min(delay * 2, 30_000);
    }
  };
  const open = () => {
    if (!visible() || source) return;
    try {
      const current = options.connect(cursor); source = current;
      for (const kind of ['ready', 'reset', 'invalidate']) current.addEventListener(kind, event => {
        if (source !== current || !visible()) return;
        if (!event.lastEventId || event.lastEventId.length > 200) { failed(); return; }
        const duplicate = cursor === event.lastEventId;
        cursor = event.lastEventId; live();
        // A reset always requests a snapshot, including an initial snapshot that raced capture startup.
        if (kind === 'ready' || kind === 'reset' || (kind === 'invalidate' && !duplicate)) void refresh();
      });
      current.addEventListener('unavailable', () => { if (source === current) failed(); });
      current.onerror = () => { if (source === current) failed(); };
    } catch { failed(); }
  };
  const visibility = () => {
    source?.close(); source = undefined; clearTimeout(retry); retry = undefined; clearInterval(poll); poll = undefined;
    if (!visible()) { options.status('paused'); return; }
    options.status('connecting'); void refresh(); open();
  };
  const focus = () => { if (visible()) void refresh(); };
  document.addEventListener('visibilitychange', visibility); window.addEventListener('focus', focus);
  visibility();
  return () => {
    disposed = true; source?.close(); clearTimeout(retry); clearInterval(poll);
    document.removeEventListener('visibilitychange', visibility); window.removeEventListener('focus', focus);
  };
}
