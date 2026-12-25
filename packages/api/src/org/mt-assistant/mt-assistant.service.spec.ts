import { BadRequestException, ForbiddenException, HttpException, HttpStatus } from '@nestjs/common';
import type { AssistantSettingsV1 } from '@idlezero/contracts';
import { ASSISTANT_SETTINGS_DEFAULTS } from '../../../../contracts/src/m-assistant';
import type { MtAuditService } from '../mt-audit/mt-audit.service';
import type { OrgStore } from '../org-store';
import type { OrgContext } from '../org.service';
import type { ProviderReply } from './assistant-provider';
import type { AssistantStore, MessageDoc, ThreadDoc } from './assistant-store';
import { RecordingAssistantProvider } from './assistant-stub.provider';
import type { AssistantReadPort } from './assistant-tools';
import { MtAssistantService } from './mt-assistant.service';

/**
 * UI-P1-003 W8 — the ask loop's guarantees, with an in-memory store: who may ask, the budget reserved before any
 * provider call (and given back when none was made), the current-role history filter, the fixed topic and the cap.
 */

class FakeStore {
  settings: AssistantSettingsV1 = { ...ASSISTANT_SETTINGS_DEFAULTS, enabled: true };
  threads = new Map<string, ThreadDoc>();
  messages: MessageDoc[] = [];
  usage = { reserved: 0, used: 0 };

  async getSettings() { return this.settings; }
  async putSettings(_o: string, s: AssistantSettingsV1) { this.settings = s; }
  async listThreads(_o: string, owner: string) { return [...this.threads.values()].filter((t) => t.ownerUserId === owner); }
  async getThread(_o: string, owner: string, id: string) { const t = this.threads.get(id); return t && t.ownerUserId === owner ? t : null; }
  async insertThread(t: ThreadDoc) { this.threads.set(t._id, { ...t }); }
  async renameThread() { return false; }
  async deleteThread() { return false; }
  async reserveSeq(_o: string, owner: string, id: string, count: number) {
    const t = this.threads.get(id);
    if (!t || t.ownerUserId !== owner) return null;
    const seq = t.nextSeq;
    t.nextSeq += count;
    return seq;
  }
  async insertMessages(_o: string, docs: MessageDoc[]) { this.messages.push(...docs); }
  async listMessages(_o: string, owner: string, threadId: string) {
    return this.messages.filter((m) => m.threadId === threadId && m.ownerUserId === owner).sort((a, b) => a.seq - b.seq);
  }
  async latestAnswers() { return []; }
  async reserveQuestion(_o: string, _m: string, limit: number) {
    if (limit <= 0 || this.usage.reserved >= limit) return false;
    this.usage.reserved++;
    return true;
  }
  async releaseQuestion() { if (this.usage.reserved > 0) this.usage.reserved--; }
  async markQuestionUsed() { this.usage.used++; }
  async usageOf() { return { ...this.usage }; }
}

const ctxOf = (role = 'org-admin', userId = 'u1'): OrgContext => ({ userId, orgId: 'org-a', role, subtreeIds: ['org-a'] });

const OWNER_ONLY_STATEMENT = 'Questions go to the owner\'s personal subscription.';
/** A provider with its own data-use statement that serves only `org-owner` (the ASSIST-F-004 bridge shape). */
class OwnerOnlyProvider extends RecordingAssistantProvider {
  readonly egressStatement = OWNER_ONLY_STATEMENT;
  allowsOrg(orgId: string): boolean { return orgId === 'org-owner'; }
}

function build(opts: { provider?: RecordingAssistantProvider; ensureProvisioned?: () => Promise<void>; port?: Partial<AssistantReadPort> } = {}) {
  const store = new FakeStore();
  const provider = opts.provider ?? new RecordingAssistantProvider();
  const audit = { append: jest.fn(async () => undefined) };
  const orgStore = { ensureProvisioned: jest.fn(opts.ensureProvisioned ?? (async () => undefined)) };
  const port = {
    findVm: jest.fn(async (_c: OrgContext, id: string) => (id === 'v1' ? { id: 'v1', name: 'box-one', priority: 'spot', powerState: 'deallocated' } : null)),
    read: jest.fn(async () => ({ ok: true })),
    serialLog: jest.fn(async () => null),
    ...opts.port,
  };
  const svc = new MtAssistantService(store as unknown as AssistantStore, orgStore as unknown as OrgStore, audit as unknown as MtAuditService, provider, port as AssistantReadPort);
  return { svc, store, provider, audit, orgStore, port };
}

