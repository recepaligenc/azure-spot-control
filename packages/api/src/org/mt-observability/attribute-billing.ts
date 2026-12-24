/**
 * PURE billing attribution + export + budget verdict (§3.6 — zero I/O). Cost honesty is END-TO-END (DOMAIN §3):
 * a forbidden/unavailable read is NEVER coerced to $0 — it is counted `blocked` and rendered/exported as its
 * STATUS; disk + public IP are disclosed even when a box is stopped (a stopped box is NOT free); a number whose
 * disk/IP slice may undercount (un-synced / untagged / mixed-SKU) carries `partial` ON the number itself, not
 * only nearby metadata. Mixed currencies are summed per-currency ONLY, never cross-summed. Budget verdicts
 * REFUSE a confident over/under on a non-comparable basis (forbidden/unavailable/partial/currency-mismatch/
 * subtree-rollup) — `unknown`, never a false "under budget".
 */
import { dataDiskFigureUntrustworthy } from '../mt-vms/storage-shape';
import type {
  BillingAmountV1,
  BillingAttributionAccountV1,
  BillingAttributionV1,
  BillingPartialReason,
  BudgetAttributionItemV1,
  CostExportRowV1,
  StorageHonestyV1,
} from '../../../../contracts/src/m11-observability';

/** A raw BilledResult as the cost reader returns it (mirrors cost-management.service BilledResult). */
export type RawBilled =
  | { status: 'ok'; actual: number; currency: string }
  | { status: 'forbidden' }
  | { status: 'unauthorized' } // the cost API rejected the subscription/credential — not grantable
  | { status: 'unavailable' };

/** The mirror's per-box storage/IP cost inputs (from VmDoc). */
export interface StorageInput {
  storageSyncedAt: string | null;
  osDiskSku: string | null;
  osDiskGiB: number | null;
  dataDiskSku: string | null;
  dataDiskGiB: number | null;
  dataDiskMixedSku: boolean;
  /** A data-disk tier we could not read — the representative SKU may not speak for the set. */
  dataDiskTierUnknown?: boolean | null;
  /** A data-disk size we could not read — the GiB total is short by an unknown amount. */
  dataDiskSizeUnknown?: boolean | null;
  hasStaticIp: boolean | null;
}

export interface AccountAttributionInput {
  accountId: string;
  subscriptionId: string;
  region: string | null;
  accountShared: boolean;
  total: RawBilled;
  managed: RawBilled;
  secretExpired: boolean;
  storage: StorageInput;
}

export interface AttributionInput {
  correlationId: string;
  accounts: AccountAttributionInput[];
  sharedSubscriptionNote: string;
}

const COST_HONESTY_NOTE = 'compute stops when a box is stopped; disk + public IP still bill — a stopped box is NOT free' as const;
const round2 = (n: number) => Math.round(n * 100) / 100;

/** The disk/IP partiality of an account's per-box estimate — the reason a scoped figure may UNDERCOUNT. */
function storagePartiality(s: StorageInput): { partial: boolean; reason: BillingPartialReason | null } {
  if (!s.storageSyncedAt) return { partial: true, reason: 'storage-unsynced' };
  /**
   * Through the ONE shared rule (review, 2026-08-30). This tested only the mixed-tier marker, so a synced VM whose
   * tier or size was UNREADABLE produced `partial: false` — a confident billed figure resting on a disk set we
   * could not read. The reason code stays `data-disk-mixed-sku` because it is a wire contract value; what widened
   * is when it fires, and the field names above say which case it was.
   */
  if (dataDiskFigureUntrustworthy(s)) return { partial: true, reason: 'data-disk-mixed-sku' };
  return { partial: false, reason: null };
}

/** Wrap a raw BilledResult into the honesty-marked amount — a non-ok read is NEVER 0; partiality lands on the number. */
function toAmount(raw: RawBilled, partial: boolean, reason: BillingPartialReason | null): BillingAmountV1 {
  if (raw.status === 'ok') {
    return { status: 'ok', actual: round2(raw.actual), currency: raw.currency, partial, partialReason: partial ? reason : null };
  }
  // forbidden / unauthorized / unavailable → actual NULL, never 0; partiality is moot on a non-readable number
  return { status: raw.status, actual: null, currency: null, partial: false, partialReason: null };
}

function toStorageHonesty(s: StorageInput): StorageHonestyV1 {
  return {
    synced: !!s.storageSyncedAt,
    syncedAt: s.storageSyncedAt,
    osDiskSku: s.osDiskSku,
    osDiskGiB: s.osDiskGiB,
    dataDiskSku: s.dataDiskSku,
    dataDiskGiB: s.dataDiskGiB,
    dataDiskMixedSku: s.dataDiskMixedSku,
    hasStaticIp: s.hasStaticIp,
  };
}

