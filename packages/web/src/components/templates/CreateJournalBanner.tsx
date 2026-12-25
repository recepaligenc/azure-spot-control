import { CompleteLandedAttempt } from './CompleteLandedAttempt';
import { useEffect, useRef, useState } from 'react';
import { Alert, Button, Card, Group, List, Loader, Stack, Text } from '@mantine/core';
import type { CreateAttemptStatusV1 } from '@idlezero/contracts';
import { ApiError, api } from '../../api';
import { journalVerdict, type CreateJournalV1 } from '../../lib/createJournal';
import { ALERT_A11Y } from '../alert-a11y';
import { MarkAttemptChecked } from './MarkAttemptChecked';

/** How often a still-open attempt is read again (design §3.3 (b): 10 s). */
export const JOURNAL_POLL_MS = 10_000;

/** How a resumed journal ended. `succeeded` carries the box; the others return the form to the person. */
export type JournalEnd =
  | { kind: 'succeeded'; boxId: string | null; name: string }
  | { kind: 'failed-safely' }
  /** The owner marked a given-up attempt as checked in Azure (org-admin; audited): the record is closed and the form is editable again. */
  | { kind: 'checked' }
  | { kind: 'none'; message: string };

const LEFTOVER_STATUS = { removed: 'removed', failed: 'removal failed', unknown: 'not confirmed' } as const;

/**
 * "Your earlier create of <name> is being confirmed" (REQ-BOX-TEMPLATE design §3.3 (b)). Shown INSTEAD of the form while a
 * create attempt is open: no prefill, no new submission, nothing that could start a second machine. It reads
 * `GET mt/vms/attempts/:requestId` and acts on the answer:
 *  - succeeded → the journal closes and the box is shown; failed-safely → the journal closes, the form is editable;
 *  - pending / timed-out → keep waiting; unresolved / landed-incomplete → the exact parts, keep waiting (the server settles it);
 *  - deleted / reaped → terminal: "Start a new create" (a NEW id — a new machine) closes the journal; a reaped attempt can also be closed with
 *    "Mark as checked in Azure…" (this screen is org-admin only, like the route) — audited, nothing in Azure changes;
 *  - 404 = "not reserved yet", never terminal → the SAME journaled submission is sent again with the SAME id (the server dedupes).
 */
