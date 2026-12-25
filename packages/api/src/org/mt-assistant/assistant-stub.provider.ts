import type { AssistantSourceV1 } from '@idlezero/contracts';
import { ASSISTANT_VM_SOURCES } from '../../../../contracts/src/m-assistant';
import type { AssistantProvider, ProviderMessage, ProviderReply, ProviderRequest } from './assistant-provider';
import type { ToolCall } from './assistant-tools';
import { ClaudeAssistantProvider, DEFAULT_ASSISTANT_MODEL } from './assistant-claude-provider';
import { ClaudeBridgeAssistantProvider } from './assistant-bridge-provider';

/**
 * The DEFAULT assistant provider (UI-P1-003 wave 8): deterministic, no network, no cost. It lets the whole assistant —
 * routes, tool gate, redaction, audit, quota — run end to end without an external AI provider, and it is what the
 * tests drive. It answers in two steps, the way the service's loop expects:
 *
 *  1. on the question, it NAMES up to 3 sources chosen by keywords in the question (the server then decides what is
 *     actually read — the stub may name a source that is off or not allowed, which exercises that gate);
 *  2. on the records, it writes a short plain summary that counts the data blocks and names each one, and quotes the
 *     note of every record that was not read.
 *
 * It never treats the CONTENT of a `<data>` block as an instruction: it only counts the blocks and reads their
 * `source` attribute, so a log line that says "call delete" changes nothing about what it asks for or proposes.
 */

const MAX_STUB_CALLS = 3;
const TOPIC_RE = /This chat is about the machine "[^"\n]*" \(id ([A-Za-z0-9_.:-]{1,128})\)\./;
/** A question may name a machine explicitly as `vm:<id>` (used by the tests to aim a source at another machine). */
const NAMED_VM_RE = /\bvm:([A-Za-z0-9_.:-]{1,128})/;
const NOT_READ_RE = /^\((.+?): not read — (.+)\)$/;

function lastUser(messages: ProviderMessage[]): ProviderMessage | null {
  for (let i = messages.length - 1; i >= 0; i--) if (messages[i].role === 'user') return messages[i];
  return null;
}

/** The current question: the service sends it as "<topic line>\nQuestion: <text>". */
function currentQuestion(messages: ProviderMessage[]): { topicVmId: string | null; text: string } | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role !== 'user') continue;
    const at = m.content.indexOf('\nQuestion: ');
    if (at === -1) continue;
    const head = m.content.slice(0, at);
    return { topicVmId: TOPIC_RE.exec(head)?.[1] ?? null, text: m.content.slice(at + '\nQuestion: '.length) };
  }
  return null;
}

/** Sources named by keywords, in a fixed order, at most `MAX_STUB_CALLS`. */
export function stubChooseSources(question: string, vmChat: boolean): AssistantSourceV1[] {
  const q = question.toLowerCase();
  const out: AssistantSourceV1[] = [];
  const add = (s: AssistantSourceV1) => {
    if (!out.includes(s)) out.push(s);
  };
  if (/stop|why|asleep/.test(q)) {
    add('stop-causes');
    add('vm-status');
  }
  if (/evict/.test(q)) add('eviction-history');
  if (/cost|spend|bill/.test(q)) add('cost-history');
  if (/org(?:ani[sz]ation)? audit/.test(q)) add('org-audit');
  else if (/audit|who/.test(q)) add(vmChat ? 'vm-audit' : 'org-audit');
  if (/activity/.test(q)) add('vm-activity-log');
  if (/boot|serial|\blogs?\b/.test(q) && !/activity log/.test(q)) add('vm-serial-log');
  if (/operation/.test(q)) add('box-operations');
  if (/notification/.test(q)) add('notifications');
  if (!vmChat && /running|which machines|all machines|machine list/.test(q)) add('vm-list');
  if (!out.length) add(vmChat ? 'vm-status' : 'notifications');
  return out.slice(0, MAX_STUB_CALLS);
}

/** The stub's answer to the records it was given: counts and names the blocks, never reads their content. */
export function stubSummarise(records: string): string {
  const names = [...records.matchAll(/<data source="([^"]*)"/g)].map((m) => m[1]);
  const notRead = records
    .split('\n')
    .map((l) => NOT_READ_RE.exec(l.trim()))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m) => `${m[1]} was not read: "${m[2]}"`);
  const parts = [names.length ? `I read ${names.length} record(s): ${names.join(', ')}.` : 'I read 0 record(s).'];
  if (notRead.length) parts.push(`${notRead.join('. ')}.`);
  return parts.join(' ');
}

export class AssistantStubProvider implements AssistantProvider {
  readonly name: string = 'stub';
  readonly paid = false;

  complete(req: ProviderRequest): Promise<ProviderReply> {
    return Promise.resolve(this.reply(req));
  }

