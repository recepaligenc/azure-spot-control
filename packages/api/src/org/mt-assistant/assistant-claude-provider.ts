import Anthropic from '@anthropic-ai/sdk';
import type { AssistantProvider, ProviderReply, ProviderRequest } from './assistant-provider';
import type { ToolCall } from './assistant-tools';

/**
 * The real AI provider for the Assistant (UI-P1-003 wave 8; owner decision SAGLAYICI=CLAUDE): Anthropic Claude through
 * the Messages API with a PLATFORM-held key. Planner-owned (live-external, paid call — global §1.17 2(b)).
 *
 * - The key comes ONLY from the config value passed in (`ASSISTANT_ANTHROPIC_API_KEY`). It is handed to the client
 *   explicitly; the SDK's own environment/profile lookup is never used (the same no-ambient-credential stance as R1).
 * - The provider is stateless and text-only, like the service's protocol: each call sends the redacted text history; a
 *   reply is either tool requests (data tools the SERVER then decides to run) or a final answer, optionally with
 *   proposed actions through the `propose_actions` pseudo-tool. Nothing the model returns is trusted here — the service
 *   validates every tool name, argument and action.
 * - No SDK retries (`maxRetries: 0`): the service retries once itself, inside its own deadline, so a slow provider can
 *   never multiply a paid call behind the budget's back.
 */

export const DEFAULT_ASSISTANT_MODEL = 'claude-sonnet-5-5';
const PROPOSE_ACTIONS = 'propose_actions';

export interface ClaudeProviderConfig {
  apiKey: string;
  model?: string;
  /** Tests inject a fake client; production builds the real one from `apiKey`. */
  client?: Pick<Anthropic, 'beta'>;
}

/** The model refused, ran out of tokens, or returned nothing usable — the service stores a failed answer. */
export class ProviderUnusableReplyError extends Error {
  constructor(readonly reason: string) {
    super(`provider reply unusable: ${reason}`);
    this.name = 'ProviderUnusableReplyError';
  }
}

const ACTIONS_TOOL: Anthropic.Beta.BetaTool = {
  name: PROPOSE_ACTIONS,
  description:
    'Propose up to 3 follow-up buttons with your final answer. Call it in the SAME reply as your answer text, only when an action clearly helps. The person still confirms every action; you cannot act.',
  input_schema: {
    type: 'object',
    properties: {
      actions: {
        type: 'array',
        maxItems: 3,
        items: {
          type: 'object',
          properties: {
            kind: { type: 'string', enum: ['wake', 'keep-awake', 'add-schedule', 'resize', 'open-create', 'open-page'] },
            vmId: { type: 'string', description: 'The machine id, for wake, keep-awake, add-schedule and resize.' },
            page: { type: 'string', description: 'The page to open, for open-page.' },
          },
          required: ['kind'],
          additionalProperties: false,
        },
      },
    },
    required: ['actions'],
    additionalProperties: false,
  },
};

export class ClaudeAssistantProvider implements AssistantProvider {
  readonly name: string;
  readonly paid = true;
  private readonly client: Pick<Anthropic, 'beta'>;
  private readonly model: string;

  constructor(cfg: ClaudeProviderConfig) {
    if (!cfg.client && !cfg.apiKey) throw new Error('ClaudeAssistantProvider needs an API key');
    this.model = cfg.model || DEFAULT_ASSISTANT_MODEL;
    this.name = `claude:${this.model}`;
    // Explicit key; authToken null so the SDK never falls back to ANTHROPIC_AUTH_TOKEN or a profile on disk.
    this.client = cfg.client ?? new Anthropic({ apiKey: cfg.apiKey, authToken: null, maxRetries: 0, timeout: 30_000 });
  }

  async complete(req: ProviderRequest): Promise<ProviderReply> {
    const tools: Anthropic.Beta.BetaTool[] = req.tools.map((t) => ({
      name: t.name,
      description: t.description,
      input_schema: t.needsMachine
        ? { type: 'object', properties: { vmId: { type: 'string', description: 'The machine id, or its exact name as the person wrote it; leave out in a chat about one machine.' } }, additionalProperties: false }
        : { type: 'object', properties: {}, additionalProperties: false },
    }));
    tools.push(ACTIONS_TOOL);
    const finalRound = req.tools.length === 0;
    const system = finalRound ? `${req.system}\nAnswer now from the records you have; no more records can be read.` : req.system;

    const msg = await this.client.beta.messages.create(
      {
        model: this.model,
        // Server-side refusal fallback (skill default for current models): a declined request is re-run on the
        // fallback model inside the same call; a whole-chain refusal still ends as `refusal` below.
        betas: ['server-side-fallback-2026-07-01'],
        fallbacks: 'default',
        max_tokens: req.maxOutputTokens,
        system,
        messages: req.messages.map((m) => ({ role: m.role, content: m.content })),
        tools,
        tool_choice: { type: 'auto' },
        output_config: { effort: 'low' },
      },
      { signal: req.signal },
    );

    if (msg.stop_reason === 'refusal') throw new ProviderUnusableReplyError('refusal');
    if (msg.stop_reason === 'max_tokens') throw new ProviderUnusableReplyError('max_tokens');

    const text = msg.content
      .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === 'text')
      .map((b) => b.text)
      .join('\n')
      .trim();
    const uses = msg.content.filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === 'tool_use');
    const dataCalls: ToolCall[] = uses.filter((u) => u.name !== PROPOSE_ACTIONS).map((u) => ({ name: u.name, args: u.input }));
    if (dataCalls.length && !finalRound) return { kind: 'tools', calls: dataCalls };

    const proposed = uses.find((u) => u.name === PROPOSE_ACTIONS)?.input as { actions?: unknown } | undefined;
    if (!text) throw new ProviderUnusableReplyError('empty answer');
    return { kind: 'answer', text, actions: proposed?.actions };
  }
}
