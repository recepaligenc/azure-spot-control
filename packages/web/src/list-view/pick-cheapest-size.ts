import type { LiveVmSizeV1 } from '@idlezero/contracts';

/** The minimal price shape the picker needs (a subset of SizePriceV1), keyed by size name. */
export interface SizeSpotPrice {
  spotHourly: number | null;
}

/**
 * Pick the DEFAULT create-box size for a region: the cheapest CREATABLE spot box.
 *
 * "Cheapest" = lowest spot $/hr (owner decision 2026-07-25) among sizes that are BOTH non-restricted for
 * this subscription+region AND spot-capable (this is a spot-only product, § "Spot-only" in CLAUDE.md).
 * A size whose spot rate is unknown (`null` — e.g. the bulk Retail warm has not filled it yet, or it is
 * simply not spot-priced) is not comparable on price, so it never wins the price contest; it can still be
 * chosen only through the stable fallback below.
 *
 * Selection order:
 *   1. Among valid (non-restricted, spot-capable) sizes WITH a known spot price → lowest `spotHourly`,
 *      tie-broken by (vCpus asc, name asc) so the result is deterministic (§4.9 stable ordering — never
 *      let two equal prices flip the default between renders).
 *   2. If NO valid size is priced yet (first paint, prices still warming) → a valid FALLBACK, so the
 *      default is ALWAYS creatable (this is the fix for the restricted-default bug that surfaced
 *      "Standard_D2as_v5 is restricted in eastus"): the `preferred` size when it is itself valid here,
 *      else the first valid size by (vCpus asc, name asc).
 *   3. No valid size at all (every size restricted / none spot-capable) → null; the caller keeps its
 *      current value and the server-side create validation still guards.
 *
 * PURE (§3.6): no I/O, no clock, no globals — trivially unit-testable and deterministic.
 */
export function pickCheapestSpotSize(
  sizes: readonly LiveVmSizeV1[],
  prices: ReadonlyMap<string, SizeSpotPrice>,
  preferred?: string,
): LiveVmSizeV1 | null {
  const valid = sizes.filter((z) => !z.restricted && z.spotCapable);
  if (valid.length === 0) return null;

  // Stable, spec-only tie-break: smaller box first, then name. Missing vCpus (Azure omitted it) sorts last
  // rather than pretending to be 0 (§1.2 — never guess an unknown as a favourable value).
  const byStable = (a: LiveVmSizeV1, b: LiveVmSizeV1): number =>
    (a.vCpus ?? Number.POSITIVE_INFINITY) - (b.vCpus ?? Number.POSITIVE_INFINITY) || a.name.localeCompare(b.name);

  const priced = valid
    .map((z) => ({ z, price: prices.get(z.name)?.spotHourly ?? null }))
    .filter((x): x is { z: LiveVmSizeV1; price: number } => x.price != null);

  if (priced.length > 0) {
    priced.sort((a, b) => a.price - b.price || byStable(a.z, b.z));
    return priced[0].z;
  }

  const pref = preferred ? valid.find((z) => z.name === preferred) : undefined;
  return pref ?? [...valid].sort(byStable)[0];
}
