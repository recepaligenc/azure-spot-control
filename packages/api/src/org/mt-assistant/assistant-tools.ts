import { ASSISTANT_ACTIONS, ASSISTANT_LIVE_SOURCES, ASSISTANT_PAGE_TOPICS, ASSISTANT_SOURCES, ASSISTANT_SOURCE_LABEL, ASSISTANT_VM_SOURCES } from '../../../../contracts/src/m-assistant';
import type { AssistantActionKindV1, AssistantActionV1, AssistantPageTopicV1, AssistantSettingsV1, AssistantSourceReadV1, AssistantSourceV1, AssistantTopicV1 } from '@idlezero/contracts';
import type { OrgContext } from '../org.service';
import { asDataBlock, reduceSerialLog, redactForEgress } from './assistant-redaction';
import type { RoleSet, StoredToolResult } from './assistant-store';

/**
 * THE SERVER DECIDES WHICH TOOLS RUN, NOT THE MODEL (BUILD-PLAN wave 8, Codex B2). Planner-owned (§1.17 2(b):
 * authorization, tenant isolation, trust-boundary validation).
 *
 * A model reply only NAMES a source and a machine id. Here every such request is checked against: the fixed catalogue,
 * the organisation's "what it may read" setting, the ROLE the source's own route requires (the asker's role, never a
 * wider one), and the chat's scope (a chat about one machine reads only that machine plus organisation-level records;
 * any machine id must resolve inside the asker's organisation). Text inside a tool result never reaches this code as
 * an instruction: the model sees it inside a data block, and whatever it then asks for is checked here again.
 */

export const ANY_MEMBER: RoleSet = ['org-admin', 'operator', 'auditor', 'finops', 'viewer'];

/** The roles each source's existing route allows (mirrors the @OrgRoles of the route the source reads). */
export const SOURCE_ROLES: Record<AssistantSourceV1, RoleSet> = {
  'vm-list': ANY_MEMBER, // GET /mt/vms — any member (no @OrgRoles on MtVmsController.list) (ASSIST-F-005)
  'vm-status': ANY_MEMBER, // GET /mt/vms/:id — any member
  'vm-audit': ANY_MEMBER, // GET /mt/vms/:id/audit — any member
  'stop-causes': ANY_MEMBER, // GET /mt/stop-causes/vm/:id — any member
  'eviction-history': ANY_MEMBER, // GET /mt/eviction-history — any member
  notifications: ANY_MEMBER, // GET /mt/notifications — any member
  'box-operations': ['org-admin'], // GET /mt/box-operations — org-admin
  'org-audit': ['org-admin', 'auditor'], // GET /mt/audit — org-admin | auditor
  'cost-history': ['org-admin', 'finops', 'auditor'], // GET /mt/cost/history — org-admin | finops | auditor
  'vm-activity-log': ['org-admin', 'operator'], // live Azure read (new route, same gate)
  'vm-serial-log': ['org-admin', 'operator'], // live Azure read (new route, same gate)
};

/** Roles of the route each proposed action opens (mt-vmops.controller.ts / mt-idle.controller.ts / mt-vms.controller.ts). */
export const ACTION_ROLES: Record<AssistantActionKindV1, RoleSet> = {
  wake: ['org-admin', 'operator'], // POST /mt/vms/:id/start
  'keep-awake': ['org-admin', 'operator'], // POST /mt/idle/vms/:vmId/keep-awake
  'add-schedule': ['org-admin', 'operator'], // PUT /mt/vms/:id/schedule
  resize: ['org-admin', 'operator'], // POST /mt/vms/:id/resize
  'open-create': ['org-admin'], // POST /mt/vms
  'open-page': ANY_MEMBER,
};

/** Pages an open-page action may open, by the roles whose navigation shows them. */
export const PAGE_ROLES: Record<AssistantPageTopicV1, RoleSet> = {
  overview: ANY_MEMBER,
  machines: ANY_MEMBER,
  'existing-machines': ['org-admin', 'operator', 'auditor', 'finops'],
  cost: ['org-admin', 'finops', 'auditor'],
  accounts: ['org-admin', 'operator'],
  events: ANY_MEMBER,
  settings: ['org-admin'],
  create: ['org-admin'],
};

export const MAX_TOOL_CALLS_PER_QUESTION = 4;
const RESULT_MAX_CHARS = 12_000;
const LIVE_READ_TIMEOUT_MS = 15_000;
const VM_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

export function roleAllows(roles: RoleSet, role: string): boolean {
  return roles.includes(role);
}

/** Roles that may see an answer built from these results: the intersection (the narrowest source wins). */
export function intersectRoles(sets: RoleSet[]): RoleSet {
  return sets.reduce<RoleSet>((acc, s) => acc.filter((r) => s.includes(r)), [...ANY_MEMBER]);
}

