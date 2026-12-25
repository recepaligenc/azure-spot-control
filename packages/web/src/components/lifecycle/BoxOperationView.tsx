import { forwardRef, useId, useState } from 'react';
import { Anchor, Button, Group, List, Loader, Modal, Paper, Stack, Table, Text } from '@mantine/core';
import { notifications } from '@mantine/notifications';
import type { BoxOperationV1 } from '@idlezero/contracts';
import { api } from '../../api';
import { viewToPath } from '../../lib/routes';
import {
  azureParts, isRunningNow, KEPT_DISKS_ANCHOR, KEPT_DISKS_HEADING_ID, KEPT_DISKS_LEAD, KEPT_DISKS_SENTENCE, LOCKED_LINE, opPresentation,
  partPhrase, PARTS_NOT_LISTED, retryLine, SEE_KEPT_DISKS,
} from './rules';

/**
 * ONE renderer for a delete operation's actions and parts (LIFE-1 W6, design §1 step 6 and §2): the immediate result
 * of a Delete, the box page's "unfinished delete" view and the Box operations card all use these, so they cannot
 * differ. Actions are EXACTLY the server's `allowed` — nothing more is offered, nothing it allows is hidden.
 *
 * Every TEXT about the operation comes from `opPresentation` (rules.ts, REQ-BOXOPS-VIEW plan §2b): the server's
 * `summary` is rendered nowhere, and a step's recorded `reason` appears only in the Details column "Recorded at
 * deletion".
 */

export { azureParts };

/** Where the Kept disks card lives: the Boxes list, at the card's anchor (the app's own path for that screen). */
const KEPT_DISKS_HREF = `${viewToPath('boxes')}#${KEPT_DISKS_ANCHOR}`;

/** True while the page's address asks for the Kept disks card (`#kept-disks`) and nothing has consumed it yet. */
export function keptDisksHashPending(): boolean {
  return window.location.hash === `#${KEPT_DISKS_ANCHOR}`;
}

/**
 * Moves focus to the Kept disks card's heading (the browser scrolls to it) when the page's address points at the card,
 * then drops that anchor from the address so a later visit to the Boxes screen does not jump again. False when the card
 * is not on screen (yet).
 */
export function consumeKeptDisksHash(): boolean {
  if (!keptDisksHashPending()) return false;
  const heading = document.getElementById(KEPT_DISKS_HEADING_ID);
  if (!heading) return false;
  heading.focus();
  window.history.replaceState({}, '', `${window.location.pathname}${window.location.search}`);
  return true;
}

/**
 * "see Kept disks": a real link to the Kept disks card. The app has no router library — it routes on the address and
 * `popstate` (SaasShell) — so a plain click goes there the same way the rest of the app does (no page reload), while a
 * modified click (new tab) keeps the browser's own behaviour and the href works as an ordinary link.
 */
export function KeptDisksLink() {
  return (
    <Anchor
      href={KEPT_DISKS_HREF}
      aria-label="See Kept disks"
      inherit
      onClick={(e) => {
        if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
        e.preventDefault();
        window.history.pushState({}, '', KEPT_DISKS_HREF);
        window.dispatchEvent(new PopStateEvent('popstate')); // SaasShell routes on popstate
        consumeKeptDisksHash(); // already on the Boxes screen: jump now; otherwise the card does it when it appears
      }}
    >
      {SEE_KEPT_DISKS}
    </Anchor>
  );
}

/** A summary line; the §2b sentence "Kept data disks: see Kept disks." keeps its exact text, with "see Kept disks" as the link. */
export function SummaryText({ text }: { text: string }) {
  const at = text.indexOf(KEPT_DISKS_SENTENCE);
  if (at < 0) return <>{text}</>;
  return <>{text.slice(0, at)}{KEPT_DISKS_LEAD}<KeptDisksLink />.{text.slice(at + KEPT_DISKS_SENTENCE.length)}</>;
}

export function PartsTable({ op }: { op: BoxOperationV1 }) {
  const { parts } = opPresentation(op);
  if (parts.length === 0) return <Text size="xs" c="dimmed">{PARTS_NOT_LISTED}</Text>;
  return (
    <Table.ScrollContainer minWidth={420}>
      <Table fz="xs" verticalSpacing={4}>
        <Table.Thead>
          <Table.Tr>
            <Table.Th scope="col">Part</Table.Th><Table.Th scope="col">Name</Table.Th><Table.Th scope="col">Status</Table.Th>
            <Table.Th scope="col">Recorded at deletion</Table.Th><Table.Th scope="col">Per month</Table.Th>
          </Table.Tr>
        </Table.Thead>
        <Table.Tbody>
          {parts.map((p, i) => (
            <Table.Tr key={`${p.step.kind}-${p.name}-${i}`}>
              <Table.Td>{p.kindLabel}</Table.Td>
              <Table.Td style={{ wordBreak: 'break-all' }}>{p.name}</Table.Td>
              <Table.Td>{p.label}</Table.Td>
              <Table.Td>{p.recorded ?? '—'}</Table.Td>
              {/* no price from the delete record is ever shown (it records none, LIVE-F4) */}
              <Table.Td>{p.perMonth === SEE_KEPT_DISKS ? <KeptDisksLink /> : p.perMonth}</Table.Td>
            </Table.Tr>
          ))}
        </Table.Tbody>
      </Table>
    </Table.ScrollContainer>
  );
}

type Act = 'resume' | 'cancel' | 'acknowledge';

