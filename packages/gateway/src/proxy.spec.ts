import type { Request } from 'express';
import { forwardableHeaders } from './proxy';

function fakeReq(headers: Record<string, string>): Request {
  return {
    headers,
    ip: '203.0.113.9',
    protocol: 'https',
    socket: { remoteAddress: '203.0.113.9' },
  } as unknown as Request;
}

describe('forwardableHeaders (spoof + hop-by-hop hygiene, §3.3)', () => {
  it('STRIPS every inbound x-idlezero-internal-* header — only the gateway may set the context', () => {
    const out = forwardableHeaders(
      fakeReq({
        'x-idlezero-internal-context': 'forged-token',
        'x-idlezero-internal-anything': 'nope',
        accept: 'application/json',
      }),
      'api:6100',
    );
    expect(Object.keys(out).some((k) => k.startsWith('x-idlezero-internal'))).toBe(false);
    expect(out['accept']).toBe('application/json');
  });

  it('STRIPS the same headers under the name the product had before the rename', () => {
    const out = forwardableHeaders(
      fakeReq({
        'x-spot-internal-context': 'forged-token', // rename-keep
        'X-Spot-Internal-Anything': 'nope', // rename-keep
        accept: 'application/json',
      }),
      'api:6100',
    );
    expect(Object.keys(out).filter((k) => k.includes('internal'))).toEqual([]);
    expect(out['accept']).toBe('application/json');
  });

  it('never forwards the organisation header, new or old name: it is an input to the gateway only', () => {
    const out = forwardableHeaders(
      fakeReq({
        'x-idlezero-org': 'oaaa',
        'x-spot-org': 'oevil', // rename-keep
        accept: 'application/json',
      }),
      'api:6100',
    );
    expect(Object.keys(out).filter((k) => k.endsWith('-org'))).toEqual([]);
    expect(out['accept']).toBe('application/json');
  });

  it('drops hop-by-hop headers and rewrites host to the target', () => {
    const out = forwardableHeaders(
      fakeReq({
        connection: 'keep-alive',
        'keep-alive': 'timeout=5',
        'transfer-encoding': 'chunked',
        upgrade: 'websocket',
        'proxy-authorization': 'x',
        host: 'public.example.com',
        'content-type': 'application/json',
      }),
      'api:6100',
    );
    for (const h of ['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'proxy-authorization']) {
      expect(out[h]).toBeUndefined();
    }
    expect(out['host']).toBe('api:6100');
    expect(out['content-type']).toBe('application/json');
  });

  it('appends the client to x-forwarded-for and preserves the edge x-forwarded-proto/host', () => {
    const out = forwardableHeaders(
      fakeReq({ 'x-forwarded-for': '198.51.100.1', 'x-forwarded-proto': 'https', 'x-forwarded-host': 'spot.example.com', host: 'gw' }),
      'api:6100',
    );
    expect(out['x-forwarded-for']).toBe('198.51.100.1, 203.0.113.9');
    expect(out['x-forwarded-proto']).toBe('https');
    expect(out['x-forwarded-host']).toBe('spot.example.com');
  });
});