function seedThread(store: FakeStore, owner = 'u1'): ThreadDoc {
  const now = new Date();
  const t: ThreadDoc = {
    _id: '0b6f2d4e-1c3a-4f5b-9d7e-8a1b2c3d4e5f', orgId: 'org-a', ownerUserId: owner, title: 'earlier', topic: { kind: 'page', page: 'overview' },
    topicLabel: null, createdAt: now, updatedAt: now, expiresAt: new Date(now.getTime() + 86_400_000), nextSeq: 2,
  };
  store.threads.set(t._id, t);
  store.messages.push(
    { _id: 'm0', orgId: 'org-a', threadId: t._id, ownerUserId: owner, seq: 0, author: 'user', text: 'show the org audit', at: now, expiresAt: t.expiresAt },
    {
      _id: 'm1', orgId: 'org-a', threadId: t._id, ownerUserId: owner, seq: 1, author: 'assistant', text: 'ADMIN-ONLY ANSWER: alice deleted box-9', at: now, expiresAt: t.expiresAt,
      roles: ['org-admin', 'auditor'], sources: [{ source: 'org-audit', target: null, status: 'read' }],
      toolResults: [{ source: 'org-audit', target: null, roles: ['org-admin', 'auditor'], text: 'AUDIT-RECORD-TEXT' }],
    },
  );
  return t;
}

