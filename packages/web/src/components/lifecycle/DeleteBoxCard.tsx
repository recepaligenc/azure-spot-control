import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, Button, Card, Group, List, Loader, Radio, Stack, Text } from '@mantine/core';
import { notifications } from '@mantine/notifications';
import type { BoxOperationV1, DataDiskChoiceV1, DeleteBoxInputV1, VmDisk } from '@idlezero/contracts';
import { api, ApiError, type MtVm } from '../../api';
import { ALERT_A11Y } from '../alert-a11y';
import { TypedNameConfirm } from '../TypedNameConfirm';
import { newRequestId } from '../../lib/createJournal';
import { OpResult } from './BoxOperationView';
import { SaveAsTemplate, useTemplateSave, type TemplateSave, type TemplateSavePlan } from './SaveAsTemplate';
import { groupCost, isMockBox, isOpenOp, isRunningNow, reuseNote } from './rules';

/**
 * DANGER ZONE — delete a box (LIFE-1 W6, design §1). org-admin only (the caller gates on role). Irreversible, so it
 * sits behind the type-the-name confirm (§4.0 canon table 4).
 *
 * First it looks for an UNFINISHED delete of this box: a refresh or a lost response never loses a running delete, and
 * a failed lookup keeps Delete disabled — a failed read is never read as "none". A real box then says exactly what
 * Delete covers, asks what happens to the data disks the app created (no preselection), lists the ones it did not
 * create as staying, and shows the result in place. A demo box only loses its record.
 */
type Lookup = { s: 'loading' } | { s: 'error'; m: string } | { s: 'ok' };
type Phase = { p: 'idle' } | { p: 'confirm' } | { p: 'sending' };

