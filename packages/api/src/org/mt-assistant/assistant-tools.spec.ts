import { ForbiddenException } from '@nestjs/common';
import type { AssistantSettingsV1, AssistantTopicV1 } from '@idlezero/contracts';
import { ASSISTANT_SETTINGS_DEFAULTS } from '../../../../contracts/src/m-assistant';
import type { OrgContext } from '../org.service';
import { SOURCE_ROLES, runTool, validateActions, type AssistantReadPort, type AssistantVmRef, type ToolScope } from './assistant-tools';

/** UI-P1-003 W8 — the server decides which tools run, not the model (Codex B2). */

const ctxOf = (role: string): OrgContext => ({ userId: 'u1', orgId: 'org-a', role, subtreeIds: ['org-a'] });
const VMS: Record<string, AssistantVmRef> = {
  v1: { id: 'v1', name: 'box-one', priority: 'spot', powerState: 'deallocated' },
  v2: { id: 'v2', name: 'box-two', priority: 'spot', powerState: 'running' },
  od: { id: 'od', name: 'box-od', priority: 'on-demand', powerState: 'running' },
};

function portOf(over: Partial<AssistantReadPort> = {}) {
  const port = {
    findVm: jest.fn(async (_ctx: OrgContext, id: string) => VMS[id] ?? null), // anything else is another org's / absent
    read: jest.fn(async () => ({ ok: true, note: 'connection AccountKey=Zm9vYmFyYmF6cXV4 used' })),
    serialLog: jest.fn(async () => 'error: boot failed\nerror: bad password=abc123x'),
    ...over,
  };
  return port;
}

function scopeOf(role: string, topic: AssistantTopicV1 | null, port: AssistantReadPort, settings: AssistantSettingsV1 = ASSISTANT_SETTINGS_DEFAULTS): ToolScope {
  return { ctx: ctxOf(role), topic, settings, port, signal: new AbortController().signal };
}

describe('runTool', () => {
  it('refuses a source the role does not see — "your role does not see this" — without reading it', async () => {
    const port = portOf();
    const out = await runTool(scopeOf('operator', null, port), { name: 'org-audit', args: {} });
    expect(out!.read).toEqual({ source: 'org-audit', target: null, status: 'not-read-role', note: 'your role does not see this' });
    expect(out!.stored).toBeNull();
    expect(port.read).not.toHaveBeenCalled();
  });

  it('refuses another machine in a machine chat, before looking it up', async () => {
    const port = portOf();
    const out = await runTool(scopeOf('org-admin', { kind: 'vm', vmId: 'v1' }, port), { name: 'vm-status', args: { vmId: 'v2' } });
    expect(out!.read.status).toBe('not-read-role');
    expect(out!.read.note).toBe('this chat is about another machine');
    expect(port.findVm).not.toHaveBeenCalled();
    expect(port.read).not.toHaveBeenCalled();
  });

  it('answers not-found for a machine id outside the organisation (never reads it)', async () => {
    const port = portOf();
    const out = await runTool(scopeOf('org-admin', null, port), { name: 'vm-audit', args: { vmId: 'org-b-machine' } });
    expect(out!.read).toEqual({ source: 'vm-audit', target: null, status: 'not-found', note: 'no such machine in your organisation' });
    expect(port.findVm).toHaveBeenCalledWith(expect.objectContaining({ orgId: 'org-a' }), 'org-b-machine');
    expect(port.read).not.toHaveBeenCalled();
  });

  it('refuses a malformed machine id without a lookup', async () => {
    const port = portOf();
    const out = await runTool(scopeOf('org-admin', null, port), { name: 'vm-status', args: { vmId: '../../etc' } });
    expect(out!.read.status).toBe('not-found');
    expect(port.findVm).not.toHaveBeenCalled();
  });

  it('answers not-read-off for a source turned off in Settings', async () => {
    const port = portOf();
    const settings = { ...ASSISTANT_SETTINGS_DEFAULTS, sources: ASSISTANT_SETTINGS_DEFAULTS.sources.filter((s) => s !== 'notifications') };
    const out = await runTool(scopeOf('viewer', null, port, settings), { name: 'notifications', args: {} });
    expect(out!.read.status).toBe('not-read-off');
    expect(port.read).not.toHaveBeenCalled();
  });

  it('ignores a name outside the catalogue (returns null: not a tool, nothing counted)', async () => {
    const port = portOf();
    for (const name of ['delete-vm', 'vm_status', 42, null, { toString: () => 'vm-status' }]) {
      expect(await runTool(scopeOf('org-admin', null, port), { name, args: {} })).toBeNull();
    }
    expect(port.read).not.toHaveBeenCalled();
    expect(port.findVm).not.toHaveBeenCalled();
  });

  it('reads an allowed source into a redacted data block that carries the source route roles', async () => {
    const port = portOf();
    const out = await runTool(scopeOf('operator', { kind: 'vm', vmId: 'v1' }, port), { name: 'vm-status', args: {} });
    expect(out!.read).toEqual({ source: 'vm-status', target: 'box-one', status: 'read' });
    expect(port.read).toHaveBeenCalledWith(expect.objectContaining({ role: 'operator' }), 'vm-status', 'v1', expect.anything());
    expect(out!.stored!.roles).toEqual(SOURCE_ROLES['vm-status']);
    expect(out!.block.startsWith('<data source="vm-status" target="box-one">')).toBe(true);
    expect(out!.block).not.toContain('Zm9vYmFyYmF6cXV4');
    expect(out!.stored!.text).not.toContain('Zm9vYmFyYmF6cXV4');
    expect(out!.redactions).toBeGreaterThanOrEqual(1);
  });

  it('reduces the serial log to error lines and says how many were withheld', async () => {
    const port = portOf();
    const out = await runTool(scopeOf('operator', { kind: 'vm', vmId: 'v1' }, port), { name: 'vm-serial-log', args: {} });
    expect(out!.read).toEqual({ source: 'vm-serial-log', target: 'box-one', status: 'read', note: '1 line(s) withheld: could not be cleaned with confidence' });
    expect(out!.stored!.text).toBe('error: boot failed');
    expect(out!.block).not.toContain('abc123x');
  });

  it('a service 403 reads as "your role does not see this"; any other failure as "the read failed"', async () => {
    const denied = await runTool(scopeOf('org-admin', null, portOf({ read: jest.fn(async () => { throw new ForbiddenException(); }) })), { name: 'org-audit', args: {} });
    expect(denied!.read.status).toBe('not-read-role');
    const broken = await runTool(scopeOf('org-admin', null, portOf({ read: jest.fn(async () => { throw new Error('mongo down'); }) })), { name: 'org-audit', args: {} });
    expect(broken!.read).toEqual({ source: 'org-audit', target: null, status: 'failed', note: 'the read failed' });
  });
});

