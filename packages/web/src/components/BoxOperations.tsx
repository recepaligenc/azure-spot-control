import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import {
  Alert, Box, Button, Card, Checkbox, Code, Group, Menu, Modal, NumberInput, Radio, Select, Stack, Table, Text, TextInput,
  Textarea, Tooltip,
} from '@mantine/core';
import { notifications } from '@mantine/notifications';
import type { LiveVmSizeV1, SelectedSizePriceV1, VmDisk, VmSnapshot } from '@idlezero/contracts';
import { EXPRESS_EXCLUDED_BUNDLES } from '@idlezero/contracts';
import { api, type MtVm, type VmNetwork } from '../api';
import { TypedNameConfirm } from './TypedNameConfirm';
import { ALERT_A11Y } from './alert-a11y';
import type { SaasRole } from './SaasSidebar';
import { diskEncryptionLabel, DISK_ENCRYPTION_NOTE } from '../lib/diskEncryption';
import { ownershipRefusalOf, refusalWords } from '../lib/ownershipOperation';
import { AttachKeptDiskModal } from './lifecycle/KeptDisksCard';
import { TEXT_AA } from '../theme.contrast';
import { debugLog } from '../lib/debug';
import { StatusBadge } from './StatusBadge';

/**
 * The VM OPERATIONS the API has always served and no screen reached (finding vm-ops-built-in-api-unreachable-from-ui;
 * GATE-B1 concept B, design/gate-b1/vm-operations/, auto-picked under D12 on 2026-09-19).
 *
 * One grouped "Manage" menu on the box detail, and ONE focused dialog per operation that says what will happen before
 * anything is sent: a restart, a new charge, what is lost. The permission split is the server's and is re-checked
 * there: operators may run most operations; run-command, clone, release and quota requests are org-admin. A menu
 * item the caller may not use is not shown, and a caller who may use none sees a disabled button saying who can.
 */
export type BoxOp =
  | 'resize' | 'max-price' | 'attach-disk' | 'attach-kept-disk' | 'grow-disk' | 'detach-disk' | 'snapshot' | 'restore-snapshot'
  | 'delete-snapshot' | 'nsg' | 'attach-ip' | 'detach-ip' | 'bastion' | 'redeploy' | 'reimage' | 'run-command'
  | 'clone' | 'project' | 'quota' | 'release';

// attach-kept-disk: the route is org-admin (LIFE-1 Part D4); it creates nothing, so it is NOT money-gated
export const ADMIN_ONLY_OPS: readonly BoxOp[] = ['run-command', 'clone', 'quota', 'release', 'attach-kept-disk'];
const SPOT_ONLY_OPS: readonly BoxOp[] = ['max-price', 'quota'];

interface OpItem { op: BoxOp; label: string; danger?: boolean }

/**
 * Box actions that create or permanently enlarge a billed Azure resource. The server refuses them while the owner's
 * money switch is off (LIFE-1 Part G); the menu says so instead of offering an action that will be refused.
 */
export const SPEND_OPS: ReadonlySet<BoxOp> = new Set<BoxOp>(['attach-disk', 'grow-disk', 'snapshot', 'restore-snapshot', 'resize', 'attach-ip', 'bastion']);
export const SPEND_OFF_REASON = 'Creates or enlarges a billed resource — needs the money switch (ALLOW_LIVE_VM_CREATE) on the server';
const GROUPS: { label: string; items: OpItem[] }[] = [
  { label: 'Size & price', items: [{ op: 'resize', label: 'Change size…' }, { op: 'max-price', label: 'Change max price…' }, { op: 'quota', label: 'Request more spot quota…' }] },
  { label: 'Storage', items: [
    { op: 'attach-disk', label: 'Add a data disk…' }, { op: 'attach-kept-disk', label: 'Attach a kept disk…' }, { op: 'grow-disk', label: 'Grow a disk…' }, { op: 'detach-disk', label: 'Detach a disk…', danger: true },
    { op: 'snapshot', label: 'Take a snapshot…' }, { op: 'restore-snapshot', label: 'Restore a snapshot…' }, { op: 'delete-snapshot', label: 'Delete a snapshot…', danger: true },
  ] },
  { label: 'Network', items: [
    { op: 'nsg', label: 'Restrict who can connect…' }, { op: 'attach-ip', label: 'Add a public IP…' }, { op: 'detach-ip', label: 'Remove the public IP…' },
    { op: 'bastion', label: 'Add Azure Bastion…' },
  ] },
  { label: 'Maintenance', items: [
    { op: 'redeploy', label: 'Redeploy to a new host…' }, { op: 'run-command', label: 'Run a command…' }, { op: 'project', label: 'Set project…' },
    { op: 'clone', label: 'Clone…' }, { op: 'reimage', label: 'Reimage…', danger: true }, { op: 'release', label: 'Stop managing…', danger: true },
  ] },
];

/**
 * The operations that cannot be taken back, or that act with full rights on the box (UI-P1-003-W4: "risky ones visibly
 * marked"). Each says, in a few words, what makes it risky; every one of them still opens its own dialog, and the
 * irreversible ones keep their type-the-name confirm there.
 */
export const RISKY_OPS: Readonly<Partial<Record<BoxOp, string>>> = {
  'grow-disk': 'a disk can never be shrunk again',
  'detach-disk': 'can delete the disk and its data',
  'delete-snapshot': 'cannot be undone',
  'run-command': 'runs as root on the box',
  reimage: 'wipes the OS disk',
  release: 'the app stops managing it; it keeps billing',
};

/** One line per operation: what happens, said before the dialog opens (the dialog then says it in full). */
export const OP_HINTS: Readonly<Record<BoxOp, string>> = {
  resize: 'a running box restarts',
  'max-price': 'a running box restarts',
  quota: 'Azure reviews the request; nothing changes until it approves',
  'attach-disk': 'bills every month, also while the box is asleep',
  'attach-kept-disk': 'attaches a disk kept from a deleted box',
  'grow-disk': 'bills at the new size from then on',
  'detach-disk': 'a detached disk keeps billing until it is deleted',
  snapshot: 'bills monthly for the data it stores',
  'restore-snapshot': 'creates a new disk; nothing is overwritten',
  'delete-snapshot': 'its storage charge stops',
  nsg: 'connections from anywhere else are refused',
  'attach-ip': 'a static public IP bills every hour, also while asleep',
  'detach-ip': 'the box becomes private, reached through Bastion; the IP charge stops',
  bastion: 'about $140 a month for the whole network',
  redeploy: 'the box restarts on a new host; the temporary disk is lost',
  'run-command': 'the box must be running',
  project: 'groups the box in cost reports and budgets',
  clone: 'creates a second box that bills like any other',
  reimage: 'the OS disk is reset to its image; data disks are kept',
  release: 'the VM keeps running and billing in Azure',
};