export function CreateJournalBanner({ journal, onEnd, onStartNew, pollMs = JOURNAL_POLL_MS }: {
  journal: CreateJournalV1;
  onEnd: (end: JournalEnd) => void;
  /** The explicit "Start a new create": closes the journal; the next submit mints a new id. */
  onStartNew: () => void;
  pollMs?: number;
}) {
  const [status, setStatus] = useState<CreateAttemptStatusV1 | null>(null);
  const [readErr, setReadErr] = useState<string | null>(null);
  const [replayNote, setReplayNote] = useState<string | null>(null);
  const onEndRef = useRef(onEnd);
  onEndRef.current = onEnd;

  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const again = () => { if (alive) timer = setTimeout(() => { void tick(); }, pollMs); };
    async function tick(): Promise<void> {
      let st: CreateAttemptStatusV1 | null = null;
      try {
        st = await api.mt.vms.attempt(journal.requestId);
        if (!alive) return;
        setReadErr(null);
      } catch (e) {
        if (!alive) return;
        if (e instanceof ApiError && e.status === 404) {
          // Not reserved yet (or the answer was lost before the reservation): retry THE SAME submission with THE SAME id.
          setReadErr(null);
          try {
            const box = await api.mt.vms.create(journal.payload);
            if (alive) onEndRef.current({ kind: 'succeeded', boxId: box?.id ?? null, name: journal.name });
            return;
          } catch (re) {
            if (!alive) return;
            if (journalVerdict(re) === 'none') { onEndRef.current({ kind: 'none', message: re instanceof Error ? re.message : 'the create was rejected' }); return; }
            setReplayNote(re instanceof Error ? re.message : 'the create could not be sent again');
            again();
            return;
          }
        }
        setReadErr(e instanceof Error ? e.message : 'the read failed');
        again();
        return;
      }
      setStatus(st);
      setReplayNote(null);
      if (st.state === 'succeeded') { onEndRef.current({ kind: 'succeeded', boxId: st.boxId, name: journal.name }); return; }
      if (st.state === 'failed-safely') { onEndRef.current({ kind: 'failed-safely' }); return; }
      if (st.state === 'deleted' || st.state === 'reaped-unresolved') return; // terminal: the person decides (Start a new create)
      again();
    }
    void tick();
    return () => { alive = false; if (timer) clearTimeout(timer); };
  }, [journal, pollMs]);

  const terminal = status?.state === 'deleted' || status?.state === 'reaped-unresolved';
  const parts = status?.leftovers ?? [];
  return (
    <Card withBorder maw={620} mx="auto" aria-label="Create being confirmed">
      <Stack gap="sm">
        <Group gap="xs" wrap="nowrap">
          {terminal ? null : <Loader size="sm" aria-hidden />}
          <Text fw={600} role="status">Your earlier create of {journal.name} is being confirmed</Text>
        </Group>
        {!status ? <Text size="sm" c="dimmed">Reading what happened to it. Nothing new is started while this is open.</Text> : null}
        {status && (status.state === 'pending' || status.state === 'timed-out') ? (
          <Text size="sm">Azure’s answer is late or was lost. The app is still confirming whether the machine was created — it will not start a second one on its own.</Text>
        ) : null}
        {status?.state === 'compensation-unresolved' ? (
          <Alert {...ALERT_A11Y} color="yellow" title="The create failed and left parts that are not proven removed">
            <Text size="sm">Check these in Azure or under Kept disks. The app keeps checking and will clear this when they are settled.</Text>
          </Alert>
        ) : null}
        {status?.state === 'landed-incomplete' ? (
          <Alert {...ALERT_A11Y} color="yellow" title="The box exists, but a part you asked for is not confirmed">
            <Text size="sm">The box can be used — see it on the Boxes page. The app keeps checking the parts listed below.</Text>
          </Alert>
        ) : null}
        {status?.state === 'deleted' ? <Text size="sm">The box this create produced was deleted afterwards. A new create starts a new machine.</Text> : null}
        {status?.state === 'reaped-unresolved' ? (
          <Alert {...ALERT_A11Y} color="yellow" title="This create was given up before it was confirmed">
            <Text size="sm">A new create is a new machine. If the old attempt still lands, it appears on the Boxes page as a discovered box.</Text>
          </Alert>
        ) : null}
        {parts.length ? (
          <List size="sm" spacing={2} aria-label="Parts of this create">
            {parts.map((p, i) => <List.Item key={`${p.id}-${i}`}>{p.kind} <b>{p.name}</b> — {LEFTOVER_STATUS[p.status]}</List.Item>)}
          </List>
        ) : null}
        {readErr ? <Text size="sm" c="red.8" role="alert">Could not read the status: {readErr} — trying again.</Text> : null}
        {replayNote ? <Text size="sm" c="red.8" role="alert">Sending it again did not work: {replayNote} — trying again.</Text> : null}
        {status?.state === 'landed-incomplete' ? <CompleteLandedAttempt requestId={journal.requestId} name={journal.name}
          onComplete={result => onEndRef.current({ kind: 'succeeded', boxId: result.boxId, name: journal.name })} /> : null}
        {terminal ? (
          <Group>
            <Button variant="default" onClick={onStartNew}>Start a new create</Button>
            {status?.state === 'reaped-unresolved' ? (
              <MarkAttemptChecked requestId={journal.requestId} name={journal.name} size="sm" onChecked={() => onEndRef.current({ kind: 'checked' })} />
            ) : null}
          </Group>
        ) : null}
      </Stack>
    </Card>
  );
}