describe('MtAssistantService.ask', () => {
  it('refuses with 403 while the assistant is turned off — no reservation, no provider call', async () => {
    const { svc, store, provider } = build();
    store.settings = { ...store.settings, enabled: false };
    await expect(svc.ask(ctxOf(), { text: 'hello' })).rejects.toBeInstanceOf(ForbiddenException);
    expect(provider.requests).toHaveLength(0);
    expect(store.usage).toEqual({ reserved: 0, used: 0 });
  });

  it('at the monthly limit answers 429 and makes NO provider call', async () => {
    const { svc, store, provider } = build();
    store.settings = { ...store.settings, monthlyQuestionLimit: 1 };
    store.usage.reserved = 1;
    const err = await svc.ask(ctxOf(), { text: 'hello' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpException);
    expect((err as HttpException).getStatus()).toBe(HttpStatus.TOO_MANY_REQUESTS);
    expect(provider.requests).toHaveLength(0);
    expect(store.usage).toEqual({ reserved: 1, used: 0 });
    expect(store.threads.size).toBe(0);
  });

  it('gives the reservation back when no provider call was made', async () => {
    const { svc, store, provider } = build({ ensureProvisioned: async () => { throw new Error('mongo down'); } });
    await expect(svc.ask(ctxOf(), { text: 'hello' })).rejects.toThrow('mongo down');
    expect(provider.requests).toHaveLength(0);
    expect(store.usage).toEqual({ reserved: 0, used: 0 });
  });

  it('counts a question whose provider call was made', async () => {
    const { svc, store, provider } = build();
    const res = await svc.ask(ctxOf(), { text: 'any notifications?' });
    expect(provider.requests.length).toBeGreaterThanOrEqual(1);
    expect(store.usage).toEqual({ reserved: 1, used: 1 });
    expect(res.usage).toMatchObject({ used: 1, limit: ASSISTANT_SETTINGS_DEFAULTS.monthlyQuestionLimit });
  });

  it('refuses another topic once the chat has its first question (400)', async () => {
    const { svc, store, provider } = build();
    const t = seedThread(store);
    await expect(svc.ask(ctxOf(), { threadId: t._id, topic: { kind: 'vm', vmId: 'v1' }, text: 'and this one?' })).rejects.toBeInstanceOf(BadRequestException);
    expect(provider.requests).toHaveLength(0);
    expect(store.usage).toEqual({ reserved: 0, used: 0 });
  });

  it('after a role downgrade, an earlier answer the role does not cover is neither shown nor re-sent', async () => {
    const { svc, store, provider } = build();
    const t = seedThread(store);
    const view = await svc.getThread(ctxOf('operator'), t._id);
    expect(view.hiddenCount).toBe(1);
    expect(view.messages.map((m) => m.text)).toEqual(['show the org audit']);
    expect(view.preview).toBeNull();

    await svc.ask(ctxOf('operator'), { threadId: t._id, text: 'any notifications since then?' });
    const sent = JSON.stringify(provider.requests);
    expect(sent).not.toContain('ADMIN-ONLY ANSWER');
    expect(sent).not.toContain('AUDIT-RECORD-TEXT');
    expect(provider.requests[0].messages.map((m) => m.content)).toContain('(an earlier answer is hidden because your role changed)');

    // the same history for the admin it was written for IS shown and re-sent
    const admin = build();
    seedThread(admin.store);
    expect((await admin.svc.getThread(ctxOf('org-admin'), t._id)).hiddenCount).toBe(0);
    await admin.svc.ask(ctxOf('org-admin'), { threadId: t._id, text: 'and now?' });
    expect(JSON.stringify(admin.provider.requests[0].messages)).toContain('ADMIN-ONLY ANSWER');
  });

  it('never reads more than 4 records per question, whatever the provider asks for', async () => {
    const many: ProviderReply = { kind: 'tools', calls: ['notifications', 'eviction-history', 'org-audit', 'cost-history', 'box-operations', 'vm-status'].map((name) => ({ name, args: { vmId: 'v1' } })) };
    const provider = new RecordingAssistantProvider(() => many); // never answers: keeps asking for tools
    const { svc, port } = build({ provider });
    const res = await svc.ask(ctxOf('org-admin'), { text: 'everything please' });
    expect(port.read).toHaveBeenCalledTimes(4);
    expect(res.answer.sources).toHaveLength(4);
    expect(provider.requests).toHaveLength(2);
    expect(provider.requests[1].tools).toEqual([]); // the round after the cap offers no tools: it must answer
    expect(res.answer.failed).toBe(true);
  });

  it('stores and audits only redacted text', async () => {
    const { svc, store, provider, audit } = build();
    const res = await svc.ask(ctxOf(), { text: 'my password=Hunter2Secret! — any notifications?' });
    const everything = JSON.stringify([provider.requests, store.messages, [...store.threads.values()], audit.append.mock.calls, res]);
    expect(everything).not.toContain('Hunter2Secret!');
    expect(res.question.text).toContain('password=[REDACTED]');
  });

  it('refuses an organisation the provider does not serve with 403 — no reservation, no provider call (ASSIST-F-004 A6)', async () => {
    const provider = new OwnerOnlyProvider();
    const { svc, store } = build({ provider });
    const reserve = jest.spyOn(store, 'reserveQuestion');
    const complete = jest.spyOn(provider, 'complete');
    await expect(svc.ask(ctxOf(), { text: 'any notifications?' })).rejects.toBeInstanceOf(ForbiddenException);
    expect(complete).not.toHaveBeenCalled();
    expect(reserve).not.toHaveBeenCalled();
    expect(store.usage).toEqual({ reserved: 0, used: 0 });
  });
});

describe('MtAssistantService.ask — machine list (ASSIST-F-005)', () => {
  it('reads the machine list for a fleet question when the source is on (L1)', async () => {
    const provider = new RecordingAssistantProvider((_req, i) => (i === 0 ? { kind: 'tools', calls: [{ name: 'vm-list', args: {} }] } : { kind: 'answer', text: 'box-one is running.', actions: [] }));
    const { svc, port } = build({ provider });
    const res = await svc.ask(ctxOf('viewer'), { text: 'which machines are running now?' });
    expect(provider.requests[0].tools.map((t) => t.name)).toContain('vm-list');
    expect(port.read).toHaveBeenCalledWith(expect.objectContaining({ orgId: 'org-a', role: 'viewer' }), 'vm-list', null, expect.anything());
    expect(res.answer.sources).toEqual([{ source: 'vm-list', target: null, status: 'read' }]);
  });

  it('names a turned-off source to the model and does not offer it as a tool (L3)', async () => {
    const provider = new RecordingAssistantProvider(() => ({ kind: 'answer', text: 'The machine list is turned off.', actions: [] }));
    const { svc, store } = build({ provider });
    store.settings = { ...store.settings, sources: store.settings.sources.filter((s) => s !== 'vm-list') };
    await svc.ask(ctxOf('org-admin'), { text: 'which machines are running now?' });
    const first = provider.requests[0];
    expect(first.tools.map((t) => t.name)).not.toContain('vm-list');
    expect(first.messages[first.messages.length - 1].content).toContain("Turned off by the organisation's admin in Settings → Assistant: Machine list.");
  });
});

describe('MtAssistantService.status', () => {
  it('shows the bound provider\'s own data-use statement when it has one (ASSIST-F-004 A10)', async () => {
    const { svc } = build({ provider: new OwnerOnlyProvider() });
    const res = await svc.status(ctxOf());
    expect(res.egressStatement).toBe(OWNER_ONLY_STATEMENT);
  });
});