/** Why an operation the role may use is not available right now (the money switch, or a held ownership operation); null = available. */
export function opBlockReason(op: BoxOp, spendEnabled: boolean | null, releasePausedReason?: string | null): string | null {
  if (op === 'release' && releasePausedReason) return `Paused — ${releasePausedReason}`;
  if (spendEnabled === false && SPEND_OPS.has(op)) return SPEND_OFF_REASON;
  return null;
}

/** The owner's money switch as the server reports it; null = unknown (unreadable), which never hides an action. */
export function useSpendEnabled(): boolean | null {
  const [spendEnabled, setSpendEnabled] = useState<boolean | null>(null);
  useEffect(() => {
    let live = true;
    Promise.resolve().then(() => api.mt.vms.provisionConfig())
      .then((c) => { if (live) setSpendEnabled(c?.spendEnabled ?? null); }, () => undefined); // unreadable → unknown, not "off"
    return () => { live = false; };
  }, []);
  return spendEnabled;
}

/** Which operations a role may run on this box. PURE — the menu and the tests read the same answer. */
export function allowedOps(role: SaasRole, vm: Pick<MtVm, 'priority' | 'deleting'>): BoxOp[] {
  if (role !== 'admin' && role !== 'operator') return [];
  return GROUPS.flatMap((g) => g.items.map((i) => i.op))
    .filter((op) => role === 'admin' || !ADMIN_ONLY_OPS.includes(op))
    .filter((op) => vm.priority === 'spot' || !SPOT_ONLY_OPS.includes(op))
    // a box being deleted takes no kept disk (LIFE-1 W6 design §5; the server's box-action fence refuses it too)
    .filter((op) => !(op === 'attach-kept-disk' && vm.deleting));
}

const isDemoBox = (vm: MtVm) => (vm.azureId ?? '').startsWith('/subscriptions/mock/');
/**
 * The server's refusal, in words — plus, for a box created in demo mode, the reason a real server refuses it: there is
 * no Azure VM behind it, so the live ownership check finds nothing (mt-vmops.service.ts assertLiveOwnership).
 */
function explain(e: unknown, vm: MtVm): string {
  // An ownership 409 (an operation already running / unconfirmed / unfinished for this VM) is worded like the box page's panel:
  // plain words, the operation id left out (design §13.6.1).
  const refusal = ownershipRefusalOf(e);
  if (refusal) return refusalWords(refusal);
  const m = e instanceof Error ? e.message : 'The operation failed';
  return isDemoBox(vm) && /not a managed server|not_found|404/i.test(m)
    ? `${m} — this box was created in demo mode and has no Azure VM behind it, so there is nothing to operate on.`
    : m;
}

export function BoxManageMenu({ vm, role, onChanged, onGone, releasePausedReason }: { vm: MtVm; role: SaasRole; onChanged: () => void; onGone: () => void; releasePausedReason?: string | null }) {
  const [op, setOp] = useState<BoxOp | null>(null);
  const allowed = allowedOps(role, vm);
  // unknown until read: actions stay offered (the server still refuses them), so a failed read never hides them
  const spendEnabled = useSpendEnabled();
  const menuRef = useRef<HTMLDivElement>(null);
  // A config response can disable the item that received initial focus while the menu was opening.
  // Move only that stranded focus; a response must not steal focus from another control or menu.
  useLayoutEffect(() => {
    const menu = menuRef.current;
    const active = document.activeElement;
    if (menu && active instanceof HTMLElement && menu.contains(active) && active.matches(':disabled')) {
      menu.querySelector<HTMLButtonElement>('[data-menu-item]:not(:disabled)')?.focus();
    }
  }, [spendEnabled]);
  if (allowed.length === 0) {
    return <Tooltip label="Managing a box needs the operator or org-admin role"><Button size="xs" variant="default" disabled>Manage</Button></Tooltip>;
  }
  const firstEnabledOp = GROUPS.flatMap((group) => group.items).find((item) =>
    allowed.includes(item.op) && !(spendEnabled === false && SPEND_OPS.has(item.op)) &&
    !(item.op === 'release' && releasePausedReason))?.op;
  return (
    <>
      <Menu position="bottom-end" width={250} withinPortal withInitialFocusPlaceholder={false}>
        <Menu.Target><Button size="xs" aria-haspopup="menu">Manage ▾</Button></Menu.Target>
        <Menu.Dropdown ref={menuRef}>
          {GROUPS.map((g) => {
            const items = g.items.filter((i) => allowed.includes(i.op));
            if (items.length === 0) return null;
            return (
              // A `role="menu"` may own only menuitems and groups (axe aria-required-children): each section is a named
              // `role="group"`, and its visible heading is hidden from assistive tech because the group's own name already says it.
              <div key={g.label} role="group" aria-label={g.label}>
                <Menu.Label aria-hidden="true">{g.label}</Menu.Label>
                {items.map((i) => {
                  const gated = spendEnabled === false && SPEND_OPS.has(i.op);
                  // Stop managing is an OWNERSHIP action: paused with the reason while the api would answer 409 (design §13.6.1). Nothing else is.
                  const held = i.op === 'release' ? releasePausedReason ?? null : null;
                  const why = held ?? (gated ? SPEND_OFF_REASON : undefined);
                  const reason = held ? `Paused — ${held}` : gated ? 'Needs the money switch' : null;
                  const risk = RISKY_OPS[i.op];
                  return (
                    // Mantine fades a disabled item to `opacity: .6`, which multiplies into the reason sentence and leaves it near
                    // 2.6:1 (measured by the visual harness). The reason is information, not a label, so an item that carries one
                    // keeps full opacity; it stays visibly inactive through the dimmed (AA) label colour and `disabled` semantics.
                    <Menu.Item key={i.op} data-autofocus={i.op === firstEnabledOp ? true : undefined} color={i.danger ? TEXT_AA.red : undefined} disabled={gated || !!held}
                      styles={why ? { item: { opacity: 1 } } : undefined}
                      title={why} aria-description={why}
                      onClick={() => { debugLog('box-op.open', { vmId: vm.id, op: i.op, from: 'menu' }); setOp(i.op); }}>
                      {i.label}
                      {/* Risky ones are marked in WORDS, not only by the red label (WCAG 1.4.1). */}
                      {risk ? <Text component="span" size="xs" c={TEXT_AA.red} display="block">Risky — {risk}</Text> : null}
                      {reason ? <Text component="span" size="xs" c="dimmed" display="block">{reason}</Text> : null}
                    </Menu.Item>
                  );
                })}
              </div>
            );
          })}
        </Menu.Dropdown>
      </Menu>
      {op ? <BoxOpDialog op={op} vm={vm} onClose={() => setOp(null)} onChanged={onChanged} onGone={onGone} /> : null}
    </>
  );
}

