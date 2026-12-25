import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, Button, Card, Group, Modal, Select, Stack, Table, Text, VisuallyHidden } from '@mantine/core';
import { notifications } from '@mantine/notifications';
import type { KeptDiskV1, KeptDisksViewV1 } from '@idlezero/contracts';
import { api, type MtVm } from '../../api';
import { ALERT_A11Y } from '../alert-a11y';
import { TypedNameConfirm } from '../TypedNameConfirm';
import { heldByLine } from '../../lib/boxTemplates';
import { formatMoney } from '../../lib/money';
import { armName, attachEmptyMessage, boxTakesDisk, groupCost, KEPT_DISKS_ANCHOR, KEPT_DISKS_EMPTY_LINE, KEPT_DISKS_HEADING_ID, keptDiskAttachBlock, NO_IDENTITY } from './rules';
import { focusPageHeading } from './BoxOperationsCard';
import { consumeKeptDisksHash, keptDisksHashPending } from './BoxOperationView';

/**
 * KEPT DISKS (LIFE-1 W6, design §3) — below the box list on the Boxes page, org-admin only. App-created data disks
 * left unattached: each one bills until it is deleted, also after it is attached to a box again.
 *
 * After a delete Azure only ACCEPTED, the row asks Azure about THAT disk instance (`disks.status`), never the list: a
 * disk also leaves the kept list when it is attached or loses its marker, so leaving the list proves nothing. One
 * polling rule for the whole card — every 15 s while a row is deleting or its status is unknown, at most 20 ROUNDS
 * since the person's last action — one request in flight at a time, and a stale round discarded whole.
 */
export const POLL_MS = 15_000;
/** At most this many reading ROUNDS since the person's last action (design §3). */
export const MAX_READS = 20;

/**
 * A row after an `accepted` delete: WHICH instance was deleted (frozen when Azure accepted — review W6-I1: read from the
 * current list instead, a replacement at the same address would be asked about), and what Azure's last answer about
 * that exact instance supports.
 */
type Who = { instanceId: string; name: string; accountName: string; disk: KeptDiskV1 };
type Rec = { who: Who } & (
  | { s: 'accepted' } // nothing read yet since Azure accepted
  | { s: 'deleting' }
  | { s: 'unknown'; reason: string }
  | { s: 'present' }
);

const needsReading = (r: Rec | undefined) => !!r && (r.s === 'accepted' || r.s === 'deleting' || r.s === 'unknown');
/** A row's identity: the address AND the instance — a replacement at the same address is a different row. */
const keyOf = (d: Pick<KeptDiskV1, 'id' | 'instanceId'>) => `${d.id}|${d.instanceId ?? ''}`;
type Note = { text: string; tone: 'done' | 'info' };

