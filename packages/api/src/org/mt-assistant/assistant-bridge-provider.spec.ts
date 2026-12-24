import { ClaudeBridgeAssistantProvider } from './assistant-bridge-provider';
import { ProviderUnavailableError } from './assistant-provider';

/**
 * ASSIST-F-004 — the bridge provider, happy path (§1.22) plus the one auth-expiry mapping the plan names (risk R-d).
 * A fake fetch stands in for the bridge; no network call is made.
 */
function fakeFetch(status: number, reply: unknown) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return { ok: status >= 200 && status < 300, status, json: async () => reply } as unknown as Response;
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

const cfg = { url: 'http://assistant-bridge:8090/', token: 'bridge-token-not-real', model: 'claude-sonnet-5-5', orgIds: ['org-owner'], privacyConfirmedOn: '2026-12-06' };
const base = { system: 'sys', messages: [{ role: 'user' as const, content: 'What happened to box-one?' }], maxOutputTokens: 1024 };

describe('ClaudeBridgeAssistantProvider', () => {
  it('asks the bridge with its service token and a tools-or-answer schema, and maps the reads it asked for', async () => {
    const { fetchImpl, calls } = fakeFetch(200, { ok: true, output: { kind: 'tools', calls: [{ name: 'vm-audit', vmId: 'v1' }] } });
    const p = new ClaudeBridgeAssistantProvider({ ...cfg, fetchImpl });
    const r = await p.complete({
      ...base,
      tools: [
        { name: 'vm-audit', description: 'machine history', needsMachine: true },
        { name: 'notifications', description: 'notifications', needsMachine: false },
      ],
      signal: new AbortController().signal,
    });

    expect(r).toEqual({ kind: 'tools', calls: [{ name: 'vm-audit', args: { vmId: 'v1' } }] });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('http://assistant-bridge:8090/v1/complete');
    expect(calls[0].init.method).toBe('POST');
    expect((calls[0].init.headers as Record<string, string>)['x-assistant-bridge-token']).toBe('bridge-token-not-real');
    const body = JSON.parse(calls[0].init.body as string) as {
      model: string; system: string; prompt: string;
      schema: { properties: { kind: { enum: string[] }; calls: { items: { properties: { name: { enum: string[] } } } } } };
    };
    expect(Object.keys(body).sort()).toEqual(['model', 'prompt', 'schema', 'system']);
    expect(body.model).toBe('claude-sonnet-5-5');
    expect(body.system).toContain('sys');
    expect(body.system).toContain('- vm-audit: machine history');
    expect(body.prompt).toContain('What happened to box-one?');
    expect(body.schema.properties.kind.enum).toEqual(['tools', 'answer']);
    expect(body.schema.properties.calls.items.properties.name.enum).toEqual(['vm-audit', 'notifications']);
  });

  it('on the final round offers an answer-only schema and returns the trimmed answer with its actions', async () => {
    const actions = [{ kind: 'wake', vmId: 'v1' }];
    const { fetchImpl, calls } = fakeFetch(200, { ok: true, output: { kind: 'answer', text: ' hi ', actions } });
    const p = new ClaudeBridgeAssistantProvider({ ...cfg, fetchImpl });
    const r = await p.complete({ ...base, tools: [], signal: new AbortController().signal });

    expect(r).toEqual({ kind: 'answer', text: 'hi', actions });
    const body = JSON.parse(calls[0].init.body as string) as { schema: { properties: Record<string, { enum?: string[] }> } };
    expect(body.schema.properties.kind.enum).toEqual(['answer']);
    expect(body.schema.properties).not.toHaveProperty('calls');
  });

  it('serves only the configured organisations, names its own data-use terms and costs no money', () => {
    const p = new ClaudeBridgeAssistantProvider({ ...cfg, fetchImpl: fakeFetch(200, {}).fetchImpl });
    expect(p.allowsOrg('org-owner')).toBe(true);
    expect(p.allowsOrg('org-other')).toBe(false);
    expect(p.egressStatement).toContain('2026-12-06');
    expect(p.paid).toBe(false);
    expect(p.name).toBe('bridge:claude-sonnet-5-5');
  });

  it('reports an expired or refused Claude sign-in as unavailable (plan R-d)', async () => {
    const { fetchImpl } = fakeFetch(502, { ok: false, category: 'auth' });
    const p = new ClaudeBridgeAssistantProvider({ ...cfg, fetchImpl });
    const err = await p.complete({ ...base, tools: [], signal: new AbortController().signal }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderUnavailableError);
    expect((err as ProviderUnavailableError).userReason).toMatch(/sign-in/);
  });
});
