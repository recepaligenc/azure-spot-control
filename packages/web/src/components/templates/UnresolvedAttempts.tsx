import { CompleteLandedAttempt } from './CompleteLandedAttempt';
import { useState } from 'react';
import { Alert, Group, List, Stack, Text } from '@mantine/core';
import type { MtVm } from '../../api';
import { ALERT_A11Y } from '../alert-a11y';
import { MarkAttemptChecked } from './MarkAttemptChecked';

/**
 * Unresolved create attempts (design §3.3): a create that left parts in Azure (`compensation-unresolved`) or a box that
 * landed without a part you asked for (`landed-incomplete`). They are listed with their EXACT parts. Dismiss hides a line
 * in THIS browser only — the row is resolved by the server, never by Dismiss.
 *
 * A create that was GIVEN UP before Azure confirmed it (the api's `reaped-unresolved` record) rides on the same list as a row with the id
 * `reaped:<requestId>` (api `CreateJourneyService.reapedRows`). An org-admin (the route's role; `canMarkChecked`) can close it after looking in
 * Azure with "Mark as checked in Azure…" — audited, nothing in Azure changes. Everyone else sees the line without the button.
 */
const DISMISS_KEY = 'idlezero.templates.dismissedAttempts.v1';

function readDismissed(): string[] {
  try {
    const raw = localStorage.getItem(DISMISS_KEY);
    const v: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

const lineId = (v: MtVm): string => `${v.createRequestId ?? v.id}:${v.createState ?? ''}`;

/** The api serves a given-up (`reaped-unresolved`) attempt as a box-list row whose id is `reaped:<requestId>`. */
export const isReapedAttemptRow = (v: Pick<MtVm, 'id'>): boolean => v.id.startsWith('reaped:');

export function UnresolvedAttempts({ boxes, canMarkChecked = false, onChecked }: {
  boxes: MtVm[];
  /** org-admin only (the route's role): offers "Mark as checked in Azure…" on a given-up attempt. */
  canMarkChecked?: boolean;
  /** The caller re-reads the box list after an attempt was closed (or the server refused: the offer was stale). */
  onChecked?: () => void;
}) {
  const [dismissed, setDismissed] = useState<string[]>(readDismissed);
  const [checkedNote, setCheckedNote] = useState<string | null>(null);
  const open = boxes.filter((v) => v.createState && !dismissed.includes(lineId(v)));
  const note = checkedNote ? <Text size="sm" role="status">{checkedNote}</Text> : null;
  if (open.length === 0) return note;
  const dismiss = (id: string) => {
    const next = [...dismissed, id];
    setDismissed(next);
    try { localStorage.setItem(DISMISS_KEY, JSON.stringify(next)); } catch { /* hiding is a convenience; the line returns on reload */ }
  };
  return (
    <Stack gap="xs" aria-label="Unresolved create attempts">
      {note}
      {open.map((v) => {
        const parts = v.createLeftovers ?? [];
        const incomplete = v.createState === 'landed-incomplete';
        return (
          <Alert key={lineId(v)} {...ALERT_A11Y} color="yellow" withCloseButton onClose={() => dismiss(lineId(v))}
            title={incomplete ? `${v.name} was created, but not everything you asked for is confirmed` : `Create of ${v.name} left parts in Azure`}>
            <Stack gap={4}>
              <Text size="sm">
                {incomplete
                  ? 'The box exists and can be used. These parts are not confirmed — check them in Azure:'
                  : 'These parts are not proven removed — check them in Azure or under Kept disks:'}
              </Text>
              {parts.length ? (
                <List size="sm" spacing={2}>
                  {parts.map((p, i) => <List.Item key={`${p.id}-${i}`}>{p.kind} <b>{p.name}</b> — {p.status === 'removed' ? 'removed' : p.status === 'failed' ? 'removal failed' : 'not confirmed'}</List.Item>)}
                </List>
              ) : null}
              <Text size="xs" c="dimmed">Dismiss only hides this line in this browser; the app keeps checking and clears it when it is resolved.</Text>
              {canMarkChecked && incomplete && v.createRequestId ? <CompleteLandedAttempt requestId={v.createRequestId} name={v.name} onRefused={onChecked}
                onComplete={result => { setCheckedNote(result.completion.kind === 'operator-attested' ? `You accepted completion of ${v.name} by operator attestation. Azure resources remain unchanged.` : `Completion of ${v.name} was verified in Azure.`); onChecked?.(); }} /> : null}
              {canMarkChecked && isReapedAttemptRow(v) && v.createRequestId ? (
                <Group gap="xs" mt={4}>
                  <MarkAttemptChecked requestId={v.createRequestId} name={v.name} onRefused={onChecked}
                    onChecked={(r) => {
                      setCheckedNote(r.already ? `The attempt of ${v.name} was already closed — the list is up to date.` : `You marked the attempt of ${v.name} as checked in Azure. Nothing in Azure changed — what you saw there stays yours to delete.`);
                      onChecked?.();
                    }} />
                </Group>
              ) : null}
            </Stack>
          </Alert>
        );
      })}
    </Stack>
  );
}
