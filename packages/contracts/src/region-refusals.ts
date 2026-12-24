/**
 * LIVE-F2 (owner decision LIVE-F2-1 = `BOLGE=A1; KAPSAM=SUB`, 2026-10-23): the regions where Azure's latest recorded
 * answer to a live create was "not accepting new resources for this subscription". Advisory and dated — the create
 * screen shows a warning for such a region, rates no capacity for it and never suggests it, but it stays selectable.
 * Plan: `process/review-logs/2026-10-23-policy-precheck/plan-v7.md`.
 */
export interface RegionRefusalV1 {
  /** Normalized Azure region name, e.g. `westeurope`. */
  region: string;
  /** When the app recorded Azure's refusal (the database's clock), ISO 8601. */
  refusedAt: string;
}

export interface RegionRefusalListV1 {
  v: 1;
  /** The connection the list was read for; the marks belong to its subscription (shared by the org's connections on it). */
  accountId: string;
  refusals: RegionRefusalV1[];
}
