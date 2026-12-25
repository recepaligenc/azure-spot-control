import { beforeEach, describe, expect, it } from 'vitest';
import type { AssistantAskResponseV1, AssistantSettingsV1, AssistantStatusV1, AssistantThreadSummaryV1, AssistantThreadV1 } from '@idlezero/contracts';
import { handle, resetMockState, setRole, setScenario } from '@idlezero/web-mock';

// The mock layer's Assistant routes (UI-P1-003 wave 8, web-mock assistant.ts): the shapes the screens read, the refusals
// the real API gives (403 off, 429 at the limit, 404 foreign chat/machine, 400 bad input), per-person threads and the
// role rule ("not read: your role does not see this").

const status = () => handle('GET', '/mt/assistant/status', undefined).body as AssistantStatusV1;
const threads = () => handle('GET', '/mt/assistant/threads', undefined).body as AssistantThreadSummaryV1[];
const ask = (body: unknown) => handle('POST', '/mt/assistant/ask', body);

beforeEach(() => {
  resetMockState();
  setScenario('healthy');
  setRole('admin');
});

describe('mock assistant — status and settings', () => {
  it('is ON by default with this month’s usage and the egress statement', () => {
    const s = status();
    expect(s.enabled).toBe(true);
    expect(s.usage).toEqual({ month: new Date().toISOString().slice(0, 7), used: 38, limit: 200 });
    expect(s.egressStatement).toMatch(/sent to the AI provider/);
  });

  it('settings are org-admin: GET and a valid PUT for the admin, 403 for an operator, 400 for bad values', () => {
    const current = handle('GET', '/mt/assistant/settings', undefined);
    expect(current.status).toBe(200);
    const next: AssistantSettingsV1 = { ...(current.body as AssistantSettingsV1), sources: ['vm-status', 'notifications'], monthlyQuestionLimit: 50, retentionDays: 30 };
    expect(handle('PUT', '/mt/assistant/settings', next)).toEqual({ status: 200, body: next });
    expect(status().usage.limit).toBe(50);
    expect(handle('PUT', '/mt/assistant/settings', { ...next, retentionDays: 0 }).status).toBe(400);
    expect(handle('PUT', '/mt/assistant/settings', { ...next, retentionDays: 91 }).status).toBe(400);
    expect(handle('PUT', '/mt/assistant/settings', { ...next, sources: ['vm-status', 'not-a-source'] }).status).toBe(400);
    expect(handle('PUT', '/mt/assistant/settings', { ...next, monthlyQuestionLimit: 1.5 }).status).toBe(400);
    setRole('operator');
    expect(handle('GET', '/mt/assistant/settings', undefined).status).toBe(403);
    expect(handle('PUT', '/mt/assistant/settings', next).status).toBe(403);
  });

  it("'assistant-off' reports it off and refuses a question 403; the admin can still turn it on there", () => {
    setScenario('assistant-off');
    expect(status().enabled).toBe(false);
    expect(ask({ text: 'Hello?' }).status).toBe(403);
    const s = handle('GET', '/mt/assistant/settings', undefined).body as AssistantSettingsV1;
    expect(handle('PUT', '/mt/assistant/settings', { ...s, enabled: true }).status).toBe(200);
    expect(ask({ text: 'Hello?' }).status).toBe(200);
  });

  it("'assistant-limit' has the month used up: 429 with the limit sentence, and nothing is counted", () => {
    setScenario('assistant-limit');
    expect(status().usage).toMatchObject({ used: 200, limit: 200 });
    const r = ask({ text: 'Hello?' });
    expect(r.status).toBe(429);
    expect((r.body as { message: string }).message).toMatch(/question limit is reached \(200 of 200\)/);
    expect(status().usage.used).toBe(200);
  });
});

