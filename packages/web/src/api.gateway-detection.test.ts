import { afterEach, describe, expect, it, vi } from 'vitest';
import { gatewayAvailable } from './api';
afterEach(() => vi.unstubAllGlobals());
describe('gateway detection before own account login', () => {
  it('does not turn a successful SPA HTML fallback into a gateway-only login', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('<html>Application</html>', { status: 200, headers: { 'content-type': 'text/html' } })));
    expect(await gatewayAvailable()).toBe(false);
  });
  it.each([{}, { token: '' }, { token: 123 }])('rejects a non-gateway JSON success %j', async body => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json(body)));
    expect(await gatewayAvailable()).toBe(false);
  });
  it('enables the gateway for its actual public CSRF response', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ token: 'opaque-gateway-csrf-token' })));
    expect(await gatewayAvailable()).toBe(true);
  });
});
