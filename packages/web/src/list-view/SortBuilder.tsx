import { ActionIcon, Button, Group, SegmentedControl, Select, Stack, Text } from '@mantine/core';
import type { FieldSpec, SortCriterion, SortDir } from './list-view';

/**
 * The multi-key SORT builder (§4.9): an ORDERED list of {field, direction} keys the user composes — add, remove,
 * reorder (up/down), and flip each key's own asc/desc. Layout-agnostic (both design A and B compose this). Fully
 * keyboard-operable with accessible names + an announced criterion order/direction (§4.5) — a11y is not deferred:
 * reordering uses labelled move-up/down buttons (keyboard-native) rather than mouse-only drag. Sort is NEVER a
 * single field with a baked-in direction — that fusion is the defect §4.9 removes.
 */
export function SortBuilder<T>({
  fields,
  value,
  onChange,
}: {
  fields: Record<string, FieldSpec<T>>;
  value: SortCriterion[];
  onChange: (next: SortCriterion[]) => void;
}) {
  const options = Object.values(fields).map((f) => ({ value: f.id, label: f.label }));
  const used = new Set(value.map((c) => c.field));
  const firstUnused = options.find((o) => !used.has(o.value))?.value;

  const patch = (i: number, p: Partial<SortCriterion>) => onChange(value.map((c, idx) => (idx === i ? { ...c, ...p } : c)));
  const remove = (i: number) => onChange(value.filter((_, idx) => idx !== i));
  const move = (i: number, dir: -1 | 1) => {
    const j = i + dir;
    if (j < 0 || j >= value.length) return;
    const next = [...value];
    [next[i], next[j]] = [next[j], next[i]];
    onChange(next);
  };
  const add = () => { if (firstUnused) onChange([...value, { field: firstUnused, dir: 'asc' }]); };

  return (
    <Stack gap="xs" role="group" aria-label="Sort order">
      {value.length === 0 && <Text size="xs" c="dimmed">No sort — showing the default order.</Text>}
      {value.map((c, i) => {
        const label = fields[c.field]?.label ?? c.field;
        return (
          <Group key={`${c.field}-${i}`} gap="xs" wrap="nowrap">
            <Text size="xs" c="dimmed" w={16} ta="center" aria-hidden>{i + 1}</Text>
            <Select
              aria-label={`Sort key ${i + 1} field`}
              data={options.filter((o) => o.value === c.field || !used.has(o.value))}
              value={c.field}
              onChange={(v) => v && patch(i, { field: v })}
              allowDeselect={false}
              w={168}
              size="xs"
            />
            <SegmentedControl
              aria-label={`Sort key ${i + 1} direction`}
              size="xs"
              value={c.dir}
              onChange={(v) => patch(i, { dir: v as SortDir })}
              data={[{ value: 'asc', label: '↑ Asc' }, { value: 'desc', label: '↓ Desc' }]}
            />
            <ActionIcon aria-label={`Move sort key ${i + 1} up`} variant="subtle" size="sm" disabled={i === 0} onClick={() => move(i, -1)}>↑</ActionIcon>
            <ActionIcon aria-label={`Move sort key ${i + 1} down`} variant="subtle" size="sm" disabled={i === value.length - 1} onClick={() => move(i, 1)}>↓</ActionIcon>
            <ActionIcon aria-label={`Remove sort key ${i + 1} (${label})`} variant="subtle" color="red" size="sm" onClick={() => remove(i)}>✕</ActionIcon>
          </Group>
        );
      })}
      <Button size="xs" variant="light" onClick={add} disabled={!firstUnused} style={{ alignSelf: 'flex-start' }}>＋ Add sort field</Button>
    </Stack>
  );
}