export function KeptDisksCard({ vms, onChanged }: { vms: MtVm[]; onChanged?: () => void }) {
  const [view, setView] = useState<KeptDisksViewV1 | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [refreshErr, setRefreshErr] = useState<string | null>(null);
  const [rec, setRec] = useState<Record<string, Rec>>({});
  const [notes, setNotes] = useState<Note[]>([]);
  const [reads, setReads] = useState(0);
  const [del, setDel] = useState<KeptDiskV1 | null>(null);
  const [attach, setAttach] = useState<KeptDiskV1 | null>(null);
  const [release, setRelease] = useState<KeptDiskV1 | null>(null); // the stuck-hold way out (design §3.2 (e))
  const [confirmGone, setConfirmGone] = useState<KeptDiskV1 | null>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const gen = useRef(0); // bumped by every person action; an answer from an older generation is discarded
  const inFlight = useRef(false);
  const rerun = useRef(false);
  const goneKeys = useRef(new Set<string>()); // instances Azure said are gone: never listed again (review W6-I2)
  const state = useRef({ view, rec });
  state.current = { view, rec };

  /**
   * One reading ROUND: one status read per followed instance, then one list read — one request at a time, and a round
   * never overlaps another (review W6-I3). Everything is decided from the answers here, outside any state updater, and
   * a round that started before the person's latest action is discarded.
   */
  const read = useCallback(async (first = false) => {
    if (inFlight.current) { rerun.current = true; return; }
    inFlight.current = true;
    const g = gen.current;
    try {
      const followed = Object.entries(state.current.rec).filter(([, r]) => needsReading(r));
      // everything this round learns is STAGED and committed only if the round is still current (review W6-I-R2-1):
      // a stale round must not leave a note or a "gone" mark behind
      const answers: Array<[string, Rec | null]> = [];
      const goneNow = new Set<string>();
      const leftNow = new Set<string>(); // attached meanwhile: leaves the card now, NOT marked gone (it may be kept again)
      const notesNow: Note[] = [];
      for (const [key, r] of followed) {
        try {
          const st = await api.mt.disks.status(r.who.disk.id, r.who.instanceId);
          if (st.state === 'gone') { answers.push([key, null]); goneNow.add(key); notesNow.push({ tone: 'done', text: `Azure deleted ${r.who.name}` }); }
          else if (st.state === 'deleting') answers.push([key, { who: r.who, s: 'deleting' }]);
          else if (st.attachedTo) {
            answers.push([key, null]); leftNow.add(key);
            notesNow.push({ tone: 'info', text: `${r.who.name} still exists and is now attached to the VM ${armName(st.attachedTo)} — it bills as that VM’s disk.` });
          } else answers.push([key, { who: r.who, s: 'present' }]);
        } catch (e) {
          answers.push([key, { who: r.who, s: 'unknown', reason: `could not read ${r.who.accountName}: ${e instanceof Error ? e.message : 'the read failed'}` }]);
        }
        if (g !== gen.current) return; // a newer action happened: this round is stale
      }
      let list: KeptDisksViewV1 | null = null;
      let listErr: string | null = null;
      try { list = await api.mt.disks.kept(); } catch (e) { listErr = e instanceof Error ? e.message : 'the read failed'; }
      if (g !== gen.current) return;

      // commit — the round is current
      for (const k of goneNow) goneKeys.current.add(k);
      const next = { ...state.current.rec };
      for (const [key, r] of answers) { if (r === null) delete next[key]; else next[key] = r; }
      setRec(next);
      if (notesNow.length) setNotes((n) => [...n, ...notesNow]);
      // a disk Azure called gone never shows again; one attached this round leaves now, whichever read succeeded
      // (review W6-I-R2-2: the retained list used to keep it with live actions)
      const shown = (d: KeptDiskV1) => !goneKeys.current.has(keyOf(d)) && !leftNow.has(keyOf(d));
      if (list) {
        const listed = list.disks.filter(shown);
        // a followed instance stays on the card while its delete is unconfirmed, even when it left the list: absence
        // from the kept list is not deletion (it also leaves when attached or unmarked)
        const held = Object.entries(next).filter(([key, r]) => needsReading(r) && !listed.some((x) => keyOf(x) === key)).map(([, r]) => r.who.disk);
        setView({ disks: [...listed, ...held], unavailable: list.unavailable });
        setLoadErr(null); setRefreshErr(null);
      } else if (state.current.view) {
        setRefreshErr(listErr);
        setView((v) => (v ? { ...v, disks: v.disks.filter(shown) } : v));
      } else {
        setLoadErr(listErr);
      }
      if (!first) setReads((n) => n + 1);
    } finally {
      inFlight.current = false;
      if (rerun.current) { rerun.current = false; void read(); }
    }
  }, []);

  useEffect(() => { void read(true); }, [read]);
  // a read asked for by an action runs AFTER the render that recorded the action, so it sees the new row state
  const [kick, setKick] = useState(0);
  useEffect(() => { if (kick) void read(); }, [kick, read]);

  const personAction = () => { gen.current += 1; setReads(0); };
  const refresh = () => { personAction(); void read(); };

  const waiting = (view?.disks ?? []).some((d) => d.deleting) || Object.values(rec).some(needsReading);
  const exhausted = waiting && reads >= MAX_READS;
  useEffect(() => {
    if (!waiting || exhausted) return undefined;
    const t = setTimeout(() => void read(), POLL_MS);
    return () => clearTimeout(t);
  }, [waiting, exhausted, reads, read, rec]);

  // focus after a delete/attach removed the row (design §6): the card heading, or the page heading with the card
  const focusAfter = useRef(false);
  useEffect(() => {
    if (!focusAfter.current || !view) return;
    focusAfter.current = false;
    if (headingRef.current) headingRef.current.focus(); else focusPageHeading();
  }, [view]);

  // A "see Kept disks" link (or an address carrying #kept-disks) is a navigation request: the card then ALWAYS shows a
  // focusable destination once its read has settled, also when it would otherwise render nothing (empty list) or no
  // anchor (failed read). Two separate things, never one: `navAsked` is the persistent VISIBILITY latch (the destination
  // must not vanish under the focus it just received, so it stays for as long as the card is mounted), while
  // `navRevision` counts navigation EVENTS — one per popstate/hashchange that carries the hash, plus one at mount when
  // the address carries it — so every new request is consumed once, and a request already consumed is never replayed.
  const [navAsked, setNavAsked] = useState(keptDisksHashPending);
  const [navRevision, setNavRevision] = useState(() => (keptDisksHashPending() ? 1 : 0));
  useEffect(() => {
    const seen = () => { if (keptDisksHashPending()) { setNavAsked(true); setNavRevision((n) => n + 1); } };
    window.addEventListener('popstate', seen);
    window.addEventListener('hashchange', seen);
    return () => { window.removeEventListener('popstate', seen); window.removeEventListener('hashchange', seen); };
  }, []);
  // The jump happens once the read has SETTLED (a list, or a failure) and never while loading; the destination exists
  // in the render that precedes this effect. Consuming removes the hash, so a duplicate event for the same navigation
  // finds no hash and does nothing. The effect depends on `settled` and `navRevision` ONLY: a poll that changes the
  // list (`view`) must never consume a request, nor take focus from whatever the person is doing.
  const settled = view !== null || loadErr !== null;
  useEffect(() => { if (settled && navRevision) consumeKeptDisksHash(); }, [settled, navRevision]);

  if (loadErr && !view) {
    return (
      <div id={KEPT_DISKS_ANCHOR}>
        <Text component="h2" id={KEPT_DISKS_HEADING_ID} fw={600} fz="sm" ref={headingRef} tabIndex={-1} mb={4}>Kept disks</Text>
        <Alert {...ALERT_A11Y} color="orange" variant="light" title="Could not read the kept disks">
          <Group gap="xs"><Text size="sm">{loadErr}</Text><Button size="xs" variant="default" onClick={refresh}>Retry</Button></Group>
        </Alert>
      </div>
    );
  }
  if (!view) return null;
  if (view.disks.length === 0 && view.unavailable.length === 0 && notes.length === 0) {
    if (!navAsked) return null;
    return (
      <Card withBorder id={KEPT_DISKS_ANCHOR}>
        <Text component="h2" id={KEPT_DISKS_HEADING_ID} fw={600} fz="sm" ref={headingRef} tabIndex={-1}>Kept disks</Text>
        <Text size="sm">{KEPT_DISKS_EMPTY_LINE}</Text>
      </Card>
    );
  }

  const total = groupCost(view.disks.map((d) => ({ monthlyCost: d.monthlyCost, currency: d.currency })));
  return (
    <Card withBorder id={KEPT_DISKS_ANCHOR}>
      <Group justify="space-between" wrap="nowrap">
        <Text component="h2" id={KEPT_DISKS_HEADING_ID} fw={600} fz="sm" ref={headingRef} tabIndex={-1}>Kept disks</Text>
        <Button size="xs" variant="subtle" onClick={refresh}>Refresh</Button>
      </Group>
      <Text size="xs" c="dimmed" mb="xs">Each one bills until you delete it — also after you attach it to a box (it is then that box’s disk).</Text>
      {view.disks.length ? (
        <Text size="sm" mb="xs">Total: {total}{view.unavailable.length ? ' (some accounts could not be read)' : ''}</Text>
      ) : null}
      {view.unavailable.map((u) => (
        <Alert key={u.accountId} {...ALERT_A11Y} color="orange" variant="light" mb="xs">Could not read the disks of {u.accountName}: {u.reason}</Alert>
      ))}
      {notes.map((n, i) => <Text key={`${n.text}-${i}`} size="sm" c={n.tone === 'done' ? 'green.9' : undefined} role="status" mb={4}>{n.text}</Text>)}
      {refreshErr ? <Text size="xs" c="red" mb="xs">Could not refresh the kept disks: {refreshErr} — showing the last list.</Text> : null}
      {exhausted ? <Text size="xs" fw={600} mb="xs" role="status">Still not confirmed — Refresh to check again.</Text> : null}
      <Table.ScrollContainer minWidth={560}>
        <Table fz="sm" verticalSpacing={6}>
          <Table.Thead>
            <Table.Tr>
              <Table.Th scope="col">Disk</Table.Th><Table.Th scope="col">Where</Table.Th><Table.Th scope="col">Per month</Table.Th>
              <Table.Th scope="col">Status</Table.Th><Table.Th scope="col"><VisuallyHidden>Actions</VisuallyHidden></Table.Th>
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {view.disks.map((d) => {
              const r = rec[keyOf(d)];
              const status = rowStatus(d, r);
              // a disk another operation holds (a template start re-attaching it, an attach, a delete) is refused 409 DISK_HELD
              // by the server, so the buttons wait with the reason instead of offering a click that fails
              const held = d.heldBy ? heldByLine(d.heldBy) : null;
              const busy = d.deleting || needsReading(r) || !!held;
              const attachBlock = keptDiskAttachBlock(d) ?? (held ? `This disk is ${held} — it can be attached or deleted once that finishes.` : null);
              const canDelete = !busy && !!d.instanceId;
              return (
                <Table.Tr key={keyOf(d)}>
                  <Table.Td>
                    <Text size="sm" fw={600} style={{ wordBreak: 'break-all' }}>{d.name}</Text>
                    <Text size="xs" c="dimmed">
                      {d.sizeGiB == null ? 'size unknown' : `${d.sizeGiB} GiB`}{d.sku ? ` · ${d.sku}` : ''}
                      {d.fromBox ? ` · from ${d.fromBox.name}` : ''}{d.keptSince ? ` · kept since ${new Date(d.keptSince).toLocaleDateString()}` : ''}
                    </Text>
                  </Table.Td>
                  <Table.Td><Text size="xs">{d.accountName}</Text><Text size="xs" c="dimmed">{d.region ?? 'region unknown'}{d.zones.length ? ` · zone ${d.zones.join(', ')}` : ''}</Text></Table.Td>
                  <Table.Td>{d.monthlyCost == null ? 'unknown' : formatMoney(d.monthlyCost, d.currency ?? 'USD')}</Table.Td>
                  {/* an unknown outcome is announced assertively, progress politely (design §6) */}
                  <Table.Td>
                    <Text size="xs" role={!r ? undefined : r.s === 'unknown' || r.s === 'present' ? 'alert' : 'status'}>{status}</Text>
                    {/* the way out of a stuck hold — offered only when the server says so (`operatorAction`), only without a delete in follow-up */}
                    {d.heldBy?.operatorAction && d.instanceId && !r ? (
                      d.heldBy.operatorAction === 'release'
                        ? <Button size="compact-xs" variant="default" mt={4} onClick={() => setRelease(d)} aria-label={`Release this hold on ${d.name}`}>Release this hold…</Button>
                        : <Button size="compact-xs" variant="default" mt={4} onClick={() => setConfirmGone(d)} aria-label={`I deleted it in Azure (${d.name})`}>I deleted it in Azure…</Button>
                    ) : null}
                  </Table.Td>
                  <Table.Td>
                    <Group gap={4} justify="flex-end" wrap="nowrap">
                      <Button size="xs" variant="default" disabled={busy || !!attachBlock} title={attachBlock ?? undefined}
                        aria-description={attachBlock ?? undefined} onClick={() => setAttach(d)}>Attach to a box…</Button>
                      <Button size="xs" color="red" variant="light" disabled={!canDelete}
                        title={!d.instanceId ? NO_IDENTITY : held ? attachBlock ?? undefined : undefined} aria-description={!d.instanceId ? NO_IDENTITY : held ? attachBlock ?? undefined : undefined}
                        onClick={() => setDel(d)}>Delete…</Button>
                    </Group>
                  </Table.Td>
                </Table.Tr>
              );
            })}
          </Table.Tbody>
        </Table>
      </Table.ScrollContainer>
      {del ? (
        <DeleteKeptDiskModal disk={del} onClose={() => setDel(null)} onResult={(state) => {
          personAction();
          setDel(null);
          if (state === 'deleted') {
            goneKeys.current.add(keyOf(del));
            setNotes((n) => [...n, { tone: 'done', text: `Azure deleted ${del.name}` }]);
            setView((v) => (v ? { ...v, disks: v.disks.filter((x) => keyOf(x) !== keyOf(del)) } : v));
            focusAfter.current = true;
          } else {
            // freeze WHICH instance was deleted: every later status read asks about this one (review W6-I1)
            if (del.instanceId) setRec((m) => ({ ...m, [keyOf(del)]: { s: 'accepted', who: { instanceId: del.instanceId!, name: del.name, accountName: del.accountName, disk: del } } }));
            setKick((k) => k + 1); // re-read at once, then every 15 s
          }
        }} />
      ) : null}
      {release ? (
        <ReleaseHoldModal disk={release} onClose={() => setRelease(null)} onRefused={refresh} onReleased={(residual) => {
          personAction();
          setRelease(null);
          setNotes((n) => [...n, { tone: 'done', text: `Released the hold on ${release.name}. ${residual}` }]);
          focusAfter.current = true;
          void read();
        }} />
      ) : null}
      {confirmGone ? (
        <ConfirmGoneModal disk={confirmGone} onClose={() => setConfirmGone(null)} onRefused={refresh} onCleared={() => {
          personAction();
          setConfirmGone(null);
          setNotes((n) => [...n, { tone: 'done', text: `Cleared the delete hold on ${confirmGone.name} — Azure reads the disk gone.` }]);
          focusAfter.current = true;
          void read();
        }} />
      ) : null}
      {attach ? (
        <AttachKeptDiskModal mode={{ kind: 'pick-box', disk: attach, boxes: vms }} onClose={() => setAttach(null)} onAttached={() => {
          setAttach(null);
          focusAfter.current = true;
          refresh();
          onChanged?.();
        }} />
      ) : null}
    </Card>
  );
}

