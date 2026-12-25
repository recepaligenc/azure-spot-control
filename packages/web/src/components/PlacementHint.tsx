import { useEffect, useState } from 'react';
import { Group, Stack, Text, Tooltip } from '@mantine/core';
import type { RegionV1, SelectedSizePriceV1 } from '@idlezero/contracts';
import { api, type MtAccount, type MtEviction, type PlacementAdvice } from '../api';
import { EXPRESS_NEW_CONNECTION_TEXT } from './ExpressAccountMarks';
import { placementEvictions, placementGeography, placementSpotPrice } from '../lib/placement-context';

type S = { s: 'idle' } | { s: 'loading' } | { s: 'done'; a: PlacementAdvice } | { s: 'failed' };
type Read<T> = { key: string; s: 'loading' | 'failed' } | { key: string; s: 'done'; value: T };

/**
 * "Is spot capacity likely here?" — shown where the size and region are actually chosen (decision D13, group C).
 *
 * WHY IT IS NOT A SCREEN. Azure's spot placement score is only useful at the moment somebody is picking a size
 * and a region; a score table on a page of its own would be a number nobody is holding a decision next to. So
 * it rides the create form, beside the two controls it is about.
 *
 * WHAT IT REFUSES TO IMPLY (DOMAIN §4). Spot has four distinct start-blocking classes — capacity, quota, price,
 * and a size a region does not offer — and each has a different remedy. This answers exactly one of them, so it
 * says "capacity" in its own label and its tooltip names the three it does not cover. A generic "looks good"
 * badge here would collapse the four into one, which is the precise thing the domain forbids.
 *
 * AND IT NEVER INVENTS A FIGURE. Azure answers in WORDS — High, Medium, Low — and this shows the word (it rendered
 * "N/100" until 2026-09-22, a scale Azure does not use, so every real answer read as unknown). An unscored region
 * renders "—" with the reason, never as Low; a size the region does not offer, and a quota Azure says is missing,
 * are shown as what they are: two further blocks with their own remedies.
 */
/** Azure scores at most eight regions per request; the server caps the query at the same number. */
const MAX_CANDIDATES = 8;

/**
 * GRANT-1 (codex 5W2-B3/B4) — ONE rule from the server's `express` summary to what a refused placement score means:
 *  · `new-connection` — a whole-subscription connection: only a new, resource-group connection gets the current set;
 *  · `older` — ONLY on an explicit `permissionsNeedUpdate: true`: re-authorizing installs the score action;
 *  · `current` — `permissionsNeedUpdate: false`; `unknown` — an express account the server sent no summary for.
 * Neither of the last two may be told its permissions are old. Null for every non-express account.
 */
export type ExpressPlacementState = 'older' | 'current' | 'unknown' | 'new-connection' | null;
export function expressPlacementState(account: Pick<MtAccount, 'source' | 'express'> | null | undefined): ExpressPlacementState {
  if (account?.source !== 'express-app') return null;
  const summary = account.express;
  if (!summary) return 'unknown';
  if (summary.updateRequiresNewConnection === true) return 'new-connection';
  if (summary.permissionsNeedUpdate === true) return 'older';
  return summary.permissionsNeedUpdate === false ? 'current' : 'unknown';
}
const WORD = { high: 'High chance', medium: 'Medium chance', low: 'Low chance' } as const;
const RANK = { high: 3, medium: 2, low: 1 } as const;