describe('mock assistant — threads', () => {
  it('seeds three chats per person, newest first, each with its topic', () => {
    const list = threads();
    expect(list.map((t) => t.title)).toEqual(['Why did spot-blocked not start?', 'Why did the cost go up this month?', 'Which machine should I use for my project?']);
    expect(list[0]).toMatchObject({ topic: { kind: 'vm', vmId: 'vm3' }, topicLabel: 'spot-blocked' });
    expect(list[1]).toMatchObject({ topic: { kind: 'page', page: 'cost' }, topicLabel: null });
  });

  it('an answer whose records the role may not see is hidden, and so is its preview (current-role filter)', () => {
    setRole('operator');
    const cost = threads().find((t) => t.title === 'Why did the cost go up this month?')!;
    expect(cost.preview).toBeNull();
    const t = handle('GET', `/mt/assistant/threads/${cost.id}`, undefined).body as AssistantThreadV1;
    expect(t.hiddenCount).toBe(1);
    expect(t.messages.map((m) => m.author)).toEqual(['user']);
  });

  it('chats are private to the person: another role’s chat id is 404 for read, rename, delete and a follow-up', () => {
    const adminChat = threads()[0].id;
    setRole('operator');
    expect(handle('GET', `/mt/assistant/threads/${adminChat}`, undefined).status).toBe(404);
    expect(handle('PATCH', `/mt/assistant/threads/${adminChat}`, { title: 'x' }).status).toBe(404);
    expect(handle('DELETE', `/mt/assistant/threads/${adminChat}`, undefined).status).toBe(404);
    expect(ask({ threadId: adminChat, text: 'and now?' }).status).toBe(404);
  });

  it('rename (1–120 characters) and delete', () => {
    const id = threads()[0].id;
    expect(handle('PATCH', `/mt/assistant/threads/${id}`, { title: '  Price limit ' }).body).toMatchObject({ id, title: 'Price limit' });
    expect(handle('PATCH', `/mt/assistant/threads/${id}`, { title: '   ' }).status).toBe(400);
    expect(handle('PATCH', `/mt/assistant/threads/${id}`, { title: 'x'.repeat(121) }).status).toBe(400);
    expect(handle('DELETE', `/mt/assistant/threads/${id}`, undefined).status).toBe(204);
    expect(threads().map((t) => t.id)).not.toContain(id);
  });
});

describe('mock assistant — ask', () => {
  it('a first question about a machine starts a chat, names the records it read, proposes a button, and counts one question', () => {
    const r = ask({ topic: { kind: 'vm', vmId: 'vm2' }, text: 'Why is it asleep?' });
    expect(r.status).toBe(200);
    const res = r.body as AssistantAskResponseV1;
    expect(res.thread).toMatchObject({ title: 'Why is it asleep?', topic: { kind: 'vm', vmId: 'vm2' }, topicLabel: 'spot-recovering' });
    expect(res.question).toMatchObject({ author: 'user', text: 'Why is it asleep?' });
    expect(res.answer.author).toBe('assistant');
    expect(res.answer.sources?.map((s) => [s.source, s.target, s.status])).toEqual([
      ['vm-status', 'spot-recovering', 'read'], ['stop-causes', 'spot-recovering', 'read'], ['eviction-history', 'spot-recovering', 'read'],
    ]);
    expect(res.answer.actions?.[0]).toMatchObject({ kind: 'wake', vmId: 'vm2' });
    expect(res.usage.used).toBe(39);
    expect(threads()[0].id).toBe(res.thread.id); // listed first at once
    // a follow-up joins the same chat; its topic is fixed
    expect(ask({ threadId: res.thread.id, text: 'And the cost?' }).status).toBe(200);
    expect(ask({ threadId: res.thread.id, topic: { kind: 'page', page: 'cost' }, text: 'x' }).status).toBe(400);
    expect((handle('GET', `/mt/assistant/threads/${res.thread.id}`, undefined).body as AssistantThreadV1).messages).toHaveLength(4);
  });

  it('an operator asking about the organisation audit gets "not read: your role does not see this" and no audit read', () => {
    setRole('operator');
    const res = ask({ text: 'Who changed the settings?' }).body as AssistantAskResponseV1;
    expect(res.answer.sources).toContainEqual({ source: 'org-audit', target: null, status: 'not-read-role', note: 'your role does not see this' });
    expect(res.answer.text).toMatch(/your role does not see it/);
    setRole('admin');
    const admin = ask({ text: 'Who changed the settings?' }).body as AssistantAskResponseV1;
    expect(admin.answer.sources).toContainEqual({ source: 'org-audit', target: null, status: 'read' });
  });

  it('a source turned off in the settings is listed as not read', () => {
    const s = handle('GET', '/mt/assistant/settings', undefined).body as AssistantSettingsV1;
    handle('PUT', '/mt/assistant/settings', { ...s, sources: s.sources.filter((x) => x !== 'notifications') });
    const res = ask({ text: 'What happened today?' }).body as AssistantAskResponseV1;
    expect(res.answer.sources).toContainEqual({ source: 'notifications', target: null, status: 'not-read-off', note: 'turned off in Assistant settings' });
  });

  it('refuses bad input 400 and an unknown machine 404', () => {
    expect(ask({ text: '   ' }).status).toBe(400);
    expect(ask({ text: 'x'.repeat(2001) }).status).toBe(400);
    expect(ask({ topic: { kind: 'page', page: 'nowhere' }, text: 'hi' }).status).toBe(400);
    expect(ask({ topic: { kind: 'vm', vmId: 'vm-of-another-org' }, text: 'hi' }).status).toBe(404);
    expect(status().usage.used).toBe(38); // nothing refused was counted
  });
});