function rowStatus(d: KeptDiskV1, r: Rec | undefined): string {
  if (r?.s === 'accepted') return 'Azure accepted the delete but has not confirmed it yet';
  if (r?.s === 'deleting' || (!r && d.deleting)) return 'Azure is deleting this disk';
  if (!r && d.heldBy) return `kept — ${heldByLine(d.heldBy)}`;
  if (r?.s === 'unknown') return `Status unknown — ${r.reason}`;
  if (r?.s === 'present') {
    return 'This disk still exists and Azure is not reporting a delete in progress — the delete may have failed. You can try again.';
  }
  return 'kept';
}

function DeleteKeptDiskModal({ disk, onClose, onResult }: { disk: KeptDiskV1; onClose: () => void; onResult: (s: 'deleted' | 'accepted') => void }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const go = async () => {
    if (!disk.instanceId) return;
    setBusy(true); setErr(null);
    try {
      const r = await api.mt.disks.remove(disk.id, { confirmName: disk.name, instanceId: disk.instanceId });
      notifications.show({ color: r.state === 'deleted' ? 'green' : 'yellow', title: r.state === 'deleted' ? `Azure deleted ${disk.name}` : `Azure accepted the delete of ${disk.name}`, message: r.note });
      onResult(r.state);
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'the delete failed');
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal opened onClose={onClose} title={`Delete the kept disk ${disk.name}`}>
      <Stack gap="sm">
        <TypedNameConfirm name={disk.name} title="Delete this disk — this cannot be undone" actionLabel="Delete disk" busy={busy}
          consequences={['Every file on this disk is lost.', `It stops billing${disk.monthlyCost == null ? '' : ` (about ${formatMoney(disk.monthlyCost, disk.currency ?? 'USD')} per month)`}.`]}
          onConfirm={() => void go()} />
        {err ? <Alert {...ALERT_A11Y} color="red" variant="light" title="Could not confirm the delete result">{err}</Alert> : null}
      </Stack>
    </Modal>
  );
}

