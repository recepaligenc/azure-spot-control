import { useState } from 'react';
import { Alert, Button, Group, List, Modal, Stack, Text, Textarea } from '@mantine/core';
import type { CompleteLandedAttemptResultV1, CreateAttemptStatusResolvedV1 } from '@idlezero/contracts';
import { api } from '../../api';
import { ALERT_A11Y } from '../alert-a11y';

export function CompleteLandedAttempt({ requestId, name, onComplete, onRefused }: {
  requestId: string; name: string; onComplete: (result: CompleteLandedAttemptResultV1) => void; onRefused?: () => void;
}) {
  const [open, setOpen] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState<string | null>(null);
  const [snapshot, setSnapshot] = useState<CreateAttemptStatusResolvedV1 | null>(null), [reason, setReason] = useState('');
  const read = async () => {
    const current = await api.mt.vms.attempt(requestId);
    if (current.state !== 'landed-incomplete' || !current.completionRevision) throw new Error('The attempt changed. Refresh and review its current status.');
    return current;
  };
  const verify = async () => {
    setBusy(true); setError(null);
    try { const current = await read(); onComplete(await api.mt.vms.attempts.verifyComplete(requestId, current.completionRevision!)); }
    catch (e) { setError(e instanceof Error ? e.message : 'Verification could not be completed'); onRefused?.(); }
    finally { setBusy(false); }
  };
  const showAttestation = async () => {
    setOpen(true); setSnapshot(null); setReason(''); setError(null); setBusy(true);
    try { setSnapshot(await read()); }
    catch (e) { setError(e instanceof Error ? e.message : 'The current attempt could not be read'); onRefused?.(); }
    finally { setBusy(false); }
  };
  const attest = async () => {
    if (!snapshot?.completionRevision || !reason.trim()) return;
    setBusy(true); setError(null);
    try { const result = await api.mt.vms.attempts.attestComplete(requestId, snapshot.completionRevision, reason.trim()); setOpen(false); onComplete(result); }
    catch (e) { setError(e instanceof Error ? e.message : 'The attestation could not be recorded'); onRefused?.(); }
    finally { setBusy(false); }
  };
  return <Stack gap="xs">
    {!open && error ? <Alert {...ALERT_A11Y} color="red" title="Completion remains open">{error}</Alert> : null}
    <Group>
      <Button size="compact-xs" variant="default" loading={busy && !open} disabled={busy} onClick={() => void verify()}>Verify completion in Azure</Button>
      <Button size="compact-xs" variant="default" disabled={busy} onClick={() => void showAttestation()}>Accept completion yourself…</Button>
    </Group>
    {open ? <Modal opened title={`Accept completion of ${name}`} onClose={() => { if (!busy) setOpen(false); }}>
      <Stack>
        <Text>You accept these unconfirmed parts and close this attempt with an operator attestation. Your reason is recorded in the audit history.</Text>
        <Text>A previously accepted attach may still finish. Check the disk’s current attachment in Azure before accepting completion.</Text>
        <Text>The app consumes this attempt’s reserved template reference and releases its disk hold. Azure resources remain unchanged.</Text>
        {snapshot?.leftovers.length ? <List>{snapshot.leftovers.map((part, i) => <List.Item key={i}>{part.kind}: {part.name} — {part.status}</List.Item>)}</List> : null}
        <Textarea label="Reason for accepting completion" value={reason} onChange={e => setReason(e.currentTarget.value)} maxLength={1000} required disabled={busy} />
        {error ? <Alert {...ALERT_A11Y} color="red" title="Completion remains open">{error}</Alert> : null}
        <Group justify="flex-end"><Button variant="default" disabled={busy} onClick={() => setOpen(false)}>Cancel</Button><Button loading={busy} disabled={!snapshot || !reason.trim()} onClick={() => void attest()}>Record my attestation</Button></Group>
      </Stack>
    </Modal> : null}
  </Stack>;
}