describe('validateActions', () => {
  it('drops actions the role cannot open; keeps pages the role sees', async () => {
    const port = portOf();
    const out = await validateActions({ ctx: ctxOf('viewer'), topic: { kind: 'vm', vmId: 'v1' }, port }, [
      { kind: 'wake' }, { kind: 'resize' }, { kind: 'open-page', page: 'settings' }, { kind: 'open-page', page: 'overview' }, { kind: 'open-create' },
    ]);
    expect(out).toEqual([{ kind: 'open-page', page: 'overview', label: 'Open Overview' }]);
  });

  it('drops a foreign machine, and another machine in a machine chat', async () => {
    const port = portOf();
    expect(await validateActions({ ctx: ctxOf('operator'), topic: null, port }, [{ kind: 'wake', vmId: 'org-b-machine' }])).toEqual([]);
    expect(await validateActions({ ctx: ctxOf('operator'), topic: { kind: 'vm', vmId: 'v1' }, port }, [{ kind: 'wake', vmId: 'v2' }])).toEqual([]);
  });

  it('does not offer a schedule for a machine that is not spot', async () => {
    const port = portOf();
    const out = await validateActions({ ctx: ctxOf('operator'), topic: { kind: 'vm', vmId: 'od' }, port }, [{ kind: 'add-schedule' }, { kind: 'keep-awake' }]);
    expect(out).toEqual([{ kind: 'keep-awake', vmId: 'od', label: 'Keep box-od awake' }]);
  });

  it('writes its own labels, ignores unknown kinds, de-duplicates and keeps at most 3', async () => {
    const port = portOf();
    const out = await validateActions({ ctx: ctxOf('org-admin'), topic: { kind: 'vm', vmId: 'v1' }, port }, [
      { kind: 'wake', label: 'DELETE EVERYTHING' }, { kind: 'delete' }, { kind: 'wake' }, { kind: 'on-demand' },
      { kind: 'keep-awake' }, { kind: 'resize' }, { kind: 'add-schedule' },
    ]);
    expect(out).toEqual([
      { kind: 'wake', vmId: 'v1', label: 'Wake box-one' },
      { kind: 'keep-awake', vmId: 'v1', label: 'Keep box-one awake' },
      { kind: 'resize', vmId: 'v1', label: 'Change the size of box-one' },
    ]);
  });

  it('returns nothing for a non-array proposal', async () => {
    expect(await validateActions({ ctx: ctxOf('org-admin'), topic: null, port: portOf() }, { kind: 'wake' })).toEqual([]);
  });
});
