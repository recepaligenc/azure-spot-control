/**
 * THE COST SHAPES NOW HAVE ONE DEFINITION, in `@idlezero/contracts` (2026-08-31).
 *
 * `VmCostEstimate`, `CostSummary` and `CostTrend` were declared HERE and again there, and both drifted within one
 * week: `storageIncomplete` was added to this copy and not the published one, so a marker saying "this number is
 * approximate" was computed, carried through the service, returned by the endpoint — and dropped at the boundary,
 * never reaching a user. Then `estimatePartial` went the other way.
 *
 * A compile-time parity gate was built to police that. This deletes what it was policing: the gate could only
 * ever tell us the two had diverged, and one definition cannot.
 *
 * They are RE-EXPORTED rather than moved, so every existing import of this module still resolves — the file keeps
 * its role as the mt-* stack's neutral home, it just no longer re-declares what the contract already says.
 */
import type { VmCostEstimate, CostSummary, CostTrend } from '@idlezero/contracts';
export type { VmCostEstimate, CostSummary, CostTrend };

// Shared cost DTO types (§3.6 — no I/O, no framework, no Prisma). Extracted OUT of the legacy Prisma-coupled
// cost services (`cost.service.ts`, `cost-snapshot.service.ts`) that Phase C DELETES, so the `mt-*` stack (and,
// until Phase C, the legacy stack) can import the shapes from a neutral home. The rule: no `mt-*` file imports a
// value OR a type from a file Phase C will delete. These are the cost read-model shapes only — no behavior.

// ── from the (Phase-C-deleted) cost.service.ts ──

// VmCostEstimate: see the re-export at the top of this file.

// CostSummary: see the re-export at the top of this file.

// ── from the (Phase-C-deleted) budget.service.ts ──

export interface BudgetView {
  target: number;
  spent: number;
  currency: string; // the budget's currency
  spentCurrency: string; // the currency `spent` is actually in (may differ)
  thresholdPct: number;
  // 'billed' = authoritative Cost Management actuals; 'estimate' = billed was
  // unavailable so spend falls back to the compute-only estimate (which UNDERSTATES
  // real spend — it excludes disk/IP). Disclosed so the UI never implies a truth
  // it doesn't have (domain cost gate).
  spentBasis: 'billed' | 'estimate';
  currencyMismatch: boolean; // spend currency ≠ budget currency → not comparable
  // True only when we can render a trustworthy over/under verdict: spend is the
  // authoritative billed figure AND in the same currency as the target. When
  // false the UI shows an indeterminate gauge (estimate undercounts; cross-currency
  // isn't comparable) instead of a falsely-reassuring "under budget".
  comparable: boolean;
  over: boolean;
  nearLimit: boolean;
}

// ── from the (Phase-C-deleted) cost-snapshot.service.ts ──

export interface CostTrendPoint {
  /** ADDITIVE 2026-08-30: the day's billed sum omitted an account that could not be read. `undefined` = not recorded. */
  billedPartial?: boolean;
  /**
   * ADDITIVE 2026-08-30. The day's estimate could not price every component, so it is approximate — possibly high
   * or low. `undefined` = NOT RECORDED (a snapshot written before this date), never "complete".
   */
  estimatePartial?: boolean;
  date: string; // YYYY-MM-DD (one point per calendar day)
  // Authoritative billed actual that day, or NULL when not yet known. Cost
  // Management lags ~2 days, so recent days are legitimately null — the UI must
  // render that as a gap, NOT as $0 (a $0 bar would imply "free", the exact lie
  // the writer avoids by storing null).
  billed: number | null;
  estimate: number; // compute-only live estimate that day
  anomaly?: boolean; // this day spiked vs the trailing baseline (a flag to investigate, not a verdict)
}

// CostTrend: see the re-export at the top of this file.
