/** Google cloud credentials are attached only here, after an exact destination check. */
const ORIGINS = new Set(['https://sts.googleapis.com', 'https://iamcredentials.googleapis.com', 'https://cloudresourcemanager.googleapis.com', 'https://compute.googleapis.com']);
export function assertGcpUrl(url: string): URL {
  if (typeof url !== 'string') throw new TypeError('Google request destination must be a primitive string');
  const parsed = new URL(url);
  if (!ORIGINS.has(parsed.origin) || parsed.username || parsed.password || parsed.hash) throw new Error('Google request destination is not an allowed cloud endpoint');
  return parsed;
}
export async function gcpFetch(url: string, token: string | undefined, init: RequestInit = {}): Promise<Response> {
  const parsed = assertGcpUrl(url);
  const exchange = parsed.origin === 'https://sts.googleapis.com';
  if (exchange ? token !== undefined : typeof token !== 'string' || !token.trim()) throw new Error('Google endpoint credential type mismatch');
  const headers = new Headers(init.headers as ConstructorParameters<typeof Headers>[0]);
  headers.delete('authorization');
  if (token !== undefined) headers.set('authorization', `Bearer ${token}`);
  // Never copy a caller-provided transport/dispatcher. Send the same primitive checked above.
  return fetch(url, { method: init.method, body: init.body, signal: init.signal, headers, redirect: 'error' });
}