/**
 * The dialog of ONE operation, wherever it was opened from (the Manage menu, the detail's Advanced list, the Clone tab,
 * the header's primary action). One host, so every entry point sends the same request after the same confirm.
 */
export function BoxOpDialog({ op, vm, onClose, onChanged, onGone }: { op: BoxOp; vm: MtVm; onClose: () => void; onChanged: () => void; onGone: () => void }) {
  if (op === 'attach-kept-disk') {
    return <AttachKeptDiskModal mode={{ kind: 'pick-disk', box: vm }} onClose={onClose} onAttached={() => { onClose(); onChanged(); }} />;
  }
  return (
    <OpDialog op={op} vm={vm} onClose={onClose}
      // A released box is no longer in this workspace: reloading it would read as a failure, so leave for the list.
      onDone={() => { onClose(); if (op === 'release') onGone(); else onChanged(); }} />
  );
}

interface OpEntryProps {
  vm: MtVm;
  role: SaasRole;
  spendEnabled: boolean | null;
  releasePausedReason?: string | null;
  onChanged: () => void;
  onGone: () => void;
}

/**
 * One operation as a button (the header's primary action for a blocked state, the Clone tab). Nothing is rendered
 * when the role may not use it — the caller says who can; a blocked one is disabled with its reason.
 */
export function BoxOpButton({ op, label, variant = 'default', color, ...p }: OpEntryProps & { op: BoxOp; label?: string; variant?: 'default' | 'filled' | 'light'; color?: string }) {
  const [open, setOpen] = useState(false);
  if (!allowedOps(p.role, p.vm).includes(op)) return null;
  const block = opBlockReason(op, p.spendEnabled, p.releasePausedReason);
  const text = label ?? GROUPS.flatMap((g) => g.items).find((i) => i.op === op)?.label ?? TITLES[op];
  const btn = (
    <Button size="xs" variant={variant} color={color} disabled={!!block} aria-description={block ?? undefined}
      onClick={() => { debugLog('box-op.open', { vmId: p.vm.id, op, from: 'button' }); setOpen(true); }}>{text}</Button>
  );
  return (
    <>
      {block ? <Tooltip label={block}>{btn}</Tooltip> : btn}
      {open ? <BoxOpDialog op={op} vm={p.vm} onClose={() => setOpen(false)} onChanged={p.onChanged} onGone={p.onGone} /> : null}
    </>
  );
}

/**
 * The operations of some groups as a list: each row names the operation, says what happens, marks the risky ones in
 * words, and opens the same dialog as the Manage menu. `exclude` leaves out operations another tab offers.
 */
export function BoxOpsList({ groups, exclude = [], ...p }: OpEntryProps & { groups: readonly string[]; exclude?: readonly BoxOp[] }) {
  const [op, setOp] = useState<BoxOp | null>(null);
  const allowed = allowedOps(p.role, p.vm);
  const shown = GROUPS.filter((g) => groups.includes(g.label))
    .map((g) => ({ ...g, items: g.items.filter((i) => allowed.includes(i.op) && !exclude.includes(i.op)) }))
    .filter((g) => g.items.length > 0);
  if (shown.length === 0) {
    return <Text size="sm" c="dimmed">These operations need the operator or org-admin role.</Text>;
  }
  return (
    <Stack gap="sm">
      {shown.map((g) => (
        <Stack key={g.label} gap={4} role="group" aria-label={g.label}>
          <Text size="xs" fw={700} c="dimmed" tt="uppercase" aria-hidden="true">{g.label}</Text>
          {g.items.map((i) => {
            const block = opBlockReason(i.op, p.spendEnabled, p.releasePausedReason);
            const risk = RISKY_OPS[i.op];
            return (
              <Group key={i.op} justify="space-between" align="flex-start" wrap="wrap" gap="xs">
                <Stack gap={0} style={{ flex: '1 1 220px', minWidth: 0 }}>
                  <Group gap={6} wrap="wrap">
                    <Text size="sm" fw={600} c={i.danger ? TEXT_AA.red : undefined}>{i.label.replace(/…$/, '')}</Text>
                    {risk ? <StatusBadge color="red">Risky</StatusBadge> : null}
                  </Group>
                  <Text size="xs" c="dimmed">{OP_HINTS[i.op]}{risk ? ` · ${risk}` : ''}</Text>
                  {block ? <Text size="xs" c="dimmed">{block}</Text> : null}
                </Stack>
                <Button size="compact-xs" variant="default" disabled={!!block} aria-label={i.label} aria-description={block ?? undefined}
                  onClick={() => { debugLog('box-op.open', { vmId: p.vm.id, op: i.op, from: 'list' }); setOp(i.op); }}>Open…</Button>
              </Group>
            );
          })}
        </Stack>
      ))}
      {op ? <BoxOpDialog op={op} vm={p.vm} onClose={() => setOp(null)} onChanged={p.onChanged} onGone={p.onGone} /> : null}
    </Stack>
  );
}

/** The detail's folded "Advanced operations": closed by default, the list inside (UI-P1-003-W4, Mock 2 "Gelişmiş işlemler"). */
export function BoxAdvancedOps(p: OpEntryProps & { groups: readonly string[]; exclude?: readonly BoxOp[] }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <Card withBorder>
      <Button variant="subtle" size="sm" px={0} w="fit-content" aria-expanded={open} aria-controls={id}
        onClick={() => { debugLog('box-detail.advanced', { vmId: p.vm.id, open: !open }); setOpen((o) => !o); }}>
        <span aria-hidden>{open ? '▾' : '▸'}</span>&nbsp;Advanced operations
      </Button>
      <Text size="xs" c="dimmed">Size, price, network and maintenance. Risky ones are marked; each opens a dialog that says what happens first.</Text>
      {/* Rendered only while open: folded means absent, so a held reason or a risky entry is not on the page twice. */}
      {open ? <Box id={id} mt="sm"><BoxOpsList {...p} /></Box> : null}
    </Card>
  );
}

const TITLES: Record<BoxOp, string> = {
  resize: 'Change size', 'max-price': 'Change the max price', 'attach-disk': 'Add a data disk', 'attach-kept-disk': 'Attach a kept disk', 'grow-disk': 'Grow a disk',
  'detach-disk': 'Detach a disk', snapshot: 'Take a snapshot', 'restore-snapshot': 'Restore a snapshot',
  'delete-snapshot': 'Delete a snapshot', nsg: 'Restrict who can connect', 'attach-ip': 'Add a public IP',
  'detach-ip': 'Remove the public IP', bastion: 'Add Azure Bastion', redeploy: 'Redeploy to a new host', reimage: 'Reimage',
  'run-command': 'Run a command', clone: 'Clone this box', project: 'Set project', quota: 'Request more spot quota', release: 'Stop managing this box',
};