/**
 * "Release this hold" (design §3.2 (e)): the audited operator release of an attach hold that never confirmed. It states the residual in plain
 * words and asks for the disk's name (UI canon §4 destructive pattern) because the person is vouching for what Azure shows. A refusal (409) is
 * the server's own reason, in place; the list is then re-read, since the offer it was made from is stale.
 */
function ReleaseHoldModal({ disk, onClose, onRefused, onReleased }: { disk: KeptDiskV1; onClose: () => void; onRefused: () => void; onReleased: (residual: string) => void }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const go = async () => {
    if (!disk.instanceId) return;
    setBusy(true); setErr(null);
    try {
      const r = await api.mt.disks.releaseHold(disk.id, { instanceId: disk.instanceId });
      onReleased(r.residual);
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'the release failed');
      onRefused();
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal opened onClose={onClose} title={`Release the hold on ${disk.name}`}>
      <Stack gap="sm">
        <Text size="sm">An attach of this disk was started but its result was never confirmed. Azure now shows the disk unattached. Releasing the hold lets the disk be attached or deleted again; the app checks Azure once more before it does.</Text>
        <TypedNameConfirm name={disk.name} title="Release this hold" actionLabel="Release hold" busy={busy}
          consequences={[
            'A late attach could still land: if the earlier request reached Azure and Azure completes it late, the disk can end up attached to the box it was aimed at.',
            'No new charge starts — the disk already bills.',
            'No data is lost.',
          ]}
          onConfirm={() => void go()} />
        {err ? <Alert {...ALERT_A11Y} color="red" variant="light" title="The hold was not released">{err}</Alert> : null}
      </Stack>
    </Modal>
  );
}

