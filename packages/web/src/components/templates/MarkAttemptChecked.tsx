import { useState } from 'react';
import { Alert, Button, Group, Modal, Stack, Text } from '@mantine/core';
import type { MarkAttemptCheckedResultV1 } from '@idlezero/contracts';
import { api } from '../../api';
import { ALERT_A11Y } from '../alert-a11y';

/**
 * What the owner reads before "Mark as checked in Azure" — word for word the api's `CHECKED_IN_AZURE_CONSEQUENCE`
 * (create-attempts.service.ts), which the audit row also records. The mock layer carries the same sentence.
 */
export const CHECKED_IN_AZURE_CONSEQUENCE =
  'The app stops listing this attempt and frees its own bookkeeping. Nothing in Azure changes: any resource you saw there — '
  + 'a VM, a disk, a public IP — stays yours to delete, and a disk or public IP keeps billing until you do.';

/**
 * The audited operator action for a create that was given up before it was confirmed (design §3.2: closed "only by evidence or the audited
 * operator action — never by time"). A LIGHT confirm, no typed name: nothing is destroyed and nothing in Azure changes, only the app's own
 * record closes. The api re-checks (org-admin; this org's record; only a given-up attempt) and a refusal (404 / 409) is shown here in the
 * server's words. The caller decides who may see the button (org-admin — the route's role) and what a success does.
 */
export function MarkAttemptChecked({ requestId, name, size = 'compact-xs', onChecked, onRefused }: {
  requestId: string;
  name: string;
  size?: 'compact-xs' | 'xs' | 'sm';
  /** The attempt is closed (`already: true` = it had been closed before this press). The caller re-reads what it shows. */
  onChecked: (result: MarkAttemptCheckedResultV1) => void;
  /** The server refused (the offer was stale): the caller may re-read; the reason stays in the dialog. */
  onRefused?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const close = () => { if (!busy) { setOpen(false); setErr(null); } };
  const go = async () => {
    setBusy(true); setErr(null);
    try {
      const result = await api.mt.vms.attempts.markChecked(requestId);
      setOpen(false);
      onChecked(result);
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'the check could not be recorded');
      onRefused?.();
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <Button size={size} variant="default" onClick={() => setOpen(true)} aria-label={`Mark the create of ${name} as checked in Azure`}>Mark as checked in Azure…</Button>
      {open ? (
        <Modal opened onClose={close} title={`Mark the create of ${name} as checked in Azure`}>
          <Stack gap="sm">
            <Text size="sm">Use this after you looked in Azure yourself.</Text>
            <Text size="sm">{CHECKED_IN_AZURE_CONSEQUENCE}</Text>
            {err ? <Alert {...ALERT_A11Y} color="red" variant="light" title="It was not marked as checked">{err}</Alert> : null}
            <Group justify="flex-end">
              <Button variant="default" onClick={close} disabled={busy}>Cancel</Button>
              <Button loading={busy} onClick={() => void go()}>Mark as checked</Button>
            </Group>
          </Stack>
        </Modal>
      ) : null}
    </>
  );
}