export function DeleteBoxCard({ vm, onDeleted }: { vm: MtVm; onDeleted: () => void }) {
  const mock = isMockBox(vm);
  const [lookup, setLookup] = useState<Lookup>({ s: 'loading' });
  const [phase, setPhase] = useState<Phase>({ p: 'idle' });
  // the delete operation on show: an unfinished one found on arrival, or the one this Delete just started
  const [follow, setFollow] = useState<BoxOperationV1 | null>(null);
  const [err, setErr] = useState<string | null>(null);
  // A delete was SUBMITTED from this card. The fact lives here, not in RealConfirm: a failed send remounts RealConfirm,
  // and a lost answer after the server accepted the delete does not prove that nothing started (plan §2b, R8-03/R9-02).
  const [submitted, setSubmitted] = useState(false);
  // REQ-BOX-TEMPLATE: "Save this box's settings as a template". The save is sent BEFORE the delete; the template it
  // answers with is the receipt the delete then carries. `saved` = the template that was saved from this box (shown in
  // every delete outcome).
  const save = useTemplateSave(vm);
  const [saved, setSaved] = useState<{ id: string; name: string } | null>(null);
  const saveRequest = useRef<{ key: string; id: string } | null>(null); // one id per (name, choice): a retried save finds the first
  const headingRef = useRef<HTMLHeadingElement>(null);
  const focusNext = useRef(false); // only a person's action moves focus — never a poll (design §6)
  // Bumped by every person action AND every switch of what is followed (Close, a new lookup): an answer that started
  // before it — a poll, an action's response, a lookup — is stale and dropped (review W6-H2, round 2 W6-R2-H1).
  const gen = useRef(0);
  const actionGen = useRef(-1); // the generation an action started at: its response applies only if nothing came after
  const followRef = useRef<BoxOperationV1 | null>(null);
  followRef.current = follow;
  // the last poll failure: a NEW object per failure re-schedules the next poll (one failure never stops following —
  // W6-H1); "not found" is permanent, so polling stops and the page says so (W6-R2-H4)
  const [pollErr, setPollErr] = useState<{ m: string; gone: boolean } | null>(null);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  const find = useCallback(() => {
    const g = ++gen.current;
    setLookup({ s: 'loading' });
    return api.mt.boxOperations.list().then(
      (ops) => {
        if (!alive.current || g !== gen.current) return;
        setLookup({ s: 'ok' });
        setPollErr(null);
        setFollow(ops.find((o) => o.boxId === vm.id && isOpenOp(o)) ?? null);
      },
      (e: unknown) => { if (alive.current && g === gen.current) setLookup({ s: 'error', m: e instanceof Error ? e.message : 'the read failed' }); },
    );
  }, [vm.id]);
  useEffect(() => { if (!mock) void find(); }, [find, mock]);

  const pollFailed = (e: unknown) => setPollErr({ m: e instanceof Error ? e.message : 'the read failed', gone: e instanceof ApiError && e.status === 404 });

  // follow an unfinished delete: every 5 s while an attempt runs, every 30 s while unresolved — so an automatic retry
  // that finishes it is seen here too. A failed poll keeps the last state, says so, and the next tick tries again.
  useEffect(() => {
    if (!follow || !isOpenOp(follow) || pollErr?.gone) return undefined;
    const g = gen.current;
    const t = setTimeout(() => {
      api.mt.boxOperations.get(follow.id).then(
        (op) => { if (alive.current && g === gen.current) { setPollErr(null); setFollow(op); } },
        (e: unknown) => { if (alive.current && g === gen.current) pollFailed(e); },
      );
    }, isRunningNow(follow) ? 5_000 : 30_000);
    return () => clearTimeout(t);
  }, [follow, pollErr]);

  useEffect(() => {
    if (follow && focusNext.current) { focusNext.current = false; headingRef.current?.focus(); }
  }, [follow]);

  const onActionStart = () => { actionGen.current = ++gen.current; };
  const onOpChanged = (next: BoxOperationV1 | null) => {
    // While an action is pending nothing else can change what is followed: older polls are void from the moment it
    // starts (tested), and Close appears only on a failed result. These two checks GUARD that invariant — an answer
    // is applied only if no newer generation began and it is about the delete still on show — rather than handle a
    // path the screen can reach today (a break of them alone is not caught, recorded in the W6 build review log).
    if (actionGen.current !== gen.current) return;
    const shown = followRef.current;
    if (!shown) return;
    focusNext.current = true;
    if (next) { if (next.id === shown.id) { setPollErr(null); setFollow(next); } return; }
    const g = gen.current;
    api.mt.boxOperations.get(shown.id).then(
      (op) => { if (alive.current && g === gen.current) { setPollErr(null); setFollow(op); } },
      // the action's own refresh failed: its focus intent ends here — a later poll never moves focus (W6-R3-H1)
      (e: unknown) => { if (alive.current && g === gen.current) { focusNext.current = false; pollFailed(e); } },
    );
  };

  const send = async (dataDisks: DataDiskChoiceV1 | undefined, dataDiskIds: DeleteBoxInputV1['dataDiskIds']) => {
    setPhase({ p: 'sending' }); setErr(null);
    // Save first (design §3.3): a template that cannot be saved means NOTHING is deleted, and the dialog says so.
    let receipt = saved ? { templateId: saved.id } : null;
    const plan: TemplateSavePlan | null = save.plan;
    if (plan && !saved) {
      const choice = dataDisks ?? 'none';
      const key = `${plan.name}|${choice}|${JSON.stringify(plan.sshKey)}`;
      if (saveRequest.current?.key !== key) saveRequest.current = { key, id: newRequestId() };
      try {
        const t = await api.mt.boxTemplates.create({ boxId: vm.id, name: plan.name, requestId: saveRequest.current.id, dataDiskChoice: choice, sshKey: plan.sshKey });
        setSaved({ id: t.id, name: t.name });
        receipt = { templateId: t.id };
      } catch (e) {
        setErr(`The template could not be saved, so nothing was deleted: ${e instanceof Error ? e.message : 'the save failed'}`);
        setPhase({ p: 'confirm' });
        return;
      }
    }
    setSubmitted(true);
    try {
      const op = await api.mt.vms.remove(vm.id, { ...(dataDisks ? { dataDisks } : {}), ...(dataDiskIds ? { dataDiskIds } : {}), ...(receipt ? { templateReceipt: receipt } : {}) });
      if (!op) { // a demo box: 204, only the record went
        notifications.show({
          color: 'green', title: 'Box removed',
          message: `${vm.name} was a demo box — its record is removed (there were no cloud resources).${receipt ? ' Its template was saved.' : ''}`,
        });
        onDeleted();
        return;
      }
      focusNext.current = true;
      gen.current += 1;
      setPollErr(null);
      setPhase({ p: 'idle' });
      setFollow(op);
    } catch (e) {
      if (e instanceof ApiError && e.status === 409 && /already being deleted/i.test(e.message)) {
        focusNext.current = true; // the person acted: focus goes to the delete that is running (review W6-H6)
        setPhase({ p: 'idle' });
        void find(); // switch to the running delete
        return;
      }
      setErr(e instanceof Error ? e.message : 'the delete failed');
      setPhase({ p: 'confirm' }); // stay, so the person can retry or cancel
    }
  };

const frame = (children: React.ReactNode) => (
    <Card withBorder style={{ borderColor: 'var(--mantine-color-red-3)' }}>
      <Text fw={600} mb="xs" c="red">Danger zone — irreversible</Text>
      {saved ? <Text size="xs" mb="xs" role="status">Template “{saved.name}” was saved — find it under Templates. Nothing in Azure changed by saving it.</Text> : null}
      {children}
    </Card>
  );

  if (follow) {
    const op = follow;
    return frame(
      <OpResult ref={headingRef} op={op} onActionStart={onActionStart} onChanged={onOpChanged} footer={
        <>
          {pollErr ? (
            <Text size="xs" c="red" role="status">
              {pollErr.gone ? `This delete can no longer be read (${pollErr.m}) — reload the page to see where this box stands.`
                : `Could not refresh this delete: ${pollErr.m} — showing the last known state; trying again.`}
            </Text>
          ) : null}
          {op.state === 'completed' ? <Group><Button size="xs" onClick={onDeleted}>Back to boxes</Button></Group>
            : op.state === 'failed' ? <Group><Button size="xs" variant="default" onClick={() => { setFollow(null); setSubmitted(false); void find(); }}>Close</Button></Group>
              : null}
        </>
      } />,
    );
  }
  if (phase.p === 'sending') {
    return frame(
      <Group gap="xs" role="status" wrap="nowrap">
        <Loader size="sm" aria-hidden />
        <Text size="sm">Deleting {vm.name} in Azure… this can take a few minutes. You can leave this page — the result stays under Operations in progress and finished on the Machines page.</Text>
      </Group>,
    );
  }
  if (phase.p === 'confirm') {
    return frame(mock ? <MockConfirm vm={vm} save={save} onConfirm={() => void send(undefined, undefined)} onCancel={() => setPhase({ p: 'idle' })} err={err} />
      : <RealConfirm vm={vm} save={save} err={err} submitted={submitted} onConfirm={(c, ids) => void send(c, ids)} onCancel={() => { setErr(null); setPhase({ p: 'idle' }); }} />);
  }
  const lookupBlocks = !mock && lookup.s !== 'ok';
  return frame(
    <>
      <Group>
        <Button size="xs" variant="default" disabled>Resize…</Button>
        <Button size="xs" color="red" variant="light" disabled={lookupBlocks} onClick={() => setPhase({ p: 'confirm' })}>Delete box…</Button>
      </Group>
      {!mock && lookup.s === 'error' ? (
        <Group gap="xs" mt="xs"><Text size="xs" c="red">Could not check for an unfinished delete of this box: {lookup.m}</Text><Button size="xs" variant="default" onClick={() => void find()}>Retry</Button></Group>
      ) : null}
      {!mock && lookup.s === 'loading' ? <Text size="xs" c="dimmed" mt="xs">Checking for an unfinished delete…</Text> : null}
      <Text size="xs" c="dimmed" mt="xs">
        {mock ? 'This box is a mock — Delete only removes the record (no cloud resources exist).'
          // never "stops all charges": a kept data disk and anything the app did not create keep billing (review W6-H3)
          : 'Deletes the VM and the parts the app created with it, which stops their charges (a stopped box still bills its disks and public IP). A data disk you keep, and anything the app did not create, keep billing.'}
      </Text>
    </>,
  );
}