/** "I deleted it in Azure": clears a delete hold. Lighter than a delete — nothing is destroyed; the server clears it only when Azure reads the disk gone. */
function ConfirmGoneModal({ disk, onClose, onRefused, onCleared }: { disk: KeptDiskV1; onClose: () => void; onRefused: () => void; onCleared: () => void }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const go = async () => {
    if (!disk.instanceId) return;
    setBusy(true); setErr(null);
    try {
      await api.mt.disks.confirmDeleteGone(disk.id, { instanceId: disk.instanceId });
      onCleared();
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'the check failed');
      onRefused();
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal opened onClose={onClose} title={`Clear the delete hold on ${disk.name}`}>
      <Stack gap="sm">
        <Text size="sm">Azure must already show the disk gone; the app checks before clearing. If Azure still shows it, nothing changes.</Text>
        {err ? <Alert {...ALERT_A11Y} color="red" variant="light" title="The hold was not cleared">{err}</Alert> : null}
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>Cancel</Button>
          <Button loading={busy} onClick={() => void go()}>Check and clear</Button>
        </Group>
      </Stack>
    </Modal>
  );
}

export type AttachMode =
  | { kind: 'pick-box'; disk: KeptDiskV1; boxes: MtVm[] }
  | { kind: 'pick-disk'; box: MtVm };

