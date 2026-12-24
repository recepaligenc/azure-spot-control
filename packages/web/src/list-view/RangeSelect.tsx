import { Group, Select, Text } from '@mantine/core';

/**
 * A BOUNDED min–max range control for a DISCRETE / standard-domain field (§4.8 + §4.9): the user PICKS from the
 * real values present (via `discreteDomain`), never types a free number. Two Selects — a lower bound and an upper
 * bound — each constrained to the domain; the upper list is clamped to ≥ the chosen lower (and vice-versa) so an
 * impossible min>max range can't be entered by construction. `null` bound = open on that end ("Any").
 */
export function RangeSelect({
  label,
  domain,
  min,
  max,
  onChange,
}: {
  label: string;
  domain: number[];
  min: number | null;
  max: number | null;
  onChange: (next: { min: number | null; max: number | null }) => void;
}) {
  const opt = (v: number) => ({ value: String(v), label: String(v) });
  const ANY = { value: '', label: 'Any' };
  const lowerData = [ANY, ...domain.filter((v) => max == null || v <= max).map(opt)];
  const upperData = [ANY, ...domain.filter((v) => min == null || v >= min).map(opt)];

  return (
    <Group gap="xs" wrap="nowrap" aria-label={`${label} range`}>
      <Text size="xs" w={72}>{label}</Text>
      <Select
        aria-label={`${label} minimum`}
        data={lowerData}
        value={min == null ? '' : String(min)}
        onChange={(v) => onChange({ min: v ? Number(v) : null, max })}
        allowDeselect={false}
        w={84}
        size="xs"
      />
      <Text size="xs" c="dimmed" aria-hidden>–</Text>
      <Select
        aria-label={`${label} maximum`}
        data={upperData}
        value={max == null ? '' : String(max)}
        onChange={(v) => onChange({ min, max: v ? Number(v) : null })}
        allowDeselect={false}
        w={84}
        size="xs"
      />
    </Group>
  );
}
