import { ClaudeAssistantProvider } from './assistant-claude-provider';
import { assistantProviderFromEnv } from './assistant-stub.provider';

/** Happy path only (§1.22): a fake client stands in for the network; no paid call is made. */
function fakeClient(reply: unknown) {
  const calls: Array<{ body: Record<string, unknown>; opts: unknown }> = [];
  const client = { beta: { messages: { create: async (body: Record<string, unknown>, opts: unknown) => (calls.push({ body, opts }), reply) } } };
  return { client: client as never, calls };
}

const base = { system: 'sys', messages: [{ role: 'user' as const, content: 'Why did dev-box stop?' }], maxOutputTokens: 1024 };

describe('ClaudeAssistantProvider', () => {
  it('returns the data tools the model asked for and sends the request it was given', async () => {
    const { client, calls } = fakeClient({
      stop_reason: 'tool_use',
      content: [
        { type: 'text', text: 'Let me check.' },
        { type: 'tool_use', id: 't1', name: 'stop-causes', input: { vmId: 'vm-1' } },
      ],
    });
    const signal = new AbortController().signal;
    const p = new ClaudeAssistantProvider({ apiKey: '', client, model: 'claude-sonnet-5-5' });
    const r = await p.complete({ ...base, tools: [{ name: 'stop-causes', description: 'why', needsMachine: true }], signal });
    expect(r).toEqual({ kind: 'tools', calls: [{ name: 'stop-causes', args: { vmId: 'vm-1' } }] });
    expect(calls[0].body.model).toBe('claude-sonnet-5-5');
    expect(calls[0].body.max_tokens).toBe(1024);
    expect((calls[0].body.tools as Array<{ name: string }>).map((t) => t.name)).toEqual(['stop-causes', 'propose_actions']);
    expect(calls[0].opts).toEqual({ signal });
    expect(p.paid).toBe(true);
  });

  it('returns the answer text with the proposed actions', async () => {
    const { client } = fakeClient({
      stop_reason: 'tool_use',
      content: [
        { type: 'text', text: 'It was evicted by Azure.' },
        { type: 'tool_use', id: 't2', name: 'propose_actions', input: { actions: [{ kind: 'wake', vmId: 'vm-1' }] } },
      ],
    });
    const p = new ClaudeAssistantProvider({ apiKey: '', client });
    const r = await p.complete({ ...base, tools: [], signal: new AbortController().signal });
    expect(r).toEqual({ kind: 'answer', text: 'It was evicted by Azure.', actions: [{ kind: 'wake', vmId: 'vm-1' }] });
  });

  it('is selected by ASSISTANT_PROVIDER=claude with the platform-held key (no call is made)', () => {
    const p = assistantProviderFromEnv('claude', { ASSISTANT_ANTHROPIC_API_KEY: 'test-key-not-real' } as NodeJS.ProcessEnv);
    expect(p.name).toBe('claude:claude-sonnet-5-5');
    expect(p.paid).toBe(true);
  });
});