/**
 * Attach a kept disk to an existing box (design §3 and §5). Offers ONLY what the server would accept — the same
 * placement rule (`placementFits`) and eligibility checks; the server re-checks and its refusal is shown if it differs.
 */
export function AttachKeptDiskModal({ mode, onClose, onAttached }: { mode: AttachMode; onClose: () => void; onAttached: () => void }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [choice, setChoice] = useState<string | null>(null);
  const [disks, setDisks] = useState<{ v: KeptDisksViewV1 | null; err: string | null }>({ v: null, err: null });
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (mode.kind !== 'pick-disk') return undefined;
    let live = true;
    setDisks({ v: null, err: null });
    api.mt.disks.kept().then((v) => { if (live) setDisks({ v, err: null }); }, (e: unknown) => { if (live) setDisks({ v: null, err: e instanceof Error ? e.message : 'could not read the kept disks' }); });
    return () => { live = false; };
  }, [mode.kind, tick]);

  const go = async (boxId: string, diskId: string, label: string) => {
    setBusy(true); setErr(null);
    try {
      await api.mt.vms.attachExistingDisk(boxId, diskId);
      notifications.show({ color: 'green', title: 'Disk attached', message: `${label} — it now bills as that box’s disk.` });
      onAttached();
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'the attach failed');
    } finally {
      setBusy(false);
    }
  };

  let body: React.ReactNode;
  if (mode.kind === 'pick-box') {
    const d = mode.disk;
    const fits = mode.boxes.filter((b) => boxTakesDisk(d, b).ok);
    body = fits.length === 0 ? <Text size="sm">{attachEmptyMessage(d)}</Text> : (
      <>
        <Select comboboxProps={{ withinPortal: false }} maxDropdownHeight={180} label="Box" placeholder="Choose a box"
          data={fits.map((b) => ({ value: b.id, label: `${b.name} · ${b.region}${b.zones?.length ? ` · zone ${b.zones.join(', ')}` : ''}` }))}
          value={choice} onChange={setChoice} />
        <Text size="xs" c="dimmed">Only boxes of {d.accountName} in {d.region} that can take this disk are listed. The guest still has to mount it.</Text>
        <Group justify="flex-end">
          <Button loading={busy} disabled={!choice} onClick={() => { const b = fits.find((x) => x.id === choice); if (b) void go(b.id, d.id, `${d.name} → ${b.name}`); }}>Attach</Button>
        </Group>
      </>
    );
  } else {
    const box = mode.box;
    if (disks.err) {
      body = <Group gap="xs"><Text size="sm" c="red">Could not read the kept disks: {disks.err}</Text><Button size="xs" variant="default" onClick={() => setTick((n) => n + 1)}>Retry</Button></Group>;
    } else if (!disks.v) {
      body = <Text size="sm">Looking for kept disks…</Text>;
    } else {
      const unread = disks.v.unavailable.find((u) => u.accountId === box.accountId);
      const fits = disks.v.disks.filter((d) => keptDiskAttachBlock(d) === null && boxTakesDisk(d, box).ok);
      body = (
        <>
          {unread ? <Alert {...ALERT_A11Y} color="orange" variant="light">Could not read the disks of {unread.accountName}: {unread.reason}</Alert> : null}
          {!box.zones ? <Text size="sm">This box’s zone is not known yet — try again shortly.</Text>
            : fits.length === 0 ? (unread ? null : <Text size="sm">No kept disk of this account can be attached to this box.</Text>) : (
              <Select comboboxProps={{ withinPortal: false }} maxDropdownHeight={180} label="Kept disk" placeholder="Choose a disk"
                data={fits.map((d) => ({ value: d.id, label: `${d.name} · ${d.sizeGiB} GiB${d.fromBox ? ` · from ${d.fromBox.name}` : ''}` }))}
                value={choice} onChange={setChoice} />
            )}
          <Text size="xs" c="dimmed">The disk keeps billing as this box’s disk. The guest still has to mount it.</Text>
          <Group justify="flex-end">
            <Button loading={busy} disabled={!choice} onClick={() => { const d = fits.find((x) => x.id === choice); if (d) void go(box.id, d.id, `${d.name} → ${box.name}`); }}>Attach</Button>
          </Group>
        </>
      );
    }
  }
  const title = mode.kind === 'pick-box' ? `Attach ${mode.disk.name} to a box` : `Attach a kept disk to ${mode.box.name}`;
  return (
    <Modal opened onClose={onClose} title={title}>
      <Stack gap="sm">
        {body}
        {err ? <Alert {...ALERT_A11Y} color="red" variant="light" title="Not attached">{err}</Alert> : null}
      </Stack>
    </Modal>
  );
}