/** The pointer every delete error carries: an unconfirmed result is not proof that nothing started (plan §2b). */
const SEE_OPERATIONS = 'The box list shows the current state; if the delete started, it appears under Operations in progress and finished.';

function DeleteErrorBox({ err, mt, pointer = true }: { err: string; mt?: string; pointer?: boolean }) {
  return (
    <Alert {...ALERT_A11Y} color="red" variant="light" title="Could not confirm the delete result" mt={mt}>
      {pointer ? `${err} ${SEE_OPERATIONS}` : err}
    </Alert>
  );
}

function MockConfirm({ vm, save, onConfirm, onCancel, err }: { vm: MtVm; save: TemplateSave; onConfirm: () => void; onCancel: () => void; err: string | null }) {
  return (
    <>
      <SaveAsTemplate vm={vm} save={save} />
      <TypedNameConfirm name={vm.name} title="Remove this demo box" actionLabel="Delete box" blockedReason={save.blocked}
        consequences={['This box is a mock — Delete only removes the record (no cloud resources exist).']} onConfirm={onConfirm} />
      {/* a demo box delete creates no box operation, so there is nothing to point at */}
      {err ? <DeleteErrorBox err={err} mt="xs" pointer={false} /> : null}
      <Button size="xs" variant="subtle" mt="xs" onClick={onCancel}>Cancel</Button>
    </>
  );
}

