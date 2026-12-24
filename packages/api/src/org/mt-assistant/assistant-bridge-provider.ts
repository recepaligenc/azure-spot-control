import { ASSISTANT_ACTION_KINDS_FOR_PROVIDER, ProviderUnavailableError, type AssistantProvider, type ProviderReply, type ProviderRequest } from './assistant-provider';
import { ProviderUnusableReplyError } from './assistant-claude-provider';
import type { ToolCall } from './assistant-tools';

/**
 * ASSIST-F-004 — the Assistant through the owner's PERSONAL Claude subscription, via the locked-down `assistant-bridge`
 * container (design/ui-redesign-2026-12/ASSIST-F-004-PLAN.md). Planner-owned (live-external call + the owner-only fence,
 * global §1.17 2(b)).
 *
 * - The bridge runs the Claude Code CLI with every tool off; tool requests therefore travel as STRUCTURED OUTPUT: the
 *   reply schema is `{kind:'tools', calls}` or `{kind:'answer', text, actions?}` (answer-only on the final round).
 * - Everything returned stays untrusted exactly as with the API provider: the service runs tool names/arguments through
 *   `runTool`, actions through `validateActions`, text through `redactForEgress`.
 * - The owner-only fence: `allowsOrg` admits only the configured organisations; the service refuses every other
 *   organisation before any budget reservation or call (a personal subscription is for the subscriber's own use).
 * - The data-use notice is this provider's own: training use follows the owner's account setting, confirmed off on a
 *   recorded date (plan §2.3a).
 */

export interface BridgeProviderConfig {
  url: string;
  token: string;
  model: string;
  orgIds: readonly string[];
  /** YYYY-MM-DD the owner confirmed "Help improve Claude" OFF. */
  privacyConfirmedOn: string;
  /** Tests inject a fake. */
  fetchImpl?: typeof fetch;
}

const CALL_TIMEOUT_MS = 30_000;
/** The bridge's own service-credential header (not an Authorization header: that spelling is reserved for the ARM token sink). */
export const ASSISTANT_BRIDGE_TOKEN_HEADER = 'x-assistant-bridge-token';

export class ClaudeBridgeAssistantProvider implements AssistantProvider {
  readonly name: string;
  readonly paid = false;
  readonly egressStatement: string;
  private readonly orgs: ReadonlySet<string>;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly cfg: BridgeProviderConfig) {
    if (!cfg.url || !cfg.token || !cfg.orgIds.length || !/^\d{4}-\d{2}-\d{2}$/.test(cfg.privacyConfirmedOn)) {
      throw new Error('ClaudeBridgeAssistantProvider needs a url, a token, at least one organisation and the privacy confirmation date');
    }
    this.name = `bridge:${cfg.model}`;
    this.orgs = new Set(cfg.orgIds);
    this.fetchImpl = cfg.fetchImpl ?? fetch;
    this.egressStatement =
      'When someone asks the assistant a question, the question, the earlier messages of that chat and the records it reads to answer ' +
      'are sent, after secrets are removed, to Anthropic through the platform owner\'s personal Claude subscription. Whether Anthropic ' +
      `may use them for training follows that account's privacy setting, which the owner confirmed is OFF on ${cfg.privacyConfirmedOn}. ` +
      'Chats are private to the person who started them and are deleted after the retention period.';
  }

  allowsOrg(orgId: string): boolean {
    return this.orgs.has(orgId);
  }

  async complete(req: ProviderRequest): Promise<ProviderReply> {
    const finalRound = req.tools.length === 0;
    const body = {
      model: this.cfg.model,
      system: bridgeSystem(req, finalRound),
      prompt: bridgeTranscript(req),
      schema: replySchema(req.tools.map((t) => t.name), finalRound),
    };
    const res = await this.fetchImpl(`${this.cfg.url.replace(/\/+$/, '')}/v1/complete`, {
      method: 'POST',
      headers: { [ASSISTANT_BRIDGE_TOKEN_HEADER]: this.cfg.token, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.any([req.signal, AbortSignal.timeout(CALL_TIMEOUT_MS)]),
    });
    const out = (await res.json().catch(() => null)) as { ok?: boolean; output?: unknown; category?: string } | null;
    if (!res.ok || !out?.ok) {
      const cat = typeof out?.category === 'string' ? out.category.slice(0, 40) : `http-${res.status}`;
      if (cat === 'auth') throw new ProviderUnavailableError('the assistant\'s Claude sign-in has expired or was refused — an operator must renew it');
      if (cat === 'limit') throw new ProviderUnavailableError('the assistant\'s Claude subscription has reached its usage limit — try again later');
      if (cat === 'unauthorized' || cat === 'unconfigured') throw new ProviderUnavailableError('the assistant bridge is not set up correctly — an operator must check it');
      throw new ProviderUnusableReplyError(`bridge ${cat}`);
    }
    return mapReply(out.output, finalRound);
  }
}