/** A consequence line — what will happen, said before it happens. */
const Consequence = ({ children, tone = 'orange' }: { children: ReactNode; tone?: 'orange' | 'red' | 'gray' }) => (
  <Alert {...ALERT_A11Y} color={tone} variant="light">{children}</Alert>
);

function OpDialog({ op, vm, onClose, onDone }: { op: BoxOp; vm: MtVm; onClose: () => void; onDone: () => void }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [result, setResult] = useState<ReactNode | null>(null);
  // `done` may depend on the answer: a detach asked to delete can come back "detached, not deleted" (LIFE-1 Part P).
  const run = async (fn: () => Promise<unknown>, done: string | ((r: unknown) => { message: string; color?: string }), keepOpen?: (r: unknown) => ReactNode) => {
    setBusy(true); setErr(null);
    try {
      const r = await fn();
      const said = typeof done === 'string' ? { message: done } : done(r);
      notifications.show({ color: said.color ?? 'green', title: TITLES[op], message: said.message });
      if (keepOpen) setResult(keepOpen(r)); else onDone();
    } catch (e) { setErr(explain(e, vm)); } finally { setBusy(false); }
  };
  const body = (() => {
    switch (op) {
      case 'resize': return <ResizeBody vm={vm} busy={busy} run={run} />;
      case 'max-price': return <MaxPriceBody vm={vm} busy={busy} run={run} />;
      case 'attach-disk': return <AttachDiskBody vm={vm} busy={busy} run={run} />;
      case 'attach-kept-disk': return null; // its own dialog (AttachKeptDiskModal), never opened through OpDialog
      case 'grow-disk': return <GrowDiskBody vm={vm} busy={busy} run={run} />;
      case 'detach-disk': return <DetachDiskBody vm={vm} busy={busy} run={run} />;
      case 'snapshot': return <SnapshotBody vm={vm} busy={busy} run={run} />;
      case 'restore-snapshot': return <RestoreSnapshotBody vm={vm} busy={busy} run={run} />;
      case 'delete-snapshot': return <DeleteSnapshotBody vm={vm} busy={busy} run={run} />;
      case 'nsg': return <NsgBody vm={vm} busy={busy} run={run} />;
      case 'attach-ip': return (
        <SimpleOp busy={busy} label="Add a public IP" onGo={() => run(() => api.mt.vms.attachIp(vm.id), `${vm.name} now has a public IP.`)}>
          <Consequence>A Standard static public IP bills every hour, including while the box is stopped. The box becomes reachable from the internet on the ports its rules allow.</Consequence>
        </SimpleOp>
      );
      case 'detach-ip': return (
        <SimpleOp busy={busy} label="Remove the public IP" onGo={() => run(() => api.mt.vms.detachIp(vm.id), `${vm.name} no longer has a public IP.`)}>
          <Consequence>The box becomes private: direct SSH stops working, and you reach it through Azure Bastion or a private network. The IP's charge stops.</Consequence>
        </SimpleOp>
      );
      case 'bastion': return <BastionBody vm={vm} busy={busy} run={run} />;
      case 'redeploy': return (
        <SimpleOp busy={busy} label="Redeploy" onGo={() => run(() => api.mt.vms.redeploy(vm.id), `${vm.name} is moving to a new host.`)}>
          <Consequence>Azure moves the box to a new host and restarts it. Anything on the temporary disk is lost; the OS and data disks are kept. Use it when a box is unreachable for no visible reason.</Consequence>
        </SimpleOp>
      );
      case 'reimage': return (
        <Stack gap="sm">
          <Consequence tone="red">The OS disk is reset to the image the box was created from. <strong>Everything written to the OS disk since then is lost</strong> — installed software, files in the home directory. Data disks are kept. The box restarts.</Consequence>
          <TypedNameConfirm name={vm.name} title="Reimage" actionLabel="Reimage" busy={busy}
            consequences={['The OS disk is wiped back to its image.', 'Data disks are kept.', 'There is no undo; take a snapshot first if in doubt.']}
            onConfirm={() => void run(() => api.mt.vms.reimage(vm.id), `${vm.name} is being reimaged.`)} />
        </Stack>
      );
      case 'run-command': return <RunCommandBody vm={vm} busy={busy} run={run} />;
      case 'clone': return <CloneBody vm={vm} busy={busy} run={run} />;
      case 'project': return <ProjectBody vm={vm} busy={busy} run={run} />;
      case 'quota': return <QuotaBody vm={vm} busy={busy} run={run} />;
      case 'release': return (
        <Stack gap="sm">
          <Consequence tone="red">The box stops being managed here: no schedule, no idle stop, no eviction recovery. <strong>The VM itself is not stopped or deleted</strong> — it keeps running in Azure and keeps billing, and it disappears from this workspace.</Consequence>
          <TypedNameConfirm name={vm.name} title="Stop managing" actionLabel="Stop managing" busy={busy}
            consequences={['The VM keeps running and billing in Azure.', 'It leaves this workspace; schedules and idle stop no longer apply.']}
            onConfirm={() => void run(() => api.mt.vms.release(vm.id), `${vm.name} is no longer managed here.`)} />
        </Stack>
      );
    }
  })();
  return (
    <Modal opened onClose={onClose} title={`${TITLES[op]} — ${vm.name}`} size="lg">
      <Stack gap="sm">
        {result ?? body}
        {err ? <Alert {...ALERT_A11Y} color="red" variant="light" title="Not done">{err}</Alert> : null}
        {result ? <Group justify="flex-end"><Button onClick={onDone}>Done</Button></Group> : null}
      </Stack>
    </Modal>
  );
}

// Every Select here lives in a dialog and renders its list INSIDE it (`withinPortal: false`). Portalled out of the dialog,
// the list sat outside the dialog's accessible tree — the test runner could not see the options, and neither could a
// screen reader held inside the dialog (found 2026-09-19). Inside, a tall list was clipped by the dialog's edge (seen in
// the eyes-on capture), so each list is capped at 180px and scrolls within itself.
type Run = (fn: () => Promise<unknown>, done: string | ((r: unknown) => { message: string; color?: string }), keepOpen?: (r: unknown) => ReactNode) => Promise<void>;
interface BodyProps { vm: MtVm; busy: boolean; run: Run }

function SimpleOp({ children, busy, label, onGo }: { children: ReactNode; busy: boolean; label: string; onGo: () => void }) {
  return (
    <Stack gap="sm">
      {children}
      <Group justify="flex-end"><Button loading={busy} onClick={onGo}>{label}</Button></Group>
    </Stack>
  );
}

