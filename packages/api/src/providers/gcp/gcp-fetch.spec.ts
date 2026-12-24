import { gcpFetch } from './gcp-fetch';
describe('Google credential dispatch boundary', () => {
  const original = global.fetch;
  beforeEach(() => { global.fetch = jest.fn(async () => new Response('{}')); });
  afterEach(() => { global.fetch = original; });
  it.each(['http://compute.googleapis.com/v1', 'https://compute.googleapis.com:4443/v1', 'https://compute.googleapis.com.evil.test/v1', 'https://compute.googleapis.com./v1', 'https://management.azure.com/v1', 'https://x@compute.googleapis.com/v1', 'https://compute.googleapis.com/v1#x'])('refuses %s before any credential dispatch', async url => {
    await expect(gcpFetch(url, 'test-only')).rejects.toThrow(); expect(global.fetch).not.toHaveBeenCalled();
  });
  it('refuses a two-faced object before executing its coercion', async () => {
    const toString = jest.fn(() => 'https://compute.googleapis.com/v1');
    await expect(gcpFetch({ toString } as unknown as string, 'test-only')).rejects.toThrow('primitive');
    expect(toString).not.toHaveBeenCalled(); expect(global.fetch).not.toHaveBeenCalled();
  });
  it('permits only fixed Google origins, refuses redirects and discards custom transport options', async () => {
    const dispatcher = { dispatch: jest.fn() };
    for (const host of ['compute', 'iamcredentials', 'cloudresourcemanager']) {
      const url = `https://${host}.googleapis.com/v1`;
      await gcpFetch(url, 'test-only', { method: 'POST', body: '{}', dispatcher, redirect: 'follow' } as unknown as RequestInit);
      const [sent, init] = (global.fetch as jest.Mock).mock.calls.at(-1)!;
      expect(sent).toBe(url); expect(init.redirect).toBe('error'); expect(init.dispatcher).toBeUndefined();
      expect(init.headers.get('authorization')).toBe('Bearer test-only');
    }
    expect(dispatcher.dispatch).not.toHaveBeenCalled();
  });
  it('never sends an Authorization header to STS and refuses anonymous API requests', async () => {
    await gcpFetch('https://sts.googleapis.com/v1/token', undefined, { headers: { Authorization: 'untrusted' } });
    expect((global.fetch as jest.Mock).mock.calls[0][1].headers.has('authorization')).toBe(false);
    await expect(gcpFetch('https://sts.googleapis.com/v1/token', 'test-only')).rejects.toThrow('mismatch');
    await expect(gcpFetch('https://compute.googleapis.com/v1', undefined)).rejects.toThrow('mismatch');
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });
});