const COVERS = 'Deletes the VM and the parts the app created with it or for it: its network card, its public IP and its network security group, and its system disk when the app recorded creating it. Snapshots and Bastion hosts are not part of a box delete and stay. Anything the app did not create stays and is listed in the result.';

function RealConfirm({ vm, save, err, submitted, onConfirm, onCancel }: { vm: MtVm; save: TemplateSave; err: string | null; submitted: boolean; onConfirm: (c: DataDiskChoiceV1 | undefined, ids: DeleteBoxInputV1['dataDiskIds']) => void; onCancel: () => void }) {
  const [disks, setDisks] = useState<{ v: VmDisk[] | null; err: string | null }>({ v: null, err: null });
  const [tick, setTick] = useState(0);
  const [choice, setChoice] = useState<DataDiskChoiceV1 | null>(null);
  useEffect(() => {
    let live = true;
    setDisks({ v: null, err: null });
    api.mt.vms.disks(vm.id).then((v) => { if (live) setDisks({ v, err: null }); }, (e: unknown) => { if (live) setDisks({ v: null, err: e instanceof Error ? e.message : 'could not read the disks' }); });
    return () => { live = false; };
  }, [vm.id, tick]);

  if (disks.err) {
    return (
      <Stack gap="xs">
        {submitted ? (
          // a delete was already sent from this card and its answer may have been lost: never "nothing was deleted"
          <Alert {...ALERT_A11Y} color="red" variant="light" title="Could not confirm the delete result">
            {err ? `${err} ` : ''}Could not read this box’s disks again: {disks.err}. {SEE_OPERATIONS}
          </Alert>
        ) : (
          <Alert {...ALERT_A11Y} color="red" variant="light" title="Could not read this box’s disks">
            {disks.err} — nothing was deleted. The delete needs to know the data disks first.
          </Alert>
        )}
        <Group><Button size="xs" variant="default" onClick={() => setTick((n) => n + 1)}>Retry</Button><Button size="xs" variant="subtle" onClick={onCancel}>Cancel</Button></Group>
      </Stack>
    );
  }
  if (!disks.v) return <Group gap="xs"><Loader size="xs" aria-hidden /><Text size="sm">Reading this box’s disks…</Text></Group>;

  const data = disks.v.filter((d) => d.role === 'data');
  const ours = data.filter((d) => d.createdByApp === true);
  const theirs = data.filter((d) => d.createdByApp === false);
  const unknownOrigin = data.some((d) => d.createdByApp === undefined);
  // The choice is IDENTITY-BOUND (finding F1-01): it is sent as the exact disks shown here — id AND Azure instance id — and
  // the server applies it to those only. A disk whose instance id was not returned cannot be named, so it is sent as NOT
  // CHOSEN: it stays whatever is picked, and the dialog says so.
  const identified = ours.filter((d) => !!d.instanceId);
  const unidentified = ours.filter((d) => !d.instanceId);
  const dataDiskIds = ours.length ? identified.map((d) => ({ id: d.id.toLowerCase(), instanceId: (d.instanceId as string).toLowerCase() })) : undefined;
  const blocked = unknownOrigin ? 'Could not tell which data disks the app created — refresh before deleting.'
    : ours.length && !choice ? 'Choose what happens to the data disks first.' : save.blocked;
  const consequences = [
    `Deletes the virtual machine “${vm.name}” and the parts the app created for it`,
    ...(ours.length ? [choice === 'delete' ? `Deletes ${identified.length} data disk(s) — the data on them is lost` : choice === 'keep' ? `Keeps ${identified.length} data disk(s) — they keep billing` : 'Data disks: choose above'] : []),
    ...(unidentified.length ? [`Keeps ${unidentified.length} data disk(s) whose exact identity was not returned — your choice does not apply to them`] : []),
    ...(theirs.length ? [`Keeps ${theirs.length} data disk(s) the app did not create`] : []),
    ...(save.plan ? [`Saves the template “${save.plan.name}” first — if that fails, nothing is deleted`] : []),
  ];
  return (
    <Stack gap="sm">
      <Text size="sm">{COVERS}</Text>
      {ours.length ? (
        <Radio.Group value={choice} onChange={(v) => setChoice(v as DataDiskChoiceV1)} required
          label="Data disks the app created" description="Choose one — nothing is preselected.">
          <Stack gap="xs" mt={6}>
            <Radio value="delete" label="Delete these data disks — the data on them is lost" />
            <Radio value="keep" label={`Keep these data disks — ${groupCost(ours.map((d) => ({ monthlyCost: d.monthlyCost, currency: d.currency })))} while kept`} />
          </Stack>
          <List size="xs" mt={6} spacing={4}>
            {ours.map((d) => (
              <List.Item key={d.id}>
                <Text size="xs" fw={600} component="span">{d.name}</Text> · {d.sizeGiB} GiB · {d.sku}
                {!d.instanceId ? <Text size="xs" fw={600}>Not part of your choice — see below.</Text> : null}
                {choice === 'keep' ? <Text size="xs" c="dimmed">{reuseNote(d, vm.region)}</Text> : null}
              </List.Item>
            ))}
          </List>
        </Radio.Group>
      ) : null}
      {unidentified.length ? (
        <Alert {...ALERT_A11Y} color="yellow" variant="light" title={`${unidentified.length} data disk(s) will stay, whatever you choose`}>
          Azure did not return the exact identity (the instance id) of {unidentified.map((d) => d.name).join(', ')}. The delete can only act on a disk it can name
          exactly — otherwise it could act on a different disk that later sits at the same address. So {unidentified.length === 1 ? 'this disk is' : 'these disks are'} not
          part of your choice: {unidentified.length === 1 ? 'it stays and keeps' : 'they stay and keep'} billing. Refresh and try again if you want {unidentified.length === 1 ? 'it' : 'them'} included,
          or delete {unidentified.length === 1 ? 'it' : 'them'} later under Kept disks.
        </Alert>
      ) : null}
      {theirs.length ? (
        <Stack gap={4}>
          <Text size="sm" fw={600}>These stay (not created by the app) — {groupCost(theirs.map((d) => ({ monthlyCost: d.monthlyCost, currency: d.currency })))}</Text>
          <List size="xs" spacing={2}>{theirs.map((d) => <List.Item key={d.id}>{d.name} · {d.sizeGiB} GiB · {d.sku}</List.Item>)}</List>
        </Stack>
      ) : null}
      <SaveAsTemplate vm={vm} save={save} />
      <TypedNameConfirm name={vm.name} title="Delete box — this cannot be undone" actionLabel="Delete box"
        blockedReason={blocked} consequences={consequences} onConfirm={() => onConfirm(ours.length ? choice ?? undefined : undefined, dataDiskIds)} />
      {err ? <DeleteErrorBox err={err} /> : null}
      <Group><Button size="xs" variant="subtle" onClick={onCancel}>Cancel</Button></Group>
    </Stack>
  );
}