/** A small read the dialogs share (disks, snapshots, network), with its failure said rather than swallowed. */
function useLoad<T>(fn: () => Promise<T>, deps: unknown[]): { v: T | null; err: string | null } {
  const [st, setSt] = useState<{ v: T | null; err: string | null }>({ v: null, err: null });
  useEffect(() => {
    let live = true;
    fn().then((v) => { if (live) setSt({ v, err: null }); }, (e: unknown) => { if (live) setSt({ v: null, err: e instanceof Error ? e.message : 'could not load' }); });
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  return st;
}

function ResizeBody({ vm, busy, run }: BodyProps) {
  const cat = useLoad(() => api.mt.cost.vmSizes(vm.accountId, vm.region), [vm.accountId, vm.region]);
  const [size, setSize] = useState<string | null>(null);
  const [price, setPrice] = useState<{ from: SelectedSizePriceV1 | null; to: SelectedSizePriceV1 | null }>({ from: null, to: null });
  useEffect(() => { api.mt.cost.sizePrice(vm.region, vm.size).then((p) => setPrice((x) => ({ ...x, from: p })), () => undefined); }, [vm.region, vm.size]);
  useEffect(() => {
    if (!size) return;
    api.mt.cost.sizePrice(vm.region, size).then((p) => setPrice((x) => ({ ...x, to: p })), () => setPrice((x) => ({ ...x, to: null })));
  }, [vm.region, size]);
  const spot = vm.priority === 'spot';
  const choices = (cat.v?.sizes ?? []).filter((s: LiveVmSizeV1) => !s.restricted && s.name !== vm.size && (!spot || s.spotCapable));
  const hourly = (p: SelectedSizePriceV1 | null) => {
    const r = p ? (spot ? p.spotHourly : p.onDemandHourly) : null;
    return r === null || r === undefined ? '—' : `$${r.toFixed(3)}/hr`;
  };
  return (
    <Stack gap="sm">
      {cat.err ? <Text size="sm" c="red">Could not load the sizes for {vm.region}: {cat.err}</Text> : null}
      <Select comboboxProps={{ withinPortal: false }} maxDropdownHeight={180} label={`New size (${spot ? 'spot-capable sizes in' : 'sizes in'} ${vm.region})`} searchable disabled={!cat.v} placeholder={cat.v ? 'Choose a size' : 'Loading sizes…'}
        data={choices.map((s) => ({ value: s.name, label: `${s.name} — ${s.vCpus ?? '—'} vCPU, ${s.ramGiB ?? '—'} GiB` }))} value={size} onChange={setSize} />
      <Group gap="xl"><Text size="sm">Now: {vm.size} · {hourly(price.from)}</Text>{size ? <Text size="sm">New: {size} · {hourly(price.to)}</Text> : null}</Group>
      <Text size="xs" c="dimmed">Prices are Azure's pay-as-you-go list price for compute only; disks and the public IP bill separately and do not change.</Text>
      <Consequence>A running box restarts to change size.{spot ? ' Spot capacity for the new size is not guaranteed; if there is none, the box stays down and the worker keeps retrying.' : ''}</Consequence>
      <Group justify="flex-end"><Button loading={busy} disabled={!size} onClick={() => size && void run(() => api.mt.vms.resize(vm.id, size), `${vm.name} is changing to ${size}.`)}>Change size</Button></Group>
    </Stack>
  );
}

function MaxPriceBody({ vm, busy, run }: BodyProps) {
  const [mode, setMode] = useState<'uncapped' | 'cap'>(vm.maxPrice == null || vm.maxPrice === -1 ? 'uncapped' : 'cap');
  const [cap, setCap] = useState<number | string>(vm.maxPrice && vm.maxPrice > 0 ? vm.maxPrice : '');
  const capNum = typeof cap === 'number' ? cap : Number(cap);
  const capErr = mode === 'cap' && !(capNum >= 0.001 && capNum <= 1000) ? 'Enter a cap of at least $0.001 an hour' : null;
  const value = mode === 'uncapped' ? -1 : capNum;
  return (
    <Stack gap="sm">
      <Radio.Group value={mode} onChange={(v) => setMode(v as 'uncapped' | 'cap')} label="How much may Azure charge per hour for this spot box?">
        <Stack gap={6} mt={4}>
          <Radio value="uncapped" label="Up to the on-demand price" description="Never evicted because of price — only when Azure needs the capacity back." />
          <Radio value="cap" label="A cap I choose" description="Evicted whenever the spot price rises above the cap." />
        </Stack>
      </Radio.Group>
      {mode === 'cap' ? <NumberInput label="Cap ($ per hour)" min={0.001} max={1000} step={0.01} decimalScale={4} value={cap} onChange={setCap} error={capErr} /> : null}
      <Consequence>Azure applies a new bid only to a stopped VM: a running box is stopped and started again. A cap below the current spot price keeps it down until the price falls.</Consequence>
      <Group justify="flex-end"><Button loading={busy} disabled={!!capErr} onClick={() => void run(() => api.mt.vms.setMaxPrice(vm.id, value), `${vm.name}: max price updated.`)}>Change max price</Button></Group>
    </Stack>
  );
}

const DISK_SKUS = [
  { value: 'StandardSSD_LRS', label: 'Standard SSD — balanced' },
  { value: 'Premium_LRS', label: 'Premium SSD — fastest' },
  { value: 'Standard_LRS', label: 'Standard HDD — cheapest, slowest' },
] as const;

function AttachDiskBody({ vm, busy, run }: BodyProps) {
  const [size, setSize] = useState<number | string>(128);
  const [sku, setSku] = useState<string>('StandardSSD_LRS');
  const n = Number(size);
  const bad = !(Number.isInteger(n) && n >= 1 && n <= 32767);
  return (
    <Stack gap="sm">
      <NumberInput label="Size (GiB)" min={1} max={32767} value={size} onChange={setSize} error={bad ? 'A whole number of GiB, 1 to 32767' : null} />
      <Select comboboxProps={{ withinPortal: false }} maxDropdownHeight={180} label="Disk type" data={DISK_SKUS.map((d) => ({ value: d.value, label: d.label }))} value={sku} onChange={(v) => v && setSku(v)} allowDeselect={false} />
      <Consequence>A managed disk bills every month for its full size, <strong>including while the box is stopped</strong>, until it is deleted.</Consequence>
      <Group justify="flex-end"><Button loading={busy} disabled={bad} onClick={() => void run(() => api.mt.vms.attachDisk(vm.id, n, sku as 'StandardSSD_LRS'), `A ${n} GiB disk is being added to ${vm.name}.`)}>Add disk</Button></Group>
    </Stack>
  );
}

function diskLabel(d: VmDisk) { return `${d.role === 'os' ? 'OS disk' : `Data disk ${d.lun ?? ''}`} · ${d.sizeGiB} GiB ${d.sku}`; }

function GrowDiskBody({ vm, busy, run }: BodyProps) {
  const disks = useLoad(() => api.mt.vms.disks(vm.id), [vm.id]);
  const [diskId, setDiskId] = useState<string | null>(null);
  const [size, setSize] = useState<number | string>('');
  const disk = disks.v?.find((d) => d.id === diskId) ?? null;
  const n = Number(size);
  const bad = !disk || !(Number.isInteger(n) && n > disk.sizeGiB && n <= 32767);
  return (
    <Stack gap="sm">
      {disks.err ? <Text size="sm" c="red">Could not load this box's disks: {explain(new Error(disks.err), vm)}</Text> : null}
      <Select comboboxProps={{ withinPortal: false }} maxDropdownHeight={180} label="Disk" disabled={!disks.v} placeholder={disks.v ? 'Choose a disk' : 'Loading disks…'} data={(disks.v ?? []).filter((d) => !d.ephemeral).map((d) => ({ value: d.id, label: diskLabel(d) }))} value={diskId} onChange={setDiskId} />
      <NumberInput label="New size (GiB)" min={disk ? disk.sizeGiB + 1 : 1} max={32767} value={size} onChange={setSize}
        error={disk && size !== '' && bad ? `More than ${disk.sizeGiB} GiB — a disk can only grow` : null} />
      <Consequence>A disk can only grow; it can never be shrunk again. It bills at the new size from now on.</Consequence>
      <Group justify="flex-end"><Button loading={busy} disabled={bad} onClick={() => disk && void run(() => api.mt.vms.growDisk(vm.id, disk.id, n), `${diskLabel(disk)} is growing to ${n} GiB.`)}>Grow disk</Button></Group>
    </Stack>
  );
}

function DetachDiskBody({ vm, busy, run }: BodyProps) {
  const disks = useLoad(() => api.mt.vms.disks(vm.id), [vm.id]);
  const [diskId, setDiskId] = useState<string | null>(null);
  const [del, setDel] = useState(false);
  const data = (disks.v ?? []).filter((d) => d.role === 'data');
  const disk = data.find((d) => d.id === diskId) ?? null;
  const go = () => disk && void run(() => api.mt.vms.detachDisk(vm.id, disk.id, del), (r) => {
    const res = r as { deleted?: boolean; reason?: string } | undefined;
    if (del && res && res.deleted === false) {
      return { color: 'yellow', message: `${diskLabel(disk)} was detached but NOT deleted: ${res.reason ?? 'the app did not create it'}. It keeps billing until it is deleted.` };
    }
    return { message: `${diskLabel(disk)} was detached${del ? ' and deleted' : ''}.` };
  });
  return (
    <Stack gap="sm">
      {disks.err ? <Text size="sm" c="red">Could not load this box's disks: {explain(new Error(disks.err), vm)}</Text> : null}
      {disks.v && data.length === 0 ? <Text size="sm" c="dimmed">This box has no data disks. The OS disk cannot be detached.</Text> : null}
      <Select comboboxProps={{ withinPortal: false }} maxDropdownHeight={180} label="Data disk" disabled={!disks.v} placeholder={disks.v ? 'Choose a data disk' : 'Loading disks…'} data={data.map((d) => ({ value: d.id, label: diskLabel(d) }))} value={diskId} onChange={setDiskId} />
      <Checkbox label="Also delete the disk and everything on it" description="Only a disk the app created is deleted; any other disk is detached and kept." checked={del} onChange={(e) => setDel(e.currentTarget.checked)} />
      {del ? (
        disk ? (
          <TypedNameConfirm name={disk.name} title="Detach and delete" actionLabel="Detach and delete" busy={busy}
            consequences={['The disk and all its data are deleted — there is no undo.', 'Its monthly charge stops.']} onConfirm={go} />
        ) : null
      ) : (
        <>
          <Consequence>A detached disk <strong>keeps billing</strong> every month until it is deleted. The box must be able to run without it.</Consequence>
          <Group justify="flex-end"><Button loading={busy} disabled={!disk} onClick={go}>Detach disk</Button></Group>
        </>
      )}
    </Stack>
  );
}

function SnapshotBody({ vm, busy, run }: BodyProps) {
  const [source, setSource] = useState<'os' | 'data'>('os');
  const [label, setLabel] = useState('');
  const bad = label !== '' && !/^[A-Za-z0-9._-]{1,24}$/.test(label);
  return (
    <Stack gap="sm">
      <Radio.Group label="Which disk" value={source} onChange={(v) => setSource(v as 'os' | 'data')}>
        <Group mt={4}><Radio value="os" label="OS disk" /><Radio value="data" label="Data disk" /></Group>
      </Radio.Group>
      <TextInput label="Label (optional)" value={label} onChange={(e) => setLabel(e.currentTarget.value)} error={bad ? 'Up to 24 letters, digits, dot, dash or underscore' : null} />
      <Consequence tone="gray">A snapshot bills monthly for the data it stores. It is taken while the box runs, so it captures the disk as if the power had been cut — fine for files, not a clean copy of a running database.</Consequence>
      <Group justify="flex-end"><Button loading={busy} disabled={bad} onClick={() => void run(() => api.mt.vms.createSnapshot(vm.id, source, label || undefined), `Snapshot of the ${source === 'os' ? 'OS' : 'data'} disk started.`)}>Take snapshot</Button></Group>
    </Stack>
  );
}

function snapLabel(s: VmSnapshot) { return `${s.name} · ${s.source === 'os' ? 'OS' : 'data'} · ${new Date(s.createdAt).toLocaleDateString()}`; }

function RestoreSnapshotBody({ vm, busy, run }: BodyProps) {
  const snaps = useLoad(() => api.mt.vms.snapshots(vm.id), [vm.id]);
  const [sid, setSid] = useState<string | null>(null);
  const snap = snaps.v?.find((s) => s.id === sid) ?? null;
  return (
    <Stack gap="sm">
      {snaps.err ? <Text size="sm" c="red">Could not load this box's snapshots: {explain(new Error(snaps.err), vm)}</Text> : null}
      {snaps.v && snaps.v.length === 0 ? <Text size="sm" c="dimmed">This box has no snapshots yet.</Text> : null}
      <Select comboboxProps={{ withinPortal: false }} maxDropdownHeight={180} label="Snapshot" disabled={!snaps.v} placeholder={snaps.v ? 'Choose a snapshot' : 'Loading snapshots…'} data={(snaps.v ?? []).map((s) => ({ value: s.id, label: snapLabel(s) }))} value={sid} onChange={setSid} />
      <Consequence>A <strong>new</strong> disk is created from the snapshot; nothing on the box is overwritten. The new disk bills monthly until it is deleted.</Consequence>
      <Group justify="flex-end"><Button loading={busy} disabled={!snap} onClick={() => snap && void run(() => api.mt.vms.restoreSnapshot(vm.id, snap.id), `A disk is being created from ${snap.name}.`, (r) => (
        <Alert {...ALERT_A11Y} color="green" variant="light" title="New disk created">Disk <Code>{(r as { newDiskId: string }).newDiskId}</Code> was created from {snap.name}.</Alert>
      ))}>Restore to a new disk</Button></Group>
    </Stack>
  );
}

function DeleteSnapshotBody({ vm, busy, run }: BodyProps) {
  const snaps = useLoad(() => api.mt.vms.snapshots(vm.id), [vm.id]);
  const [sid, setSid] = useState<string | null>(null);
  const snap = snaps.v?.find((s) => s.id === sid) ?? null;
  return (
    <Stack gap="sm">
      {snaps.err ? <Text size="sm" c="red">Could not load this box's snapshots: {explain(new Error(snaps.err), vm)}</Text> : null}
      <Select comboboxProps={{ withinPortal: false }} maxDropdownHeight={180} label="Snapshot" disabled={!snaps.v} placeholder={snaps.v ? 'Choose a snapshot' : 'Loading snapshots…'} data={(snaps.v ?? []).map((s) => ({ value: s.id, label: snapLabel(s) }))} value={sid} onChange={setSid} />
      {snap ? (
        <TypedNameConfirm name={snap.name} title="Delete snapshot" actionLabel="Delete snapshot" busy={busy}
          consequences={['The snapshot is gone for good — nothing can be restored from it afterwards.', 'Its storage charge stops.']}
          onConfirm={() => void run(() => api.mt.vms.deleteSnapshot(vm.id, snap.id), `${snap.name} was deleted.`)} />
      ) : null}
    </Stack>
  );
}

const CIDR = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d|[12]\d|3[0-2])$/;
const OPEN = ['0.0.0.0/0', '*', 'internet', '::/0'];
export function cidrError(v: string): string | null {
  const t = v.trim();
  if (!t) return 'Enter an address range, for example 203.0.113.0/24';
  if (OPEN.includes(t.toLowerCase())) return 'That is the whole internet — pick a specific range';
  const m = CIDR.exec(t);
  if (!m || m.slice(1, 5).some((o) => Number(o) > 255)) return 'An IPv4 range like 203.0.113.0/24';
  return null;
}

/**
 * What the Bastion search found, said for WHERE it searched (GRANT-1 W5). An express account bound to one resource
 * group searches only that group, so an empty answer there means "none in that group", never "none exists" — a hub
 * Bastion often lives in another group this connection cannot see. Not searched (or a public box): nothing is said.
 */
export function bastionSearchLine(net: Pick<VmNetwork, 'bastionHostsAvailable' | 'bastionSearch'> | null | undefined): string | null {
  if (!net?.bastionHostsAvailable) return null;
  if (net.bastionHostsAvailable.length) return `A Bastion already serves this network: ${net.bastionHostsAvailable.join(', ')}.`;
  if (net.bastionSearch?.kind === 'resource-group') return `No Bastion found in ${net.bastionSearch.resourceGroup}; other resource groups are not visible to this connection.`;
  return net.bastionSearch?.kind === 'subscription' ? 'No Bastion serving this network was found in this subscription.' : 'No Bastion serving this network was found.';
}

function BastionBody({ vm, busy, run }: BodyProps) {
  // Best-effort: a failed read only means nothing is said about existing hosts; the server still checks before creating.
  const net = useLoad<VmNetwork>(() => Promise.resolve().then(() => api.mt.vms.network(vm.id)), [vm.id]);
  const found = bastionSearchLine(net.v);
  // A refusal such as `outside-connection-scope: …` (the box's network is outside the account's resource group) is the
  // server's own sentence and reaches the dialog's error line unchanged (explain()).
  return (
    <SimpleOp busy={busy} label="Add Azure Bastion" onGo={() => run(() => api.mt.vms.provisionBastion(vm.id), 'Azure Bastion is being deployed on this network.')}>
      {found ? <Text size="sm">{found}</Text> : null}
      <Consequence tone="red">Azure Bastion costs about <strong>$140 a month</strong> for the whole network, whether or not anyone connects. One Bastion serves every box on the same network.</Consequence>
    </SimpleOp>
  );
}

function NsgBody({ vm, busy, run }: BodyProps) {
  const net = useLoad<VmNetwork>(() => api.mt.vms.network(vm.id), [vm.id]);
  const [rule, setRule] = useState<string | null>(null);
  const [src, setSrc] = useState('');
  const [me, setMe] = useState<string | null>(null);
  // The caller's own public address, so they can allow themselves without looking it up (a private one is no use here).
  useEffect(() => { api.myIp().then((r) => { if (r.ip && !r.private) setMe(r.ip); }, () => undefined); }, []);
  const rules = net.v?.nsgInbound ?? [];
  const e = src ? cidrError(src) : null;
  return (
    <Stack gap="sm">
      {net.err ? <Text size="sm" c="red">Could not load this box's network rules: {explain(new Error(net.err), vm)}</Text> : null}
      <Select comboboxProps={{ withinPortal: false }} maxDropdownHeight={180} label="Inbound rule" disabled={!net.v} placeholder={net.v ? 'Choose a rule' : 'Loading rules…'} data={rules.map((r) => ({ value: r.name, label: `${r.name} — port ${r.port}, now from ${r.source}` }))} value={rule} onChange={setRule} />
      <TextInput label="Allow connections only from" placeholder="203.0.113.0/24" value={src} onChange={(ev) => setSrc(ev.currentTarget.value)} error={e}
        description={me ? <>Your address is <Code>{me}</Code> — <Button variant="subtle" size="compact-xs" onClick={() => setSrc(`${me}/32`)}>use {me}/32</Button></> : undefined} />
      <Consequence>Connections to this port from anywhere else are refused. If you enter a range that does not include you, you lock yourself out until it is changed again.</Consequence>
      <Group justify="flex-end"><Button loading={busy} disabled={!rule || !src || !!e} onClick={() => rule && void run(() => api.mt.vms.restrictNsg(vm.id, rule, src.trim()), `${rule} now accepts only ${src.trim()}.`)}>Restrict</Button></Group>
    </Stack>
  );
}

function RunCommandBody({ vm, busy, run }: BodyProps) {
  const [script, setScript] = useState('');
  return (
    <Stack gap="sm">
      <Textarea label="Script" description="Runs as root inside the box through the Azure VM agent. The box must be running." autosize minRows={4} maxRows={14} value={script} onChange={(e) => setScript(e.currentTarget.value)}
        error={script.length > 8000 ? 'At most 8000 characters' : null} styles={{ input: { fontFamily: 'var(--mantine-font-family-monospace)' } }} />
      <Consequence>The script runs with full administrator rights on the box. It is recorded in the activity log (its length, not its content).</Consequence>
      <Group justify="flex-end"><Button loading={busy} disabled={!script.trim() || script.length > 8000} onClick={() => void run(() => api.mt.vms.runCommand(vm.id, script), 'The command finished.', (r) => {
        const out = r as { output: string; exitCode: number | null };
        return (
          <Stack gap={6}>
            <Text size="sm" fw={600}>Exit code: {out.exitCode ?? 'not reported'}</Text>
            <Code block style={{ whiteSpace: 'pre-wrap', maxHeight: 320, overflow: 'auto' }}>{out.output || '(no output)'}</Code>
          </Stack>
        );
      })}>Run</Button></Group>
    </Stack>
  );
}

function CloneBody({ vm, busy, run }: BodyProps) {
  const [name, setName] = useState(`${vm.name}-copy`.slice(0, 64));
  const bad = !/^[a-z0-9-]{2,64}$/.test(name);
  return (
    <Stack gap="sm">
      <TextInput label="Name of the new box" value={name} onChange={(e) => setName(e.currentTarget.value.toLowerCase())} error={bad ? 'Lowercase letters, digits and hyphens, 2 to 64 characters' : null} />
      <Consequence>A second box is created from a snapshot of this one: same size, region and disks. It counts toward your plan's box limit and bills like any other box — compute while running; disks and public IP all the time.</Consequence>
      <Group justify="flex-end"><Button loading={busy} disabled={bad} onClick={() => void run(() => api.mt.vms.clone(vm.id, name), `${name} is being created from ${vm.name}.`)}>Clone</Button></Group>
    </Stack>
  );
}

function ProjectBody({ vm, busy, run }: BodyProps) {
  const [project, setProject] = useState(vm.project ?? '');
  const bad = project.trim() !== '' && !/^[A-Za-z0-9_.-]{1,64}$/.test(project.trim());
  return (
    <Stack gap="sm">
      <TextInput label="Project" description="Groups boxes in cost reports and per-project budgets. Leave empty to clear." value={project} onChange={(e) => setProject(e.currentTarget.value)}
        error={bad ? 'Up to 64 letters, digits, dot, dash or underscore' : null} />
      <Group justify="flex-end"><Button loading={busy} disabled={bad} onClick={() => void run(() => api.mt.vms.setProject(vm.id, project.trim()), project.trim() ? `${vm.name} is now in ${project.trim()}.` : `${vm.name} has no project.`)}>Save</Button></Group>
    </Stack>
  );
}

/** GRANT-1 AC3b: a box on an express (Microsoft sign-in) account cannot ask for quota — the server refuses it with this reason. */
export const EXPRESS_QUOTA_EXCLUDED = EXPRESS_EXCLUDED_BUNDLES['quota-request'] ?? '';

function QuotaBody({ vm, busy, run }: BodyProps) {
  const [n, setN] = useState<number | string>('');
  const num = Number(n);
  const bad = !(Number.isInteger(num) && num >= 1 && num <= 10000);
  // Said BEFORE the click for an express account (its subscription access stays read-only); the server's own 403
  // (`capability-unavailable: …`) is still what decides, and reaches the error line unchanged if it is sent anyway.
  const accounts = useLoad(() => Promise.resolve().then(() => api.mt.accounts()), []);
  const express = accounts.v?.find((a) => a.id === vm.accountId)?.source === 'express-app';
  return (
    <Stack gap="sm">
      <NumberInput label={`New spot vCPU limit for ${vm.region}`} min={1} max={10000} value={n} onChange={setN} error={n !== '' && bad ? 'A whole number, 1 to 10000' : null} />
      {express
        ? <Consequence>Not part of this connection: {EXPRESS_QUOTA_EXCLUDED}</Consequence>
        : <Consequence tone="gray">This asks Azure to raise the subscription's regional spot vCPU limit. Azure reviews it separately and may decline; nothing changes here until it approves. A higher limit costs nothing by itself.</Consequence>}
      <Group justify="flex-end"><Button loading={busy} disabled={bad || express} onClick={() => void run(() => api.mt.vms.quotaIncrease(vm.id, num), 'Quota request sent.', (r) => {
        const q = r as { status: string; message: string };
        return <Alert {...ALERT_A11Y} color={q.status === 'submitted' ? 'green' : 'orange'} variant="light" title={q.status === 'submitted' ? 'Request sent' : 'Not sent'}>{q.message}</Alert>;
      })}>Send request</Button></Group>
    </Stack>
  );
}

/**
 * The box's disks and snapshots, read-only — what the Storage operations act on, and what keeps billing while the
 * box is stopped. `version` is bumped by the parent after an operation so the lists refresh.
 */
export function StorageCard({ vm, version }: { vm: MtVm; version: number }) {
  const disks = useLoad(() => api.mt.vms.disks(vm.id), [vm.id, version]);
  const snaps = useLoad(() => api.mt.vms.snapshots(vm.id), [vm.id, version]);
  const money = (v: number | null, cur: string) => (v === null ? '—' : `${cur === 'USD' ? '$' : ''}${v.toFixed(2)}${cur !== 'USD' ? ` ${cur}` : ''}/mo`);
  return (
    <Card withBorder>
      <Text fw={600} mb="xs">Storage</Text>
      {disks.err ? <Text size="sm" c="dimmed">Disks unavailable: {explain(new Error(disks.err), vm)}</Text> : null}
      {disks.v ? (
        <Table.ScrollContainer minWidth={320}>
          <Table>
            <Table.Tbody>
              {disks.v.map((d) => (
                <Table.Tr key={d.id}>
                  <Table.Td><Text size="sm">{d.role === 'os' ? 'OS disk' : `Data disk ${d.lun ?? ''}`}</Text></Table.Td>
                  <Table.Td>
                    <Text size="sm">{d.sizeGiB} GiB · {d.sku}{d.ephemeral ? ' · ephemeral' : ''}</Text>
                    {/* Which key encrypts the data at rest. Quiet by design: the platform key is the default and
                        the common case, so only a missing reading is dimmed (see diskEncryptionLabel). */}
                    <Text size="xs" c={diskEncryptionLabel(d.encryption).dim ? 'dimmed' : undefined}>
                      {diskEncryptionLabel(d.encryption).text}
                    </Text>
                  </Table.Td>
                  <Table.Td ta="right"><Text size="sm">{d.ephemeral ? 'free' : money(d.monthlyCost, d.currency)}</Text></Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        </Table.ScrollContainer>
      ) : null}
      {disks.v?.length ? <Text size="xs" c="dimmed" mt={4}>{DISK_ENCRYPTION_NOTE}</Text> : null}
      <Text size="sm" mt="xs">
        {snaps.v ? `${snaps.v.length} snapshot${snaps.v.length === 1 ? '' : 's'}${snaps.v.length ? ` · up to ${money(snaps.v.reduce((a, s) => a + (s.monthlyCost ?? 0), 0), snaps.v[0].currency)} (they bill only for changed data)` : ''}` : snaps.err ? 'Snapshots unavailable' : ''}
      </Text>
      <Text size="xs" c="dimmed" mt={4}>Disks bill every month, including while the box is stopped.</Text>
    </Card>
  );
}
