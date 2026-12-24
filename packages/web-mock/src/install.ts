// Fake-fetch install (PROTOTYPE-PLAN §1, MSW alternative): when VITE_MOCK is set,
// intercept /api/* at the fetch layer and serve from the mock handlers. The real UI
// + api.ts are untouched — flip the flag off and the same components hit the real API.
import { handle } from './dispatch';
import { startMockEventStream } from './events';
import { installMockNotificationStream } from './notification-stream';

export function installMockFetch(): void {
  installMockNotificationStream();
  const real = window.fetch.bind(window);
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const u = new URL(url, window.location.origin);
    if (!u.pathname.startsWith('/api/')) return real(input, init);

    // WITH the query string: `handle` splits it, and routes that read one (paging, `scope`, `region`) need it.
    const path = u.pathname.replace(/^\/api/, '') + u.search;
    const method = (init?.method ?? 'GET').toUpperCase();
    let body: unknown;
    if (typeof init?.body === 'string') {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = undefined;
      }
    }
    await new Promise((r) => setTimeout(r, 100)); // simulate network latency
    const res = handle(method, path, body);
    // A handler that set its own content-type is sending a NON-JSON body (the cost export sends CSV): pass the
    // string through as-is rather than JSON-encoding it, which would wrap the whole file in quotes.
    const extra = res.headers ?? {};
    const isJson = !extra['Content-Type'] && !extra['content-type'];
    // A null-body status (204/205/304) may not carry a body — `new Response("null", { status: 204 })` throws in the browser,
    // so every handler that answered 204 with a body (or with null, which JSON-encodes to "null") failed there (UI-F-016).
    if (res.status === 204 || res.status === 205 || res.status === 304) {
      return new Response(null, { status: res.status, headers: extra });
    }
    return new Response(isJson ? JSON.stringify(res.body) : String(res.body), {
      status: res.status,
      headers: { ...(isJson ? { 'content-type': 'application/json' } : {}), ...extra },
    });
  };
  startMockEventStream(); // simulated server push (WS/SSE stand-in) — async, event-driven UI
  console.info('[mock] fetch layer installed — UI is running on mock data');
}