/** Nest token for the module's `AssistantReadPort` implementation. */
export const ASSISTANT_READ_PORT_TOKEN = Symbol('ASSISTANT_READ_PORT');

/** What the module wires to the platform's existing read services. Every call carries the ASKER's own context. */
export interface AssistantVmRef {
  id: string;
  name: string;
  priority: string;
  powerState: string;
}
export interface AssistantReadPort {
  /** The machine when it is in the asker's organisation (and visible to them); otherwise null. */
  /** By the machine's id, else its exact name; only this organisation's machines. */
  findVm(ctx: OrgContext, vmIdOrName: string): Promise<AssistantVmRef | null>;
  read(ctx: OrgContext, source: Exclude<AssistantSourceV1, 'vm-serial-log'>, vmId: string | null, signal: AbortSignal): Promise<unknown>;
  /** Raw serial-console tail (VM-controlled text) or null when boot diagnostics are off. */
  serialLog(ctx: OrgContext, vmId: string, signal: AbortSignal): Promise<string | null>;
}

/** A model's request for a source, as parsed from its reply — untrusted until `runTool` accepts it. */
export interface ToolCall {
  name: unknown;
  args: unknown;
}

export interface ToolOutcome {
  read: AssistantSourceReadV1;
  /** Present only when the record was read: the redacted text and its roles, kept with the answer. */
  stored: StoredToolResult | null;
  /** The data block given to the model (redacted, delimited), or a short refusal line. */
  block: string;
  redactions: number;
  /** For the debug log: why it was not read. */
  reason: string;
}

export interface ToolScope {
  ctx: OrgContext;
  topic: AssistantTopicV1 | null;
  settings: AssistantSettingsV1;
  port: AssistantReadPort;
  signal: AbortSignal;
}

function refused(source: AssistantSourceV1, target: string | null, status: AssistantSourceReadV1['status'], note: string, reason: string): ToolOutcome {
  return { read: { source, target, status, note }, stored: null, block: `(${ASSISTANT_SOURCE_LABEL[source]}: not read — ${note})`, redactions: 0, reason };
}

/** The ONE gate a model's tool request passes through. Never throws for a bad request: it answers "not read". */
export async function runTool(scope: ToolScope, call: ToolCall): Promise<ToolOutcome | null> {
  const { ctx, topic, settings, port } = scope;
  if (typeof call.name !== 'string' || !(ASSISTANT_SOURCES as readonly string[]).includes(call.name)) return null; // not a tool: ignored
  const source = call.name as AssistantSourceV1;
  const args = call.args && typeof call.args === 'object' ? (call.args as Record<string, unknown>) : {};

  if (!settings.sources.includes(source)) return refused(source, null, 'not-read-off', 'turned off in Settings → Assistant', 'source-off');
  const roles = SOURCE_ROLES[source];
  if (!roleAllows(roles, ctx.role)) return refused(source, null, 'not-read-role', 'your role does not see this', 'role');

  let vm: AssistantVmRef | null = null;
  if (ASSISTANT_VM_SOURCES.includes(source)) {
    const requested = typeof args.vmId === 'string' ? args.vmId : topic?.kind === 'vm' ? topic.vmId : null;
    if (!requested || !VM_ID_RE.test(requested)) return refused(source, null, 'not-found', 'no machine named', 'no-target');
    // a chat about one machine reads only that machine (the topic is fixed; another machine is a new chat)
    if (topic?.kind === 'vm' && requested !== topic.vmId) return refused(source, null, 'not-read-role', 'this chat is about another machine', 'out-of-scope');
    vm = await port.findVm(ctx, requested); // by id, else by exact name — this organisation's machines only
    if (!vm) return refused(source, null, 'not-found', 'no such machine in your organisation', 'not-in-org');
  }
  const target = vm ? vm.name : null;

  const live = ASSISTANT_LIVE_SOURCES.includes(source);
  const ctl = new AbortController();
  const onAbort = () => ctl.abort();
  scope.signal.addEventListener('abort', onAbort, { once: true });
  const timer = live ? setTimeout(() => ctl.abort(), LIVE_READ_TIMEOUT_MS) : null;
  try {
    if (source === 'vm-serial-log') {
      const raw = await port.serialLog(ctx, vm!.id, ctl.signal);
      if (raw === null) return refused(source, target, 'not-found', 'boot diagnostics are off on this machine', 'no-diagnostics');
      const reduced = reduceSerialLog(raw);
      const body = reduced.lines.length ? reduced.lines.join('\n') : '(no error lines in the last part of the boot log)';
      const note = reduced.withheld ? `${reduced.withheld} line(s) withheld: could not be cleaned with confidence` : undefined;
      return {
        read: { source, target, status: 'read', ...(note ? { note } : {}) },
        stored: { source, target, roles, text: body },
        block: asDataBlock(source, target, body + (note ? `\n(${note})` : '')),
        redactions: reduced.redactions,
        reason: 'read',
      };
    }
    const data = await port.read(ctx, source, vm ? vm.id : null, ctl.signal);
    const json = JSON.stringify(data ?? null) ?? 'null';
    const clipped = json.length > RESULT_MAX_CHARS ? `${json.slice(0, RESULT_MAX_CHARS)}… (cut: ${json.length} characters in all)` : json;
    const r = redactForEgress(clipped);
    return {
      read: { source, target, status: 'read' },
      stored: { source, target, roles, text: r.text },
      block: asDataBlock(source, target, r.text),
      redactions: r.count,
      reason: 'read',
    };
  } catch (e) {
    const status = (e as { status?: number; getStatus?: () => number }).getStatus?.() ?? (e as { status?: number }).status;
    if (status === 403) return refused(source, target, 'not-read-role', 'your role does not see this', 'service-403');
    if (status === 404) return refused(source, target, 'not-found', 'not found', 'service-404');
    return refused(source, target, 'failed', ctl.signal.aborted ? 'the read took too long' : 'the read failed', ctl.signal.aborted ? 'timeout' : 'error');
  } finally {
    if (timer) clearTimeout(timer);
    scope.signal.removeEventListener('abort', onAbort);
  }
}

