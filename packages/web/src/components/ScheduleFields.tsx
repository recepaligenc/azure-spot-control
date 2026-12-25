import { useState } from 'react';
import { Chip, Group, SegmentedControl, Select, Stack, Text, TextInput } from '@mantine/core';
import type { ScheduleInput } from '@idlezero/contracts';
import { normalizeTimeInput, timeKeep } from '../ui-model/time-input';

/**
 * The ONE active-hours control (window · timezone · days): the box page's schedule editor and the create form's "Set
 * active hours?" question both render it, so the grammar, the day presets and the error texts cannot drift apart
 * (global §1.6 author rule 2). The owner of the form keeps the on/off choice and what to do with the result.
 */
// days are ISO weekdays 1..7 (1=Mon..7=Sun) — the canonical backend encoding (packages/api vm-tags.ts).
const DAY_PRESETS: Record<string, number[]> = { every: [1, 2, 3, 4, 5, 6, 7], weekdays: [1, 2, 3, 4, 5], weekend: [6, 7] };
const DAY_CHIPS: { v: string; label: string }[] = [
  { v: '1', label: 'Mon' }, { v: '2', label: 'Tue' }, { v: '3', label: 'Wed' }, { v: '4', label: 'Thu' },
  { v: '5', label: 'Fri' }, { v: '6', label: 'Sat' }, { v: '7', label: 'Sun' },
];
function dayModeOf(days: number[]): 'every' | 'weekdays' | 'weekend' | 'custom' {
  const set = [...days].sort((a, b) => a - b).join(',');
  if (set === '1,2,3,4,5,6,7') return 'every';
  if (set === '1,2,3,4,5') return 'weekdays';
  if (set === '6,7') return 'weekend';
  return 'custom';
}
// the browser's own timezone is the sensible DEFAULT (owner rule) — the user never has to reason about UTC.
const BROWSER_TZ = (() => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { return 'UTC'; } })();
const ALL_TZ = (() => { try { return (Intl as unknown as { supportedValuesOf?: (k: string) => string[] }).supportedValuesOf?.('timeZone') ?? ['UTC']; } catch { return ['UTC']; } })();

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

export interface ScheduleFieldsInitial { openUk?: string | null; closeUk?: string | null; days?: number[]; tz?: string | null }

/** The fields' state. `build()` validates, canonicalizes the typed times in place, and returns the window — or null with `err` set. */
export function useScheduleFields(initial: ScheduleFieldsInitial = {}) {
  const initDays = initial.days && initial.days.length ? initial.days : [1, 2, 3, 4, 5];
  const [open, setOpen] = useState(initial.openUk ?? '08:00');
  const [close, setClose] = useState(initial.closeUk ?? '20:00');
  // default the timezone to the saved zone (if a real IANA zone) else the BROWSER's zone — never bare UTC.
  const [tz, setTz] = useState(initial.tz && initial.tz.includes('/') ? initial.tz : BROWSER_TZ);
  const [dayMode, setDayMode] = useState<string>(dayModeOf(initDays));
  const [customDays, setCustomDays] = useState<string[]>(initDays.map(String));
  const [err, setErr] = useState<string | null>(null);

  const effectiveDays = dayMode === 'custom'
    ? customDays.map(Number).filter((d) => d >= 1 && d <= 7).sort((a, b) => a - b)
    : DAY_PRESETS[dayMode];

  const build = (): ScheduleInput | null => {
    setErr(null);
    // §4.8: normalize HERE too, not only on blur — the submit must not depend on the blur having fired.
    const openC = normalizeTimeInput(open) ?? open;
    const closeC = normalizeTimeInput(close) ?? close;
    if (openC !== open) setOpen(openC);
    if (closeC !== close) setClose(closeC);
    if (!HHMM.test(openC)) { setErr('Open must be HH:MM'); return null; }
    if (!HHMM.test(closeC)) { setErr('Close must be HH:MM'); return null; }
    if (effectiveDays.length === 0) { setErr('Pick at least one day'); return null; }
    return { enabled: true, openUk: openC, closeUk: closeC, days: effectiveDays, tz };
  };

  return { open, setOpen, close, setClose, tz, setTz, dayMode, setDayMode, customDays, setCustomDays, err, setErr, build };
}
export type ScheduleFieldsState = ReturnType<typeof useScheduleFields>;

export function ScheduleFields({ f }: { f: ScheduleFieldsState }) {
  const { open, setOpen, close, setClose, tz, setTz, dayMode, setDayMode, customDays, setCustomDays, err, setErr } = f;
  return (
    <Stack gap="xs">
      <Select
        // ALWAYS include the current tz (+ UTC): Intl.supportedValuesOf may omit UTC/Etc/UTC, and a saved zone
        // must be a valid option or the Select renders blank (codex).
        size="xs" label="Timezone" searchable data={Array.from(new Set([tz, 'UTC', ...(ALL_TZ as string[])]))} value={tz} onChange={(v) => v && setTz(v)}
        aria-label="Schedule timezone" w={240} nothingFoundMessage="No zone"
        description="Open/close are in this zone — defaults to your browser’s."
      />
      <Group gap="xs" align="flex-end">
        {/* §4.8 format-known inputs: impossible characters filtered while typing; on blur every natural shape
            (9 · 9:30 · 930 · 0930 · 9.30) canonicalizes to HH:MM — the submit regex then only fires on impossible times. */}
        <TextInput size="xs" label={`Open (${tz})`} value={open} w={130}
          onChange={(e) => { setOpen(timeKeep(e.currentTarget.value)); if (err?.startsWith('Open')) setErr(null); }}
          onBlur={() => { const n = normalizeTimeInput(open); if (n) setOpen(n); }}
          error={err && err.startsWith('Open') ? err : undefined} aria-label="Schedule open time" />
        <TextInput size="xs" label={`Close (${tz})`} value={close} w={130}
          onChange={(e) => { setClose(timeKeep(e.currentTarget.value)); if (err?.startsWith('Close')) setErr(null); }}
          onBlur={() => { const n = normalizeTimeInput(close); if (n) setClose(n); }}
          error={err && err.startsWith('Close') ? err : undefined} aria-label="Schedule close time" />
      </Group>
      <div>
        <Text size="xs" fw={500} mb={4}>Days</Text>
        <SegmentedControl
          size="xs" value={dayMode} onChange={setDayMode} aria-label="Schedule days"
          data={[{ label: 'Every day', value: 'every' }, { label: 'Weekdays', value: 'weekdays' }, { label: 'Weekend', value: 'weekend' }, { label: 'Custom', value: 'custom' }]}
        />
        {dayMode === 'custom' && (
          <Chip.Group multiple value={customDays} onChange={setCustomDays}>
            <Group gap={6} mt={6}>{DAY_CHIPS.map((d) => <Chip key={d.v} size="xs" value={d.v}>{d.label}</Chip>)}</Group>
          </Chip.Group>
        )}
        {err === 'Pick at least one day' && <Text size="xs" c="red.7" mt={4}>{err}</Text>}
      </div>
    </Stack>
  );
}