function attributeAccount(a: AccountAttributionInput): BillingAttributionAccountV1 {
  const { partial, reason } = storagePartiality(a.storage);
  return {
    accountId: a.accountId,
    subscriptionId: a.subscriptionId,
    region: a.region,
    accountShared: a.accountShared,
    total: toAmount(a.total, partial, reason),
    managed: toAmount(a.managed, partial, reason),
    tokenOk: !a.secretExpired && a.total.status === 'ok', // unauthorized (rejected) is never exported as a working token
    secretExpired: a.secretExpired,
    storage: toStorageHonesty(a.storage),
    storagePartial: partial,
  };
}

export function attributeBilling(inp: AttributionInput): BillingAttributionV1 {
  const accounts = inp.accounts.map(attributeAccount);
  // per-currency sums — NEVER cross-summed; partial:true if ANY contributing number was partial
  const byCurrency = new Map<string, { amount: number; partial: boolean }>();
  let readable = 0;
  for (const acc of accounts) {
    if (acc.total.status === 'ok' && acc.total.currency != null && acc.total.actual != null) {
      readable += 1;
      const cur = acc.total.currency;
      const e = byCurrency.get(cur) ?? { amount: 0, partial: false };
      e.amount = round2(e.amount + acc.total.actual);
      e.partial = e.partial || acc.total.partial;
      byCurrency.set(cur, e);
    }
  }
  return {
    v: 1,
    correlationId: inp.correlationId,
    accounts,
    totalsByCurrency: [...byCurrency.entries()].map(([currency, { amount, partial }]) => ({ currency, amount, partial })),
    readable,
    blocked: accounts.length - readable,
    sharedSubscriptionNote: inp.sharedSubscriptionNote,
    costHonestyNote: COST_HONESTY_NOTE,
  };
}

/** SIEM/FinOps export rows — every honesty marker preserved; a failed read exports as its STATUS, never 0. */
export function toExportRows(orgId: string, inp: AttributionInput): CostExportRowV1[] {
  const asOf = new Date().toISOString();
  return inp.accounts.map((a) => {
    const { partial, reason } = storagePartiality(a.storage);
    return {
      orgId,
      accountId: a.accountId,
      subscriptionId: a.subscriptionId,
      accountShared: a.accountShared,
      currency: a.total.status === 'ok' ? a.total.currency : a.managed.status === 'ok' ? a.managed.currency : null,
      totalActual: a.total.status === 'ok' ? round2(a.total.actual) : null,
      managedActual: a.managed.status === 'ok' ? round2(a.managed.actual) : null,
      totalStatus: a.total.status,
      managedStatus: a.managed.status,
      totalPartial: a.total.status === 'ok' ? partial : false,
      managedPartial: a.managed.status === 'ok' ? partial : false,
      partialReason: partial ? reason : null,
      storageSynced: !!a.storage.storageSyncedAt,
      storagePartial: partial,
      hasStaticIp: a.storage.hasStaticIp,
      osDiskGiB: a.storage.osDiskGiB,
      dataDiskGiB: a.storage.dataDiskGiB,
      asOf,
    };
  });
}

// ── Budget verdict (per-org budget isolation — REFUSE a verdict on a non-comparable basis, §4.2.1) ─────────────

export interface BudgetInput {
  scope: string;
  limit: number;
  currency: string;
  spend: BillingAmountV1; // the org's MANAGED slice (nonce-scoped) — INCLUDING its partial/partialReason
  subtreeScoped: boolean; // the budget is defined to apply to the subtree (rollup not in MVP → unknown)
}

export function budgetVerdict(b: BudgetInput): BudgetAttributionItemV1 {
  const base = { scope: b.scope, limit: b.limit, currency: b.currency, spend: b.spend };
  // a subtree-scoped budget can't be honestly compared against active-node-only spend in MVP (§2)
  if (b.subtreeScoped) {
    return { ...base, comparable: false, verdict: 'unknown', incomparableReason: 'subtree-rollup-not-in-mvp' };
  }
  if (b.spend.status === 'forbidden') {
    return { ...base, comparable: false, verdict: 'unknown', incomparableReason: 'forbidden' };
  }
  if (b.spend.status === 'unauthorized') {
    return { ...base, comparable: false, verdict: 'unknown', incomparableReason: 'unauthorized' };
  }
  if (b.spend.status === 'unavailable') {
    return { ...base, comparable: false, verdict: 'unknown', incomparableReason: 'unavailable' };
  }
  if (b.spend.partial) {
    return { ...base, comparable: false, verdict: 'unknown', incomparableReason: 'storage-partial' };
  }
  if (b.spend.currency != null && b.spend.currency !== b.currency) {
    return { ...base, comparable: false, verdict: 'unknown', incomparableReason: 'currency-mismatch' };
  }
  const spent = b.spend.actual ?? 0;
  return { ...base, comparable: true, verdict: spent > b.limit ? 'over' : 'under', incomparableReason: null };
}