export function PlacementHint({
  accountId,
  size,
  region,
  candidateRegions = [],
  regionMetadata = [],
  expressPermissions = null,
}: {
  accountId: string | null;
  /** GRANT-1: what a refused score means for this account — see `expressPlacementState`. Null for non-express accounts. */
  expressPermissions?: ExpressPlacementState;
  size: string;
  region: string;
  /**
   * The OTHER regions worth comparing against — the form's own region options.
   *
   * Without them this asked about the chosen region ALONE, which quietly made the "better odds elsewhere" line
   * unreachable: with one region in the answer, `best` is either that region or null, so the component could
   * never have something else to suggest. Found by looking at the rendered screen, not by a failing test — the
   * same defect shape as the capability that was built and never called.
   */
  candidateRegions?: string[];
  /** Only metadata belonging to the selected account; old cache/fallback entries may have no geography. */
  regionMetadata?: RegionV1[];
}) {
  const [response, setResponse] = useState<{ key: string; state: S } | null>(null);
  const [price, setPrice] = useState<Read<SelectedSizePriceV1> | null>(null);
  const [eviction, setEviction] = useState<Read<MtEviction> | null>(null);
  // Stable across renders so the effect does not re-fire on a new array identity with the same contents.
  const candidates = [region, ...candidateRegions].filter(Boolean).join(',');
  const requestKey = JSON.stringify([accountId, size, region, candidates]);
  // Key at render time as well as in effect cleanup: an old answer must never flash beside a new choice.
  const st: S = !accountId || !size || !region ? { s: 'idle' }
    : response?.key === requestKey ? response.state : { s: 'loading' };

  useEffect(() => {
    if (!accountId || !size || !region) return;
    let live = true;
    setResponse({ key: requestKey, state: { s: 'loading' } });
    const regions = [...new Set(candidates.split(','))].slice(0, MAX_CANDIDATES);
    api.mt.vms.placement(accountId, size, regions).then(
      (a) => { if (live) setResponse({ key: requestKey, state: a.size === size ? { s: 'done', a } : { s: 'failed' } }); },
      // A failure here must never block creating a box: this is advice, not a gate.
      () => { if (live) setResponse({ key: requestKey, state: { s: 'failed' } }); },
    );
    return () => { live = false; };
  }, [accountId, size, region, candidates, requestKey]);

  const standing = (x: PlacementAdvice['scores'][number] | undefined) =>
    x && !x.restricted && x.quotaAvailable !== false && x.level ? RANK[x.level] : 0;
  const bestRegion = st.s === 'done' && st.a.reason === 'ok' && st.a.best && st.a.best !== region
    && [...new Set(candidates.split(','))].slice(0, MAX_CANDIDATES).includes(st.a.best)
    && standing(st.a.scores.find((x) => x.region === st.a.best)) > standing(st.a.scores.find((x) => x.region === region))
    ? st.a.best : null;
  const priceKey = JSON.stringify([accountId, size, region, bestRegion]);

  useEffect(() => {
    if (!accountId || !bestRegion) return;
    let live = true;
    setPrice({ key: priceKey, s: 'loading' });
    // Price only the suggested region; failures are independent of capacity and recorded history.
    Promise.resolve().then(() => api.mt.cost.sizePrice(bestRegion, size)).then(
      (value) => { if (live) setPrice({ key: priceKey, s: 'done', value }); },
      () => { if (live) setPrice({ key: priceKey, s: 'failed' }); },
    );
    return () => { live = false; };
  }, [accountId, bestRegion, size, region, priceKey]);

  useEffect(() => {
    if (!accountId) return;
    let live = true;
    setEviction({ key: accountId, s: 'loading' });
    // This endpoint aggregates the organization, not this account. One read per account selection, not per SKU.
    Promise.resolve().then(() => api.mt.eviction()).then(
      (value) => { if (live) setEviction({ key: accountId, s: 'done', value }); },
      () => { if (live) setEviction({ key: accountId, s: 'failed' }); },
    );
    return () => { live = false; };
  }, [accountId]);

  if (st.s === 'idle') return null;

  const label = (() => {
    if (st.s === 'loading') return 'checking…';
    if (st.s === 'failed') return '—';
    // The role is NAMED: "needs permission" alone left an operator guessing which one (Azure: Compute Recommendations Role).
    if (st.a.reason === 'forbidden') {
      if (expressPermissions === 'older') return '— This connection’s confirmed permissions do not include the spot placement score — update the permissions (an Azure administrator signs in again).';
      // A whole-subscription connection cannot be updated by signing in again (SCOPE=RG): the accounts screen's remedy.
      if (expressPermissions === 'new-connection') return `— Azure refused the spot placement score. ${EXPRESS_NEW_CONNECTION_TEXT}`;
      if (expressPermissions === 'current' || expressPermissions === 'unknown') return '— Azure refused the spot placement score for this connection; check the account on the Cloud accounts screen.';
      return '— (needs the Compute Recommendations Role to read it)';
    }
    if (st.a.reason === 'unavailable') return '— (Azure did not say)';
    const here = st.a.scores.find((x) => x.region === region);
    if (!here) return '— (Azure did not say)';
    if (here.restricted) return 'this size is not offered to your subscription here';
    if (here.level == null) return '— (Azure had no fresh data)';
    // Quota is a DIFFERENT block (DOMAIN §4): said beside the capacity word, never folded into it.
    return `${WORD[here.level]} of spot capacity${here.quotaAvailable === false ? ' · but no quota for it' : ''}`;
  })();

  // The elsewhere-suggestion is the actionable half: a low score is only useful next to somewhere better.
  // "Better" means STRICTLY better (F5): a tie with the chosen region is not a reason to move — it used to say
  // "better odds in eastus" to someone who had chosen an equally High westeurope.
  const elsewhere = bestRegion ? `Better capacity odds in ${bestRegion}.` : null;
  const currentPrice = price?.key === priceKey ? price : null;
  const priceLabel = bestRegion && currentPrice?.s === 'done' ? placementSpotPrice(currentPrice.value, size, bestRegion) : null;
  const currentEviction = eviction?.key === accountId ? eviction : null;
  const evictionCount = bestRegion && currentEviction?.s === 'done' ? placementEvictions(currentEviction.value, size, bestRegion) : null;
  const geography = bestRegion ? placementGeography(regionMetadata, region, bestRegion) : { kind: 'unknown' as const };

  // The answer's own time (DA8): Azure's word is only true when it was given, and a cached answer can be minutes old.
  const askedAt = st.s === 'done' && st.a.reason === 'ok' && !Number.isNaN(Date.parse(st.a.asOf))
    ? ` Azure answered at ${new Date(st.a.asOf).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}.`
    : '';
  const note = (st.s === 'done' ? st.a.note : 'Capacity only — it says nothing about your quota, your max-price bid, or whether the size exists there.') + askedAt;

  return (
    <Stack gap={4} mt={4}>
      <Group gap={6} wrap="wrap">
        <Text size="xs" c="dimmed">Spot capacity here:</Text>
        <Tooltip label={note} multiline w={300} withArrow>
          {/* The figure carries the caveat with it: a number a reader can hover is a number they can qualify. */}
          <Text size="xs" fw={500} style={{ cursor: 'help' }}>{label}</Text>
        </Tooltip>
        {elsewhere ? <Text size="xs" c="dimmed">{elsewhere}</Text> : null}
      </Group>
      {bestRegion ? <Stack gap={2} role="group" aria-label={`Suggested region context for ${bestRegion}`}>
        <Text size="xs">Spot list price: {currentPrice === null || currentPrice.s === 'loading' ? 'checking…' : priceLabel ?? 'unavailable'}.</Text>
        <Text size="xs">30-day eviction records: {currentEviction === null || currentEviction.s === 'loading' ? 'checking…'
          : evictionCount !== null ? `${evictionCount} for this SKU/region in your organization`
            : currentEviction.s === 'failed' ? 'unknown — history unavailable' : 'unknown — no attributed history for this SKU/region'}.</Text>
        <Text size="xs" fw={geography.kind === 'different' ? 600 : undefined}>
          {geography.kind === 'different' ? `Different Azure geography: ${geography.from} → ${geography.to}. Check latency and data-residency needs.`
            : geography.kind === 'same' ? `Azure geography: ${geography.from} → ${geography.to}. This does not establish latency or data-residency compliance.`
              : 'Geography comparison unavailable; check latency and data-residency needs.'}
        </Text>
        <Text size="xs" c="dimmed">Reference price may be cached; price timestamp unavailable. Compute only, excluding disks, networking and taxes.</Text>
        <Text size="xs" c="dimmed">Evictions recorded in the past 30 days, attributed using current VM metadata; removed or unmapped VMs cannot be attributed here. Counts are not an Azure eviction rate.</Text>
      </Stack> : null}
    </Stack>
  );
}
