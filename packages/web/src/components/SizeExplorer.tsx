import { useEffect, useMemo, useState } from 'react';
import { Alert, Badge, Button, Collapse, CloseButton, Group, Loader, ScrollArea, Select, Stack, Switch, Text, TextInput, UnstyledButton } from '@mantine/core';
import { VM_SIZE_CATEGORY_META, regionLabel, type LiveVmSizeV1, type SizePriceV1, type VmSizeCatalogV1, type VmSizeCategoryV1 } from '@idlezero/contracts';
import { api } from '../api';
import { StatusBadge } from './StatusBadge'; // AA-contrast-guaranteed badge (§4.5) — a raw outline/teal badge fails
import { SortBuilder } from '../list-view/SortBuilder';
import { RangeSelect } from '../list-view/RangeSelect';
import { applyListView, discreteDomain, groupItems, type FieldSpec, type FilterSpec, type SortCriterion } from '../list-view/list-view';
import { ALERT_A11Y } from './alert-a11y';

/**
 * M16 — the "Choose a size" explorer (design B, GATE-B1 owner-picked 2026-07-12): the region's LIVE Azure size
 * catalog (Resource SKUs, cached 1 day), narrowed + ordered through the shared LIST-VIEW model (§4.9) — filter,
 * group, and sort are three DISTINCT axes: a left filter rail (search · facet chips · BOUNDED §4.8 range selects,
 * never a free number) + a top sort/group bar with a MULTI-KEY sort builder. Defaults to "best value" ($/vCPU) so
 * the top row is already the right pick (§4.10). Each row shows its SPOT + ON-DEMAND price (compute-only, — not $0
 * when unknown — DOMAIN cost-honesty). Restricted sizes are shown but not selectable (honest, never hidden).
 */
const CATEGORY_ORDER: VmSizeCategoryV1[] = ['general-purpose', 'compute-optimized', 'memory-optimized', 'storage-optimized', 'gpu', 'hpc', 'confidential', 'other'];
type Load = { s: 'loading' } | { s: 'error'; m: string } | { s: 'ok'; data: VmSizeCatalogV1 };
type Range = { min: number | null; max: number | null };
const EMPTY_RANGE: Range = { min: null, max: null };

/** A compact hourly rate, — (never $0) when the rate is unknown — the DOMAIN cost-honesty rule. Adaptive decimals:
 *  ≥$1 shows 2 places ("$3.60" — not "$3.600", which reads as a thousands figure in dot-thousands locales); a
 *  sub-dollar rate keeps 3 places ("$0.019") where the precision matters. */
const fmtRate = (n: number | null | undefined) => (n == null ? '—' : `$${n >= 1 ? n.toFixed(2) : n.toFixed(3)}`);
const isGpu = (z: LiveVmSizeV1) => z.category === 'gpu' || (z.gpus ?? 0) > 0;