/** The system prompt plus the reply contract (the CLI has no tool-use channel). */
export function bridgeSystem(req: ProviderRequest, finalRound: boolean): string {
  const lines = [req.system, ''];
  if (finalRound) {
    lines.push('Answer now from the records you have; no more records can be read. Reply with kind "answer".');
  } else {
    lines.push('You may ask the server to read records before answering. To do that, reply with kind "tools" and the reads you need:');
    for (const t of req.tools) lines.push(`- ${t.name}: ${t.description}${t.needsMachine ? ' (pass vmId: the machine id, or its exact name as the person wrote it; leave it out in a chat about one machine)' : ''}`);
    lines.push('The server decides whether to run each read and sends the results back. When you can answer, reply with kind "answer".');
  }
  lines.push('With an answer you may propose up to 3 follow-up buttons in "actions" (kinds: ' + ASSISTANT_ACTION_KINDS_FOR_PROVIDER.join(', ') + '); the person confirms every action and you cannot act.');
  return lines.join('\n');
}

/** The redacted history as one prompt (the CLI takes a single prompt per run). */
export function bridgeTranscript(req: ProviderRequest): string {
  return req.messages.map((m) => `<${m.role}>\n${m.content}\n</${m.role}>`).join('\n\n');
}

export function replySchema(toolNames: readonly string[], finalRound: boolean): Record<string, unknown> {
  const action = {
    type: 'object',
    properties: {
      kind: { type: 'string', enum: [...ASSISTANT_ACTION_KINDS_FOR_PROVIDER] },
      vmId: { type: 'string' },
      page: { type: 'string' },
    },
    required: ['kind'],
    additionalProperties: false,
  };
  const props: Record<string, unknown> = {
    kind: { type: 'string', enum: finalRound || toolNames.length === 0 ? ['answer'] : ['tools', 'answer'] },
    text: { type: 'string' },
    actions: { type: 'array', maxItems: 3, items: action },
  };
  if (!finalRound && toolNames.length) {
    props.calls = {
      type: 'array',
      maxItems: 4,
      items: { type: 'object', properties: { name: { type: 'string', enum: [...toolNames] }, vmId: { type: 'string' } }, required: ['name'], additionalProperties: false },
    };
  }
  return { type: 'object', properties: props, required: ['kind'], additionalProperties: false };
}

/** Structured output → the seam's reply. Shape-checks only; the service validates content. */
export function mapReply(output: unknown, finalRound: boolean): ProviderReply {
  if (!output || typeof output !== 'object') throw new ProviderUnusableReplyError('bridge reply not an object');
  const o = output as { kind?: unknown; calls?: unknown; text?: unknown; actions?: unknown };
  if (o.kind === 'tools' && !finalRound && Array.isArray(o.calls) && o.calls.length) {
    const calls: ToolCall[] = o.calls.map((c) => {
      const cc = (c ?? {}) as { name?: unknown; vmId?: unknown };
      return { name: cc.name, args: cc.vmId === undefined ? {} : { vmId: cc.vmId } };
    });
    return { kind: 'tools', calls };
  }
  const text = typeof o.text === 'string' ? o.text.trim() : '';
  if (!text) throw new ProviderUnusableReplyError('empty answer');
  return { kind: 'answer', text, actions: o.actions };
}