/** A model's proposed action, untrusted. */
export interface ProposedAction {
  kind: unknown;
  vmId?: unknown;
  page?: unknown;
}

const ACTION_LABEL: Record<Exclude<AssistantActionKindV1, 'open-page'>, (name: string) => string> = {
  wake: (n) => `Wake ${n}`,
  'keep-awake': (n) => `Keep ${n} awake`,
  'add-schedule': (n) => `Add a schedule to ${n}`,
  resize: (n) => `Change the size of ${n}`,
  'open-create': () => 'Open the new machine wizard',
};
const PAGE_LABEL: Record<AssistantPageTopicV1, string> = {
  overview: 'Open Overview', machines: 'Open Machines', 'existing-machines': 'Open Existing machines', cost: 'Open Cost',
  accounts: 'Open Cloud accounts', events: 'Open Events', settings: 'Open Settings', create: 'Open the new machine wizard',
};

/**
 * Keep only actions the product supports for this target and this person: the kind is in the catalogue, the asker's
 * role opens that route, the machine is in their organisation (and, in a machine chat, is THAT machine). Labels are
 * the server's. No on-demand action exists in the catalogue (on-demand is never suggested for a spot machine), no
 * region move exists, and a schedule is not offered for an on-demand machine (Codex NEW-1). At most 3 buttons.
 */
export async function validateActions(scope: Omit<ToolScope, 'settings' | 'signal'>, proposed: unknown): Promise<AssistantActionV1[]> {
  if (!Array.isArray(proposed)) return [];
  const out: AssistantActionV1[] = [];
  const seen = new Set<string>();
  for (const p of proposed.slice(0, 8) as ProposedAction[]) {
    if (!p || typeof p !== 'object' || typeof p.kind !== 'string' || !(ASSISTANT_ACTIONS as readonly string[]).includes(p.kind)) continue;
    const kind = p.kind as AssistantActionKindV1;
    if (!roleAllows(ACTION_ROLES[kind], scope.ctx.role)) continue;
    if (kind === 'open-page' || kind === 'open-create') {
      const page = kind === 'open-create' ? 'create' : p.page;
      if (typeof page !== 'string' || !(ASSISTANT_PAGE_TOPICS as readonly string[]).includes(page)) continue;
      if (!roleAllows(PAGE_ROLES[page as AssistantPageTopicV1], scope.ctx.role)) continue;
      const key = `${kind}:${page}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(kind === 'open-create' ? { kind, label: ACTION_LABEL['open-create']('') } : { kind, page: page as AssistantPageTopicV1, label: PAGE_LABEL[page as AssistantPageTopicV1] });
    } else {
      const vmId = typeof p.vmId === 'string' ? p.vmId : scope.topic?.kind === 'vm' ? scope.topic.vmId : null;
      if (!vmId || !VM_ID_RE.test(vmId)) continue;
      if (scope.topic?.kind === 'vm' && vmId !== scope.topic.vmId) continue;
      const vm = await scope.port.findVm(scope.ctx, vmId);
      if (!vm) continue;
      if (kind === 'add-schedule' && vm.priority !== 'spot') continue;
      const key = `${kind}:${vm.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ kind, vmId: vm.id, label: ACTION_LABEL[kind](vm.name) });
    }
    if (out.length >= 3) break;
  }
  return out;
}