export function SizeExplorer({ opened, accountId, region: initialRegion, current, onSelect, onClose }: {
  opened: boolean; accountId: string | null; region: string; current: string;
  onSelect: (size: LiveVmSizeV1, region: string) => void; onClose: () => void;
}) {
  const [load, setLoad] = useState<Load>({ s: 'loading' });
  const [region, setRegion] = useState(initialRegion);
  const [q, setQ] = useState('');
  const [cat, setCat] = useState<string | null>(null);
  const [vcpu, setVcpu] = useState<Range>(EMPTY_RANGE);
  const [ram, setRam] = useState<Range>(EMPTY_RANGE);
  const [disks, setDisks] = useState<Range>(EMPTY_RANGE);
  const [gpuOnly, setGpuOnly] = useState(false);
  const [spotOnly, setSpotOnly] = useState(false);
  const [availableOnly, setAvailableOnly] = useState(true); // default: hide sizes this subscription can't deploy (restricted)
  // Default FLAT (not grouped) so the best-value sort puts the GLOBAL best pick as the top row (§4.10) — grouping is
  // an opt-in browse mode. Grouping by purpose would make row #1 merely the cheapest general-purpose size (codex).
  const [groupByPurpose, setGroupByPurpose] = useState(false);
  // Sort is a MULTI-KEY ordered list (§4.9). Default = best value ($/vCPU asc) so the top row is already the pick (§4.10).
  const [sort, setSort] = useState<SortCriterion[]>([{ field: 'value', dir: 'asc' }]);
  const [prices, setPrices] = useState<Map<string, SizePriceV1>>(new Map());
  const [priceTick, setPriceTick] = useState(0); // drives the "keep refetching while the bulk price warm fills in" retry
  const [picked, setPicked] = useState<string>(current);

  useEffect(() => { if (opened) { setRegion(initialRegion); setPicked(current); } }, [opened, initialRegion, current]);

  useEffect(() => {
    if (!opened) return;
    let ignore = false; // drop a stale response (a slower previous-region fetch must not overwrite the newer one)
    setLoad({ s: 'loading' });
    if (!accountId) { setLoad({ s: 'error', m: 'Pick a cloud account first.' }); return; }
    api.mt.cost.vmSizes(accountId, region).then(
      (data) => { if (!ignore) setLoad({ s: 'ok', data }); },
      (e: unknown) => { if (!ignore) setLoad({ s: 'error', m: e instanceof Error ? e.message : 'Failed to load sizes' }); },
    );
    return () => { ignore = true; };
  }, [opened, accountId, region]);

  // Memoised so its identity is stable across renders — the price effect + downstream useMemos depend on it. MUST be
  // declared before the price effect that reads it (temporal-dead-zone: an effect closing over a later const throws).
  const sizes = useMemo(() => (load.s === 'ok' ? load.data.sizes : []), [load]);

  // Reset the price state + retry cycle when the region/open changes (a region change must never sort/label with the
  // PRIOR region's rates — codex).
  useEffect(() => { setPrices(new Map()); setPriceTick(0); }, [opened, region]);

  // Per-row prices from the region price feed, joined by size name. BEST-EFFORT — a failure never breaks the list
  // (rows show "—", never $0). The server prices the WHOLE catalog via a background bulk Retail warm, so on the first
  // open the map can be SPARSE (only cached sizes) and fill in over ~1 min: while coverage is low we REFETCH a few
  // times so the prices appear on their own, without the user reloading.
  useEffect(() => {
    if (!opened) return;
    let ignore = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    Promise.resolve(api.mt.cost.sizes?.(region)).then(
      (list) => {
        if (ignore) return;
        const map = list ? new Map(list.sizes.map((p) => [p.size, p])) : new Map<string, SizePriceV1>();
        setPrices(map);
        const priced = sizes.filter((z) => { const p = map.get(z.name); return !!p && (p.spotHourly != null || p.onDemandHourly != null); }).length;
        // Only keep polling when there IS a price endpoint that returned a (sparse) list still warming — never schedule
        // a retry when the endpoint is absent (list undefined), which also avoids a dangling timer in tests.
        if (list && sizes.length > 0 && priced < sizes.length * 0.6 && priceTick < 6) {
          timer = setTimeout(() => { if (!ignore) setPriceTick((t) => t + 1); }, 8000 + priceTick * 5000);
        }
      },
      () => { if (!ignore) setPrices(new Map()); },
    );
    return () => { ignore = true; if (timer) clearTimeout(timer); };
  }, [opened, region, priceTick, sizes]);

  // Memoised so its identity is stable across renders — the downstream useMemos depend on it (react-hooks/exhaustive-deps).
  // The SORT/FILTER field registry — the ONE declaration that drives both the sort keys and the typed filter
  // controls (§4.9). `value` = spot $/vCPU (the value metric); price fields read the best-effort prices map.
  const fields: Record<string, FieldSpec<LiveVmSizeV1>> = useMemo(() => ({
    value: { id: 'value', label: '$/vCPU (value)', value: (z) => { const s = prices.get(z.name)?.spotHourly; return s != null && z.vCpus ? s / z.vCpus : null; } }, // UNROUNDED — rounding could tie distinct ratios (codex)
    vcpu: { id: 'vcpu', label: 'vCPU', value: (z) => z.vCpus, control: 'discrete' },
    ram: { id: 'ram', label: 'RAM GiB', value: (z) => z.ramGiB, control: 'discrete' },
    disks: { id: 'disks', label: 'Data disks', value: (z) => z.maxDataDisks, control: 'discrete' },
    gpu: { id: 'gpu', label: 'GPU count', value: (z) => (isGpu(z) ? (z.gpus ?? 0.5) : null) },
    spot: { id: 'spot', label: 'spot $/hr', value: (z) => prices.get(z.name)?.spotHourly ?? null },
    ondemand: { id: 'ondemand', label: 'on-demand $/hr', value: (z) => prices.get(z.name)?.onDemandHourly ?? null },
    purpose: { id: 'purpose', label: 'Purpose', value: (z) => CATEGORY_ORDER.indexOf(z.category) },
  }), [prices]);

  const inRange = (v: number | null | undefined, r: Range) => (r.min == null || (v ?? -Infinity) >= r.min) && (r.max == null || (v ?? Infinity) <= r.max);

  // FILTER axis — a FilterSpec[] (kept entirely separate from SORT). Discrete ranges use the bounded selects below.
  const filters: FilterSpec<LiveVmSizeV1>[] = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const out: FilterSpec<LiveVmSizeV1>[] = [];
    if (availableOnly) out.push({ id: 'available', test: (z) => !z.restricted });
    if (needle) out.push({ id: 'search', test: (z) => z.name.toLowerCase().includes(needle) });
    if (cat) out.push({ id: 'cat', test: (z) => z.category === cat });
    if (gpuOnly) out.push({ id: 'gpu', test: isGpu });
    if (spotOnly) out.push({ id: 'spot', test: (z) => z.spotCapable });
    out.push({ id: 'vcpu', test: (z) => inRange(z.vCpus, vcpu) });
    out.push({ id: 'ram', test: (z) => inRange(z.ramGiB, ram) });
    out.push({ id: 'disks', test: (z) => inRange(z.maxDataDisks, disks) });
    return out;
  }, [q, cat, availableOnly, gpuOnly, spotOnly, vcpu, ram, disks]);

  const ordered = useMemo(() => applyListView(sizes, { filters, sort, fields }), [sizes, filters, sort, fields]);
  const restrictedHidden = useMemo(() => (availableOnly ? sizes.filter((z) => z.restricted).length : 0), [sizes, availableOnly]);
  // GROUP axis (presentation) — by purpose category, in the canonical CATEGORY_ORDER; off = one flat list.
  const groups = useMemo(() => {
    if (!groupByPurpose) return [{ key: '', items: ordered }];
    const raw = groupItems(ordered, fields.purpose);
    return raw.map((g) => ({ key: CATEGORY_ORDER[Number(g.key)] as VmSizeCategoryV1, items: g.items }))
      .sort((a, b) => CATEGORY_ORDER.indexOf(a.key as VmSizeCategoryV1) - CATEGORY_ORDER.indexOf(b.key as VmSizeCategoryV1));
  }, [ordered, groupByPurpose, fields]);

  const domVcpu = useMemo(() => discreteDomain(sizes, fields.vcpu), [sizes, fields]);
  const domRam = useMemo(() => discreteDomain(sizes, fields.ram), [sizes, fields]);
  const domDisks = useMemo(() => discreteDomain(sizes, fields.disks), [sizes, fields]);

  // The "BEST VALUE" badge marks the GLOBAL best-value size — the lowest known $/vCPU across the WHOLE catalog
  // (unfiltered, non-restricted, known price), so filtering/sorting can never move the badge to a merely-cheapest
  // remaining match (codex). It is badged wherever that size appears in the list.
  const bestValueName = useMemo(() => {
    let best: string | undefined;
    let bestVal = Infinity;
    for (const z of sizes) {
      if (z.restricted) continue;
      const v = fields.value.value(z);
      if (typeof v === 'number' && v < bestVal) { bestVal = v; best = z.name; }
    }
    return best;
  }, [sizes, fields]);
  const resetFilters = () => { setQ(''); setCat(null); setVcpu(EMPTY_RANGE); setRam(EMPTY_RANGE); setDisks(EMPTY_RANGE); setGpuOnly(false); setSpotOnly(false); setAvailableOnly(true); };

  const catData =[{ value: '', label: 'All categories' }, ...CATEGORY_ORDER.map((c) => ({ value: c, label: VM_SIZE_CATEGORY_META[c].label }))];
  const sortFields = { value: fields.value, vcpu: fields.vcpu, ram: fields.ram, gpu: fields.gpu, disks: fields.disks, spot: fields.spot, ondemand: fields.ondemand };

  // The result row makes COST the visual hero — the size choice seriously drives spend, so the headline rate (spot
  // when available, else on-demand) is large + coloured, with the 24/7 monthly and the spot-vs-on-demand saving right
  // there. Unknown rates stay "—" (never $0). Specs are secondary. Selected/best-value rows are tinted.
  const renderRow = (z: LiveVmSizeV1) => {
    const p = prices.get(z.name);
    const headlineSpot = z.spotCapable && p?.spotHourly != null;
    const headline = headlineSpot ? p!.spotHourly! : p?.onDemandHourly ?? null;
    const monthly = headlineSpot && p?.spotHourly != null ? Math.round(p.spotHourly * 730) : p?.onDemandMonthly247 ?? null;
    const savingPct = headlineSpot && p?.spotHourly != null && p?.onDemandHourly ? Math.round((1 - p.spotHourly / p.onDemandHourly) * 100) : null;
    const isBest = z.name === bestValueName;
    return (
      <UnstyledButton
        key={z.name} disabled={z.restricted} onClick={() => !z.restricted && setPicked(z.name)}
        aria-label={`Choose ${z.name}`}
        style={{
          display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, rowGap: 6, flexWrap: 'wrap', padding: '10px 12px',
          borderRadius: 10, border: `${picked === z.name || isBest ? 2 : 1}px solid var(--mantine-color-${picked === z.name ? 'teal-6' : isBest ? 'teal-5' : 'gray-3'})`,
          opacity: z.restricted ? 0.55 : 1, background: picked === z.name || isBest ? 'var(--mantine-color-teal-0)' : 'var(--mantine-color-white)',
          cursor: z.restricted ? 'not-allowed' : 'pointer', minWidth: 0,
        }}
      >
        <div style={{ minWidth: 150, flex: '1 1 auto' }}>
          <Group gap={6} wrap="nowrap">
            <Text fw={700} size="sm" truncate>{z.name}</Text>
            {isBest && <Badge size="xs" variant="filled" color="teal.9">BEST VALUE</Badge>}
            {isGpu(z) && <StatusBadge size="xs" color="grape">GPU{z.gpus != null ? ` ×${z.gpus}` : ''}</StatusBadge>}
            {z.restricted && <StatusBadge size="xs" color="orange">restricted</StatusBadge>}
          </Group>
          {/* List row stays low-density: name + vCPU/RAM + price are the decision factors. The max data-disk COUNT is
              a secondary capability shown as extra info on the SELECTED size (SaasCreate sizeSpecLine) — owner rule. */}
          <Text size="xs" c="dimmed" mt={2}>{z.vCpus ?? '—'} vCPU · {z.ramGiB ?? '—'} GiB{z.spotCapable ? '' : ' · on-demand only'}</Text>
        </div>
        <div style={{ textAlign: 'right', flexShrink: 0 }}>
          {headline == null ? (
            <Text fw={700} size="lg" c="dimmed">—<Text span size="xs" c="dimmed"> /hr</Text></Text>
          ) : (
            <>
              <Group gap={6} justify="flex-end" wrap="nowrap">
                <Text fw={800} size="lg" c={headlineSpot ? 'teal.9' : undefined} lh={1.1}>{fmtRate(headline)}<Text span size="xs" c="dimmed"> /hr {headlineSpot ? 'spot' : 'on-demand'}</Text></Text>
                {savingPct != null && savingPct > 0 && fmtRate(headline) !== fmtRate(p?.onDemandHourly) && <Badge size="sm" variant="light" color="teal">save {savingPct}%</Badge>}
              </Group>
              <Text size="xs" c="dimmed" mt={2}>
                {monthly != null ? `≈ $${monthly.toLocaleString()}/mo 24/7` : ''}
                {headlineSpot && p?.onDemandHourly != null ? ` · on-demand ${fmtRate(p.onDemandHourly)}/hr` : ''}
              </Text>
            </>
          )}
        </div>
      </UnstyledButton>
    );
  };

  return (
    <Collapse in={opened}>
      <div
        id="size-explorer-panel" role="group" aria-label={`Choose a size — ${regionLabel(region)}`}
        style={{ border: '1px solid var(--mantine-color-teal-3)', borderRadius: 8, padding: 12, marginTop: 4 }}
      >
        <Group justify="space-between" mb="xs">
          <Text fw={600} size="sm">Choose a size — {regionLabel(region)}</Text>
          <CloseButton aria-label="Close size chooser" onClick={onClose} />
        </Group>

        {load.s === 'loading' ? (
          <Group justify="center" p="xl"><Loader aria-label="Loading sizes" /></Group>
        ) : load.s === 'error' ? (
          <Alert color="red" title="Couldn’t load sizes">{load.m}</Alert>
        ) : (
          <Stack gap="sm">
            {load.data.source !== 'azure-live' && (
              <Alert {...ALERT_A11Y} color="yellow" variant="light" title={load.data.source === 'cache' ? 'Cached list' : 'Built-in subset'}>
                {load.data.note || `Showing a ${load.data.source} list.`}
              </Alert>
            )}

            {/* TOP BAR — SORT & GROUP (distinct region from the filter rail) */}
            <Group justify="space-between" align="flex-start" wrap="wrap" gap="sm" style={{ background: 'var(--mantine-color-teal-0)', border: '1px solid var(--mantine-color-teal-2)', borderRadius: 8, padding: 8 }}>
              <Stack gap={6} style={{ flex: 1, minWidth: 280 }}>
                <Text size="xs" fw={800} c="teal.9" tt="uppercase" style={{ letterSpacing: '0.5px' }}>Sort &amp; group</Text>
                <SortBuilder fields={sortFields} value={sort} onChange={setSort} />
              </Stack>
              <Switch label="Group by purpose" checked={groupByPurpose} onChange={(e) => setGroupByPurpose(e.currentTarget.checked)} size="xs" mt={22} />
            </Group>

            <Group align="flex-start" wrap="wrap" gap="md">
              {/* LEFT RAIL — FILTER (bounded controls, no free numbers). Wraps ABOVE the results on narrow. */}
              <Stack gap="sm" style={{ flex: '1 1 220px', minWidth: 200, maxWidth: 280 }}>
                <Text size="xs" fw={800} c="teal.9" tt="uppercase" style={{ letterSpacing: '0.5px' }}>Filter</Text>
                <TextInput value={q} onChange={(e) => setQ(e.currentTarget.value)} placeholder="D2as · NC · E16…" aria-label="Search sizes" size="xs" />
                <Group gap={6} wrap="wrap">
                  <Switch label="Spot-capable" checked={spotOnly} onChange={(e) => setSpotOnly(e.currentTarget.checked)} size="xs" />
                  <Switch label="GPU" checked={gpuOnly} onChange={(e) => setGpuOnly(e.currentTarget.checked)} size="xs" />
                  <Switch label="Available only" checked={availableOnly} onChange={(e) => setAvailableOnly(e.currentTarget.checked)} size="xs" />
                </Group>
                <Select data={catData} value={cat ?? ''} onChange={(v) => setCat(v || null)} placeholder="Category" aria-label="Category" size="xs" />
                <Text size="xs" fw={700} mt={4}>Ranges — pick real values</Text>
                <RangeSelect label="vCPU" domain={domVcpu} min={vcpu.min} max={vcpu.max} onChange={setVcpu} />
                <RangeSelect label="RAM GiB" domain={domRam} min={ram.min} max={ram.max} onChange={setRam} />
                <RangeSelect label="Data disks" domain={domDisks} min={disks.min} max={disks.max} onChange={setDisks} />
                <Text size="xs" c="dimmed">{ordered.length} of {sizes.length} match{restrictedHidden > 0 ? ` · ${restrictedHidden} restricted hidden` : ''}</Text>
                <Button size="xs" variant="light" onClick={resetFilters} style={{ alignSelf: 'flex-start' }}>Reset filters</Button>
              </Stack>

              {/* RESULTS */}
              <Stack gap="xs" style={{ flex: '3 1 320px', minWidth: 0 }}>
                <Text size="xs" c="dimmed">Prices are PAYG list, compute-only — an unknown rate shows —, never $0.</Text>
                <ScrollArea h={360} type="auto">
                  {ordered.length === 0 ? (
                    <Text c="dimmed" ta="center" p="md">No sizes match those filters.</Text>
                  ) : groupByPurpose ? (
                    <Stack gap="lg">
                      {groups.map(({ key, items }) => (
                        <div key={String(key)}>
                          <Text size="xs" fw={800} tt="uppercase" c="teal.9" style={{ letterSpacing: '0.5px' }}>{VM_SIZE_CATEGORY_META[key as VmSizeCategoryV1].label}</Text>
                          <Text size="xs" c="dimmed" mb={4}>{VM_SIZE_CATEGORY_META[key as VmSizeCategoryV1].purpose}</Text>
                          <Stack gap={4}>{items.map(renderRow)}</Stack>
                        </div>
                      ))}
                    </Stack>
                  ) : (
                    <Stack gap={4}>{ordered.map(renderRow)}</Stack>
                  )}
                </ScrollArea>
              </Stack>
            </Group>

            <Group justify="space-between" mt="xs">
              <Text size="sm" fw={600}>Selected: {picked}</Text>
              <Group gap="xs">
                <Button variant="default" size="xs" onClick={onClose}>Cancel</Button>
                <Button
                  size="xs"
                  disabled={!!load.data.sizes.find((z) => z.name === picked)?.restricted}
                  onClick={() => { const z = load.data.sizes.find((s) => s.name === picked); if (z && !z.restricted) onSelect(z, region); }}
                >Select</Button>
              </Group>
            </Group>
          </Stack>
        )}
      </div>
    </Collapse>
  );
}
