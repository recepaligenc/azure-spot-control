import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, api, setUnauthorizedHandler, _resetCsrf } from './api';

function res(status: number, body: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: `status ${status}`,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  } as Response;
}

describe('api client', () => {
  beforeEach(() => {
    _resetCsrf();
    setUnauthorizedHandler(() => {});
    vi.restoreAllMocks();
  });

  it('parses a successful GET', async () => {
    global.fetch = vi.fn(async () => res(200, { status: 'ok', db: 'up', time: 't' })) as never;
    await expect(api.health()).resolves.toEqual({ status: 'ok', db: 'up', time: 't' });
  });

  it('throws ApiError with a joined array message on 4xx', async () => {
    global.fetch = vi.fn(async () => res(400, { message: ['a', 'b'] })) as never;
    await expect(api.me()).rejects.toMatchObject({ status: 400, message: 'a, b' });
  });

  it('preserves structured retryAfterSec/code on the error', async () => {
    global.fetch = vi.fn(async () =>
      res(429, { message: 'slow down', retryAfterSec: 42, code: 'rate' }),
    ) as never;
    const err = await api.me().catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.retryAfterSec).toBe(42);
    expect(err.code).toBe('rate');
  });

  it('carries the 402 PLAN_LIMIT payload (limit/current/upgradeTo) so the UI can render an upgrade prompt', async () => {
    global.fetch = vi.fn(async () =>
      res(402, { code: 'PLAN_LIMIT', resource: 'servers', message: 'servers limit reached (1); upgrade to add more', limit: 1, current: 1, upgradeTo: 'standard' }),
    ) as never;
    const err = await api.me().catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.code).toBe('PLAN_LIMIT');
    expect(err.planLimit).toEqual({ resource: 'servers', limit: 1, current: 1, upgradeTo: 'standard' });
  });

  it('does NOT attach planLimit on a non-PLAN_LIMIT error', async () => {
    global.fetch = vi.fn(async () => res(403, { message: 'forbidden', code: 'forbidden' })) as never;
    const err = await api.me().catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.planLimit).toBeUndefined();
  });

  it('ignores a PLAN_LIMIT code on a NON-402 status (a proxy 500 echoing the code is not a plan block)', async () => {
    global.fetch = vi.fn(async () => res(500, { code: 'PLAN_LIMIT', message: 'gateway exploded', limit: 1 })) as never;
    const err = await api.me().catch((e) => e);
    expect(err.status).toBe(500);
    expect(err.planLimit).toBeUndefined();
  });

  it('sanitizes malformed PLAN_LIMIT fields (wrong types → null, never trusted)', async () => {
    global.fetch = vi.fn(async () =>
      res(402, { code: 'PLAN_LIMIT', resource: 42, message: 'x', limit: '5', current: -3, upgradeTo: { tier: 'standard' } }),
    ) as never;
    const err = await api.me().catch((e) => e);
    expect(err.planLimit).toEqual({ resource: 'unknown', limit: null, current: null, upgradeTo: null });
  });

  it('fetches a CSRF token and attaches the header on mutations', async () => {
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
      if (url === '/api/auth/csrf') return res(200, { csrfToken: 'tok-1' });
      return res(200, { username: 'admin', role: 'admin' });
    });
    global.fetch = fetchMock as never;

    await api.login('admin', 'pw');

    const loginCall = fetchMock.mock.calls.find((c) => c[0] === '/api/auth/login');
    expect(loginCall).toBeDefined();
    const init = loginCall![1] as RequestInit;
    const headers = init.headers as Record<string, string>;
    expect(headers['x-csrf-token']).toBe('tok-1');
  });

  it('refreshes the CSRF token once and retries on a 403', async () => {
    let loginAttempts = 0;
    let csrfFetches = 0;
    global.fetch = vi.fn(async (url: string) => {
      if (url === '/api/auth/csrf') return res(200, { csrfToken: `tok-${++csrfFetches}` });
      loginAttempts += 1;
      return loginAttempts === 1 ? res(403, { message: 'invalid csrf token' }) : res(200, {});
    }) as never;

    await api.login('admin', 'pw');
    expect(loginAttempts).toBe(2);
    expect(csrfFetches).toBe(2); // initial + refresh
  });

  it('invokes the unauthorized handler on 401', async () => {
    const handler = vi.fn();
    setUnauthorizedHandler(handler);
    global.fetch = vi.fn(async () => res(401, { message: 'Authentication required' })) as never;

    await expect(api.me()).rejects.toBeInstanceOf(ApiError);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('does not throw on a non-JSON error body', async () => {
    global.fetch = vi.fn(async () => res(502, '<html>bad gateway</html>')) as never;
    const err = await api.health().catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.status).toBe(502);
  });
});