/** Resume / Cancel / Acknowledge exactly per `allowed`; Cancel and Acknowledge confirm first. */
export function OpActions({ op, onChanged, onStart }: {
  op: BoxOperationV1; onChanged: (next: BoxOperationV1 | null) => void;
  /** Called as the request goes out, so the caller can void answers that started before it (W6-R2-H1). */
  onStart?: () => void;
}) {
  const [busy, setBusy] = useState<Act | null>(null);
  const [confirm, setConfirm] = useState<Act | null>(null);
  const run = async (a: Act) => {
    setBusy(a);
    onStart?.();
    try {
      const next = await (a === 'resume' ? api.mt.boxOperations.resume(op.id) : a === 'cancel' ? api.mt.boxOperations.cancel(op.id) : api.mt.boxOperations.acknowledge(op.id));
      setConfirm(null);
      onChanged(next);
    } catch (e) {
      notifications.show({ color: 'red', title: `Could not ${a} the delete of ${op.boxName}`, message: e instanceof Error ? e.message : 'the request failed' });
      onChanged(null); // re-read: the refusal usually means it changed meanwhile
    } finally {
      setBusy(null);
    }
  };
  const { resume, cancel, acknowledge } = op.allowed;
  if (!resume && !cancel && !acknowledge) return null;
  const toAccept = opPresentation(op).parts.filter((p) => p.step.status === 'failed' || p.step.status === 'not-run');
  return (
    <>
      <Group gap="xs">
        {resume ? <Button size="xs" loading={busy === 'resume'} disabled={!!busy} onClick={() => void run('resume')}>Resume</Button> : null}
        {cancel ? <Button size="xs" variant="default" disabled={!!busy} onClick={() => setConfirm('cancel')}>Cancel the delete</Button> : null}
        {acknowledge ? <Button size="xs" variant="default" color="orange" disabled={!!busy} onClick={() => setConfirm('acknowledge')}>Accept leftovers…</Button> : null}
      </Group>
      <Modal opened={confirm === 'cancel'} onClose={() => setConfirm(null)} title={`Cancel the delete of ${op.boxName}?`}>
        <Stack gap="sm">
          <Text size="sm">If the app confirms that nothing has been sent to Azure yet, it stops the delete and unlocks the box, which is left as it was. If it cannot confirm that, it refuses and tells you.</Text>
          <Group justify="flex-end">
            <Button variant="default" onClick={() => setConfirm(null)}>Keep the delete</Button>
            <Button color="red" loading={busy === 'cancel'} onClick={() => void run('cancel')}>Cancel the delete</Button>
          </Group>
        </Stack>
      </Modal>
      <Modal opened={confirm === 'acknowledge'} onClose={() => setConfirm(null)} title={`Accept the leftovers of ${op.boxName}?`}>
        <Stack gap="sm">
          <Text size="sm">The app stops trying to clean up the parts listed below. Some of them may still be in Azure and may bill — check in Azure.</Text>
          {toAccept.length ? (
            <List size="sm" spacing={2}>
              {toAccept.map((p, i) => <List.Item key={`${p.name}-${i}`}>{partPhrase(p)}</List.Item>)}
            </List>
          ) : null}
          <Group justify="flex-end">
            <Button variant="default" onClick={() => setConfirm(null)}>Not now</Button>
            <Button color="orange" loading={busy === 'acknowledge'} onClick={() => void run('acknowledge')}>Accept leftovers</Button>
          </Group>
        </Stack>
      </Modal>
    </>
  );
}

/**
 * A delete's result, in place (design §1 step 6), worded by `opPresentation`: blue in progress, grey deleted, amber
 * deleted with parts to check, red delete failed, orange not confirmed. The heading takes focus when it appears, so a
 * screen-reader user hears the outcome (§4.5).
 */
export const OpResult = forwardRef<HTMLHeadingElement, {
  op: BoxOperationV1; onChanged: (next: BoxOperationV1 | null) => void; onActionStart?: () => void; footer?: React.ReactNode;
}>(
  function OpResult({ op, onChanged, onActionStart, footer }, headingRef) {
    const view = opPresentation(op);
    // an attempt running right now is progress, not a failure: a polite status and a loader (review W6-H6)
    const running = isRunningNow(op);
    const retry = retryLine(op);
    const titleId = useId();
    return (
      // A Paper, not Mantine's Alert: Alert always forces role="alert", which would announce a finished or running
      // delete as an alarm (design §6: status for progress/success, alert for failure/unknown). The tone stays visible
      // through the border and tint; the words carry the state.
      <Paper withBorder p="sm" role={view.group === 'deleted' || running ? 'status' : 'alert'} aria-labelledby={titleId}
        style={{ borderColor: `var(--mantine-color-${view.tone}-4)`, background: `var(--mantine-color-${view.tone}-0)` }}>
        <Group gap="xs" wrap="nowrap" mb={6}>
          {running ? <Loader size="xs" aria-hidden /> : null}
          <Text component="h3" id={titleId} fz="sm" fw={700} ref={headingRef} tabIndex={-1}>{view.heading}</Text>
        </Group>
        <Stack gap={6}>
          <Text size="sm"><SummaryText text={view.summary} /></Text>
          {view.bookkeepingLine ? <Text size="sm">{view.bookkeepingLine}</Text> : null}
          {view.group === 'in-progress' ? <PartsTable op={op} /> : view.notRemoved.length ? (
            <>
              <Text size="sm" fw={600}>Removal not confirmed for</Text>
              <List size="sm" spacing={2}>
                {view.notRemoved.map((p, i) => <List.Item key={`${p.name}-${i}`}>{partPhrase(p)}</List.Item>)}
              </List>
            </>
          ) : null}
          {retry ? <Text size="xs">{retry}</Text> : null}
          {view.group === 'in-progress' ? <Text size="xs" fw={600}>{LOCKED_LINE}</Text> : null}
          <OpActions op={op} onChanged={onChanged} onStart={onActionStart} />
          {footer}
        </Stack>
      </Paper>
    );
  },
);
