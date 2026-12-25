import { useEffect, useState } from 'react';
import { Button, Group, NumberInput, SegmentedControl, Select, Stack, Text } from '@mantine/core';
import { DATA_DISK_GB, type KeptDiskV1, type KeptDisksViewV1 } from '@idlezero/contracts';
import { api } from '../../api';
import { formatMoney } from '../../lib/money';
import { newBoxFits, NO_IDENTITY } from './rules';

export type DataDiskMode = 'none' | 'new' | 'kept';
/** What the wizard may submit for the kept-disk choice — `ok` only for a disk verified to fit, never an unverified one. */
export interface KeptCheck { ok: boolean; reason: string | null; disk: KeptDiskV1 | null }

/**
 * The create wizard's data-disk choice (LIFE-1 W6, design §4): None · New empty disk · Kept disk. A kept disk is
 * offered only for a REAL (live) create, only from the chosen account and region, and only when a NEW box — which is
 * created without a zone — can take it (the same placement rule the server applies). Loading, a failed read and an
 * unreadable account are each said, and none of them lets an unverified selection be submitted.
 */
export function DataDiskChoice({
  accountId, region, live, mode, onMode, dataDiskGb, onDataDiskGb, dataDiskError, keptId, onKept,
}: {
  accountId: string | null; region: string; live: boolean;
  mode: DataDiskMode; onMode: (m: DataDiskMode) => void;
  dataDiskGb: number; onDataDiskGb: (n: number) => void; dataDiskError: string | null;
  keptId: string | null; onKept: (id: string | null, check: KeptCheck) => void;
}) {
  const [list, setList] = useState<{ v: KeptDisksViewV1 | null; err: string | null }>({ v: null, err: null });
  const [tick, setTick] = useState(0);
  const want = mode === 'kept' && live;
  useEffect(() => {
    if (!want) return undefined;
    let alive = true;
    setList({ v: null, err: null });
    api.mt.disks.kept().then((v) => { if (alive) setList({ v, err: null }); }, (e: unknown) => { if (alive) setList({ v: null, err: e instanceof Error ? e.message : 'the read failed' }); });
    return () => { alive = false; };
  }, [want, tick]);

  // a changed account or region clears the selection, and the list is re-read
  useEffect(() => {
    onKept(null, { ok: false, reason: 'Choose a kept disk', disk: null });
    setTick((n) => n + 1);
    // only an account or region change clears it — the callback's identity is not a change of choice
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accountId, region]);

  const unread = list.v?.unavailable.find((u) => u.accountId === accountId) ?? null;
  const mine = (list.v?.disks ?? []).filter((d) => d.accountId === accountId);
  const offered = mine.filter((d) => newBoxFits(d, region)); // zonal disks cannot go on a new box: not offered
  const selected = offered.find((d) => d.id === keptId) ?? null;

  // report what may be submitted, from the CURRENT read — never from a stale selection
  useEffect(() => {
    if (mode !== 'kept') return;
    const check: KeptCheck = !live ? { ok: false, reason: 'A kept disk is only for a real box', disk: null }
      : list.err ? { ok: false, reason: 'Could not read the kept disks', disk: null }
        : !list.v ? { ok: false, reason: 'Looking for kept disks…', disk: null }
          : unread ? { ok: false, reason: `Could not read the disks of ${unread.accountName}`, disk: null }
            : !keptId ? { ok: false, reason: 'Choose a kept disk', disk: null }
              : !selected || !selected.instanceId ? { ok: false, reason: 'This kept disk does not fit the chosen region — choose another', disk: null }
                : { ok: true, reason: null, disk: selected };
    onKept(keptId, check);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, live, list, unread, keptId, selected]);

  return (
    <Stack gap="xs">
      {/* a visible label: under the OS disk field, an unlabelled None / New / Kept read as an OS-disk option (vision audit) */}
      <div>
        <Text size="sm" fw={500} id="data-disk-choice-label">Data disk</Text>
        <Text size="xs" c="dimmed">persists across evictions</Text>
      </div>
      <SegmentedControl aria-labelledby="data-disk-choice-label" value={mode} onChange={(v) => onMode(v as DataDiskMode)} w="fit-content" data={[
        { value: 'none', label: 'None' }, { value: 'new', label: 'New empty disk' },
        { value: 'kept', label: 'Kept disk', disabled: !live },
      ]} />
      {!live ? <Text size="xs" c="dimmed">Kept disk: only for a real box (switch Provision to Live).</Text> : null}
      {mode === 'new' ? (
        <NumberInput label="Data disk (GiB)" description="persists across evictions" error={dataDiskError} hideControls allowDecimal={false}
          allowNegative={false} min={DATA_DISK_GB.min} max={DATA_DISK_GB.max} value={dataDiskGb} onChange={(v) => onDataDiskGb(Number(v) || 0)} maw={240} />
      ) : null}
      {mode === 'kept' && live ? (
        list.err ? (
          <Group gap="xs"><Text size="sm" c="red">Could not read the kept disks: {list.err}</Text><Button size="xs" variant="default" onClick={() => setTick((n) => n + 1)}>Retry</Button></Group>
        ) : !list.v ? (
          <Text size="sm">Looking for kept disks…</Text>
        ) : unread ? (
          <Group gap="xs"><Text size="sm" c="red">Could not read the disks of {unread.accountName}: {unread.reason}</Text><Button size="xs" variant="default" onClick={() => setTick((n) => n + 1)}>Retry</Button></Group>
        ) : offered.length === 0 ? (
          <Text size="sm">No kept disk of this account can be used in this region.</Text>
        ) : (
          <>
            <Select label="Kept disk" placeholder="Choose a kept disk" maxDropdownHeight={200} value={keptId}
              onChange={(id) => onKept(id, { ok: false, reason: 'Checking…', disk: null })}
              data={offered.map((d) => ({
                value: d.id, disabled: !d.instanceId,
                label: `${d.name} · ${d.sizeGiB} GiB${d.fromBox ? ` · from ${d.fromBox.name}` : ''}${!d.instanceId ? ` — ${NO_IDENTITY}` : ''}`,
              }))} />
            {keptId && !selected ? <Text size="xs" c="red">This kept disk does not fit the chosen region — choose another.</Text> : null}
          </>
        )
      ) : null}
    </Stack>
  );
}

/** The estimate's line for a kept disk: it adds nothing — it is already billing (never shown as a $0 line). */
export function keptDiskEstimateLine(d: KeptDiskV1): string {
  return d.monthlyCost == null ? 'Kept disk: no additional cost — it is already billing (price unknown)'
    : `Kept disk: no additional cost — it already bills about ${formatMoney(d.monthlyCost, d.currency ?? 'USD')} per month`;
}