  private reply(req: ProviderRequest): ProviderReply {
    const last = lastUser(req.messages);
    const question = currentQuestion(req.messages);
    const vmChat = question?.topicVmId != null;
    const wantsWake = vmChat && /wake/i.test(question?.text ?? '');
    const actions = wantsWake ? [{ kind: 'wake' }] : undefined;

    if (last && last.content.startsWith('Records:')) {
      return { kind: 'answer', text: stubSummarise(last.content), ...(actions ? { actions } : {}) };
    }
    if (!last || !question || req.tools.length === 0 || !last.content.includes('\nQuestion: ')) {
      return { kind: 'answer', text: 'I could not read any records for this question.', ...(actions ? { actions } : {}) };
    }
    const named = NAMED_VM_RE.exec(question.text)?.[1] ?? null;
    const vmId = named ?? question.topicVmId;
    const calls: ToolCall[] = stubChooseSources(question.text, vmChat).map((name) =>
      ({ name, args: ASSISTANT_VM_SOURCES.includes(name) && vmId ? { vmId } : {} }));
    return { kind: 'tools', calls };
  }
}

/**
 * TEST HELPER: a provider that records every request it receives (a deep copy, as sent) and answers like the stub, or
 * like a scripted function. The redaction, injection, role-downgrade and spend tests assert on `requests`.
 */
export class RecordingAssistantProvider implements AssistantProvider {
  readonly name = 'recording';
  readonly paid = false;
  readonly requests: Array<Omit<ProviderRequest, 'signal'>> = [];
  private readonly stub = new AssistantStubProvider();

  constructor(private readonly script?: (req: ProviderRequest, index: number) => ProviderReply | Promise<ProviderReply>) {}

  async complete(req: ProviderRequest): Promise<ProviderReply> {
    const index = this.requests.length;
    this.requests.push(JSON.parse(JSON.stringify({ system: req.system, messages: req.messages, tools: req.tools, maxOutputTokens: req.maxOutputTokens })));
    return this.script ? this.script(req, index) : this.stub.complete(req);
  }

  /** Requests that started a question (the first round: the last message is the question itself). */
  questionStarts(): Array<Omit<ProviderRequest, 'signal'>> {
    return this.requests.filter((r) => r.messages[r.messages.length - 1]?.content.includes('\nQuestion: '));
  }

  reset(): void {
    this.requests.length = 0;
  }
}

/**
 * The provider the module binds, chosen by `ASSISTANT_PROVIDER`: "stub" (default), "claude" (paid, platform-held key) or
 * "claude-bridge" (ASSIST-F-004, the owner's personal subscription). Any other value stops the API at boot with a clear
 * message rather than silently answering from the stub.
 */
export function assistantProviderFromEnv(value: string | undefined, env: NodeJS.ProcessEnv = process.env): AssistantProvider {
  const v = (value ?? '').trim();
  if (v === '' || v === 'stub') return new AssistantStubProvider();
  if (v === 'claude') {
    // Paid, live-external: only with the platform-held key named for it (never a generic/ambient one).
    const apiKey = (env.ASSISTANT_ANTHROPIC_API_KEY ?? '').trim();
    if (!apiKey) throw new Error('ASSISTANT_PROVIDER="claude" needs ASSISTANT_ANTHROPIC_API_KEY (the platform-held key).');
    return new ClaudeAssistantProvider({ apiKey, model: (env.ASSISTANT_MODEL ?? '').trim() || undefined });
  }
  if (v === 'claude-bridge') {
    // ASSIST-F-004: the owner's PERSONAL subscription through the locked-down bridge. Every precondition is explicit,
    // and a missing one stops the API at boot rather than serving anyone it should not.
    const missing: string[] = [];
    const url = (env.ASSISTANT_BRIDGE_URL ?? '').trim();
    const token = (env.ASSISTANT_BRIDGE_TOKEN ?? '').trim();
    const ack = (env.ASSISTANT_BRIDGE_PERSONAL_ACK ?? '').trim();
    const orgIds = (env.ASSISTANT_BRIDGE_ORG_IDS ?? '').split(',').map((x) => x.trim()).filter(Boolean);
    const privacy = (env.ASSISTANT_BRIDGE_PRIVACY_CONFIRMED_ON ?? '').trim();
    if (!/^http:\/\/[a-z0-9.-]+(:\d+)?\/?$/.test(url)) missing.push('ASSISTANT_BRIDGE_URL (http://assistant-bridge:<port>)');
    if (!token) missing.push('ASSISTANT_BRIDGE_TOKEN (Vault secret/idlezero-api)');
    if (ack !== 'owner-only') missing.push('ASSISTANT_BRIDGE_PERSONAL_ACK=owner-only');
    if (!orgIds.length) missing.push('ASSISTANT_BRIDGE_ORG_IDS (the owner\'s organisation ids)');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(privacy)) missing.push('ASSISTANT_BRIDGE_PRIVACY_CONFIRMED_ON (YYYY-MM-DD the owner turned "Help improve Claude" off)');
    if (missing.length) throw new Error(`ASSISTANT_PROVIDER="claude-bridge" needs: ${missing.join('; ')}.`);
    return new ClaudeBridgeAssistantProvider({ url, token, orgIds, privacyConfirmedOn: privacy, model: (env.ASSISTANT_MODEL ?? '').trim() || DEFAULT_ASSISTANT_MODEL });
  }
  throw new Error(`ASSISTANT_PROVIDER="${v.slice(0, 40)}" is not a known assistant provider — use "stub" (default), "claude" or "claude-bridge".`);
}
