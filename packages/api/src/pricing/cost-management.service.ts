import { NAME_GENERATIONS, OWNERSHIP_NAMES, namesFor } from '../azure/ownership-names';
import { Injectable, Logger } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { armFetch } from '../azure/arm-fetch';
import { AzureComputeService, AccountRef } from '../azure/azure-compute.service';
import { safeAzureMessage } from '../azure/azure-error';

export interface BilledActual {
  actual: number;
  currency: string;
}

/** Outcome of a Cost Management query — distinguishes "$0 spent" from "couldn't read". */
/**
 * RE-EXPORTED from `@idlezero/contracts` (2026-08-31). It was declared here AND there, byte-identically —
 * two declarations of one shape drift by construction, and this codebase has already paid for that twice
 * in one week. The name stays importable from here so no consumer moves; there is simply only one
 * definition now.
 */
import type { BilledResult } from '@idlezero/contracts';
export type { BilledResult };

// The 401 error.codes that mean "RBAC role missing" (grantable → 'forbidden'). Exact match only: codes like
// Unauthorized / SubscriptionTypeNotSupported / InvalidAuthenticationTokenTenant stay 'unauthorized'.
const RBAC_DENIED_CODES = /^(RBACAccessDenied|AuthorizationFailed)$/i;

interface CacheEntry {
  value: BilledResult;
  fetchedAt: number;
  ttl: number; // per-entry: ok 1h, forbidden 5m, unauthorized 15m, unavailable 5m
}

interface QueryResult {
  value: BilledResult;
  served: BilledResult;
}

interface CostQueryResponse {
  properties?: {
    columns?: Array<{ name?: string; type?: string }>;
    rows?: unknown[][];
  };
}

const TTL_OK = 60 * 60 * 1000; // 1h — Cost Management actuals lag ~8–48h anyway
// Negative caching: a failure is remembered so a 30s UI poller cannot turn a broken read into a live-call
// storm (observed: sustained 401s + 429 throttling). `unauthorized` is usually permanent → longer window.
// `forbidden` is the ACTIONABLE state ("grant the role now"): a failure may never ride the 1h success TTL —
// the Re-check fresh probe only refreshes the managed-slice key, so a long-cached forbidden on the `:total`
// key would keep Financials blocked for up to an hour AFTER a successful grant (codex round-1 Medium).
const TTL_UNAVAILABLE = 5 * 60 * 1000;
const TTL_UNAUTHORIZED = 15 * 60 * 1000;
const TTL_FORBIDDEN = 5 * 60 * 1000;
const MAX_CACHE_ENTRIES = 500;
const round = (n: number) => Math.round(n * 100) / 100;
const ttlFor = (status: BilledResult['status']): number =>
  status === 'unavailable' ? TTL_UNAVAILABLE : status === 'unauthorized' ? TTL_UNAUTHORIZED : status === 'forbidden' ? TTL_FORBIDDEN : TTL_OK;

/**
 * Month-to-date ACTUAL (billed) cost for the resources this control plane manages,
 * via the Azure Cost Management REST API. Filtered to managedBy=spot-gatekeeper so
 * it's comparable to the live estimate. Actuals lag ~8–48h — authoritative but delayed.
 */
@Injectable()
export class CostManagementService {
  private readonly logger = new Logger(CostManagementService.name);
  private readonly cache = new Map<string, CacheEntry>();
  // Azure limits the subscription, not a month/filter/cache key. Never store spend in this map.
  private readonly cooldowns = new Map<string, number>();
  private readonly inFlight = new Map<string, Promise<QueryResult>>();
  private readonly subscriptionTails = new Map<string, Promise<void>>();
  private readonly credentialIds = new WeakMap<object, number>();
  private nextCredentialId = 0;
  private overflowRetryAt = 0;

  constructor(private readonly azure: AzureComputeService) {}

  /**
   * Billed MTD for the resources THIS control plane manages (managedBy tag filter). When `orgNonce` is given
   * (multi-tenant), the query ALSO filters by the per-org `spotOrg` tag so a SHARED subscription never sums another
   * org's spend into this org's total (codex isolation blocker), and the cache is keyed by the nonce so one org's
   * cached result can't be served to another. NOTE: completeness depends on every org billable resource (VM, OS +
   * data disks, public IP, snapshots) carrying the spotOrg tag — see the stamping in claim/create/attach.
   */
  async monthToDate(account: AccountRef, orgNonce?: string, opts?: { fresh?: boolean }): Promise<BilledResult> {
    return this.cachedQuery(account, true, this.cacheKey(account, orgNonce), orgNonce, opts?.fresh);
  }

  /**
   * Billed MTD for the account's real total Azure spend (beyond just our managed slice).
   * - SINGLE-TENANT (no `accountScope`): the WHOLE subscription's spend (all services) — the account owns the sub.
   * - MULTI-TENANT (`accountScope` = the per-account spotOrg nonce): the org's spotOrg-scoped total. The whole-sub
   *   figure CANNOT be shown to a tenant on a SHARED subscription — it would leak other orgs' spend (codex
   *   cross-cutting). So the nonce is passed to the QUERY (filters by spotOrg) AND the cache key (per-credential auth).
   */
  async subscriptionTotal(account: AccountRef, accountScope?: string, opts?: { fresh?: boolean }): Promise<BilledResult> {
    return this.cachedQuery(account, false, `${this.cacheKey(account, accountScope)}:total`, accountScope, opts?.fresh);
  }

  /**
   * Billed ACTUAL for our managed slice over ONE COMPLETE, CLOSED calendar month (the closed-month FINALIZER path —
   * `MtCostFinalizerService`). Unlike `monthToDate` (timeframe MonthToDate, which only ever reads the CURRENT month
   * and under-reports a just-closed month's final 1–2 Cost-Management lag days), this issues a `Custom` timeframe
   * query bounded to `[month-01 .. month-end]` so the number is the month's TRUE final total once Cost Management has
   * caught up. Same managedBy + per-org spotOrg isolation and the same error/lag taxonomy. Keyed on `:final` so it
   * never collides with the same month's partial MonthToDate cache entry.
   */
  async billedForMonth(account: AccountRef, monthKey: string, orgNonce?: string, opts?: { fresh?: boolean }): Promise<BilledResult> {
    return this.cachedQuery(account, true, `${this.cacheKey(account, orgNonce, monthKey)}:final`, orgNonce, opts?.fresh, monthKey);
  }

  // Key on tenant+subscription+billing-month. Tenant (not subscription alone): two
  // accounts can share a subscriptionId under different tenants/credentials. Month:
  // these are MonthToDate figures — without it the 1h TTL would briefly serve last
  // month's total across a rollover (a stale, wrong-period number).
  private cacheKey(account: AccountRef, orgNonce?: string, month = new Date().toISOString().slice(0, 7)): string {
    // month defaults to the CURRENT month (MonthToDate); the finalizer passes an explicit CLOSED month. Include the
    // org nonce so two orgs sharing a subscription never share a cached billed result (codex).
    return JSON.stringify([this.subscriptionKey(account), this.credentialKey(account), month, orgNonce ?? null]);
  }

  private subscriptionKey(account: AccountRef): string {
    return JSON.stringify([account.tenantId.toLowerCase(), account.subscriptionId.toLowerCase()]);
  }

  private credentialKey(account: AccountRef): string {
    if (account.costCacheIdentity) return `account:${account.costCacheIdentity}`;
    // Non-seam callers cannot share an opaque credential's results with a different handle.
    if (account.tokenCredential) {
      let id = this.credentialIds.get(account.tokenCredential);
      if (id === undefined) { id = ++this.nextCredentialId; this.credentialIds.set(account.tokenCredential, id); }
      return `handle:${id}`;
    }
    // Legacy explicit credentials: hash in memory only; never log or persist this key/material.
    return createHash('sha256').update(JSON.stringify([account.spClientId, account.spSecret, account.spCertPem])).digest('hex');
  }

  private throttled(subscription: string): BilledResult | null {
    const now = Date.now();
    const deadline = this.cooldowns.get(subscription) ?? 0;
    if (deadline && deadline <= now) this.cooldowns.delete(subscription);
    const retryAt = Math.max(deadline, this.overflowRetryAt);
    return retryAt > now ? { status: 'unavailable', retryAt: new Date(retryAt).toISOString() } : null;
  }

  private rememberThrottle(subscription: string, delay: number): string {
    const now = Date.now();
    for (const [key, at] of this.cooldowns) if (at <= now) this.cooldowns.delete(key);
    const deadline = Math.max(this.cooldowns.get(subscription) ?? 0, now + delay);
    if (this.cooldowns.has(subscription) || this.cooldowns.size < MAX_CACHE_ENTRIES) this.cooldowns.set(subscription, deadline);
    // Saturation must not evict an active wait and send early requests. A conservative process-wide pause
    // bounds memory; it contains only a deadline, never another account's cost or authorization result.
    else this.overflowRetryAt = Math.max(this.overflowRetryAt, deadline);
    return new Date(Math.max(deadline, this.overflowRetryAt)).toISOString();
  }

  /**
   * Fresh verification bypasses result caches, never a provider throttle. A paused probe returns retryAt,
   * never cached success. Identical live calls share a result only within their credential/org/query partition.
   */
  private async cachedQuery(account: AccountRef, managedOnly: boolean, key: string, orgNonce?: string, fresh = false, month?: string): Promise<BilledResult> {
    const hit = this.cache.get(key);
    const subscription = this.subscriptionKey(account);
    const paused = this.throttled(subscription);
    if (paused) return !fresh && hit && hit.value.status !== 'unavailable' ? hit.value : paused;
    if (!fresh && hit && Date.now() - hit.fetchedAt < hit.ttl) return hit.value;
    let pending = this.inFlight.get(key);
    if (!pending) {
      if (this.inFlight.size >= MAX_CACHE_ENTRIES) return { status: 'unavailable' };
      const previous = this.subscriptionTails.get(subscription) ?? Promise.resolve();
      pending = previous.then(async () => {
        // A different query may have received 429 while this request was queued.
        const wait = this.throttled(subscription);
        if (wait) return { value: wait, served: hit && hit.value.status !== 'unavailable' ? hit.value : wait };
        const { value, retryAfterMs } = await this.query(account, managedOnly, orgNonce, month);
        const served = this.writeBack(key, value, this.cache.get(key), retryAfterMs);
        return { value, served };
      });
      const tail = pending.then(() => undefined, () => undefined);
      this.inFlight.set(key, pending);
      this.subscriptionTails.set(subscription, tail);
      const owned = pending;
      void tail.then(() => {
        if (this.inFlight.get(key) === owned) this.inFlight.delete(key);
        if (this.subscriptionTails.get(subscription) === tail) this.subscriptionTails.delete(subscription);
      });
    }
    const result = await pending;
    return fresh ? result.value : result.served;
  }

  /**
   * Merge semantics (the storm fix — the old early-return without `cache.set` left `fetchedAt` stale forever,
   * so after the first TTL every poll became a live HTTP call): a TRANSIENT failure never erases a known-good
   * number (the ok value is RE-cached with the retry TTL); `unauthorized`/`forbidden` OVERWRITE — a rejected
   * credential may not keep rendering green numbers anywhere.
   */
  private writeBack(key: string, value: BilledResult, prior: CacheEntry | undefined, retryAfterMs?: number): BilledResult {
    const keepStaleGood = value.status === 'unavailable' && prior?.value.status === 'ok';
    const cached = keepStaleGood ? prior.value : value;
    // Honor a valid provider Retry-After in full; a local cap must not trigger an early retry.
    const baseTtl = keepStaleGood ? TTL_UNAVAILABLE : ttlFor(value.status);
    const ttl = value.status === 'unavailable' && retryAfterMs != null ? Math.max(baseTtl, retryAfterMs) : baseTtl;
    this.cache.set(key, { value: cached, fetchedAt: Date.now(), ttl });
    this.evictIfNeeded();
    return cached;
  }

  private evictIfNeeded(): void {
    if (this.cache.size <= MAX_CACHE_ENTRIES) return;
    const now = Date.now();
    for (const [k, e] of this.cache) if (now - e.fetchedAt >= e.ttl) this.cache.delete(k);
    // Map iteration is insertion-ordered → dropping from the front removes the oldest entries first.
    for (const k of this.cache.keys()) {
      if (this.cache.size <= MAX_CACHE_ENTRIES) break;
      this.cache.delete(k);
    }
  }

  private async query(
    account: AccountRef,
    managedOnly: boolean,
    orgNonce?: string,
    month?: string,
  ): Promise<{ value: BilledResult; retryAfterMs?: number }> {
    let token: string;
    try {
      // Bound the credential call too (a wedged `az` shouldn't stall the summary).
      token = await this.azure.getManagementToken(account, AbortSignal.timeout(10_000));
    } catch (err) {
      this.logger.warn(`Cost Mgmt token failed for sub ${account.subscriptionId}: ${safeAzureMessage(err)}`);
      return { value: { status: 'unavailable' } };
    }

    let res: Response;
    try {
      res = await armFetch(
        `https://management.azure.com/subscriptions/${account.subscriptionId}/providers/Microsoft.CostManagement/query?api-version=2023-11-01`,
        token,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(buildQueryBody(managedOnly, orgNonce, month)),
          signal: AbortSignal.timeout(15_000),
        },
      );
    } catch (err) {
      this.logger.warn(`Cost Mgmt fetch failed for sub ${account.subscriptionId}: ${safeAzureMessage(err)}`);
      return { value: { status: 'unavailable' } };
    }

    if (res.status === 403) return { value: { status: 'forbidden' } };
    if (!res.ok) {
      // Diagnosability (§3.7): the Azure error body names the CAUSE (e.g. an unsupported offer type) —
      // log it server-side (truncated, token-like runs stripped); the client keeps fixed safe copy (§5.4).
      // ONE body read: the same parse feeds the log AND the 401 classification below.
      const { code, detail } = await errorDetail(res);
      const retryAfterMs = res.status === 429 ? retryAfterMsOf(res) ?? TTL_UNAVAILABLE : undefined;
      const retryAt = retryAfterMs !== undefined ? this.rememberThrottle(this.subscriptionKey(account), retryAfterMs) : undefined;
      this.logger.warn(`Cost Mgmt HTTP ${res.status} for sub ${account.subscriptionId}${detail ? ` — ${detail}` : ''}${retryAt ? `; next cost query at ${retryAt}` : ''}`);
      // 401 splits on the body's error.code: an RBAC denial is the MISSING-ROLE case (grantable → forbidden,
      // same remedy as a 403); any other/absent code = Cost Management rejected the subscription/credential
      // (a role grant will NOT fix it). Everything else non-403 stays the transient bucket (429/5xx/network) —
      // 404/400 included until the body log shows otherwise (design: revisit-on-evidence).
      const grantableDenial = res.status === 401 && code != null && RBAC_DENIED_CODES.test(code);
      return {
        value: { status: grantableDenial ? 'forbidden' : res.status === 401 ? 'unauthorized' : 'unavailable', ...(retryAt ? { retryAt } : {}) },
        retryAfterMs,
      };
    }

    const body = (await res.json().catch(() => ({}))) as CostQueryResponse;
    const rows = body.properties?.rows ?? [];
    // Query succeeded but no managed spend yet this month → a genuine $0 (not "unavailable").
    if (rows.length === 0) return { value: { status: 'ok', actual: 0, currency: '' } };
    const parsed = parseCostQuery(body);
    return { value: parsed ? { status: 'ok', ...parsed } : { status: 'unavailable' } };
  }
}

/**
 * Parse a 429's server-requested delay. Never shorten a valid provider deadline.
 * Cost Management documents its Query throttling delay in `x-ms-ratelimit-microsoft.consumption-retry-after`
 * (plain `Retry-After` is the 503 form) — read the service-specific header FIRST, then the standard one
 * (codex sweep F1: reading only Retry-After left real 429s on the default 5-min TTL).
 */
function retryAfterMsOf(res: { headers?: { get?: (h: string) => string | null } }): number | undefined {
  const get = res.headers?.get?.bind(res.headers);
  const now = Date.now();
  const delays = ['x-ms-ratelimit-microsoft.consumption-retry-after', 'Retry-After'].map(header => {
    const raw = get?.(header)?.trim();
    if (!raw) return NaN;
    const numeric = /^\d+(\.\d+)?$/.test(raw);
    const delay = numeric ? Number(raw) * 1000 : header === 'Retry-After' ? Date.parse(raw) - now : NaN;
    return Number.isFinite(delay) && delay > 0 && now + delay <= 8.64e15 ? delay : NaN;
  }).filter(Number.isFinite);
  return delays.length ? Math.max(1000, ...delays) : undefined;
}

/**
 * Parse a failed Cost Management response ONCE: the typed `error.code` (drives the 401 forbidden/unauthorized
 * split) plus the log line — truncated, with long token-like runs stripped so a leaked bearer/JWT fragment can
 * never reach the log (§5.3). `code` is null when the body is absent, malformed, or carries no string code.
 */
async function errorDetail(res: { text?: () => Promise<string> }): Promise<{ code: string | null; detail: string }> {
  const raw = typeof res.text === 'function' ? await res.text().catch(() => '') : '';
  if (!raw) return { code: null, detail: '' };
  let msg = raw;
  let code: string | null = null;
  try {
    const parsed = JSON.parse(raw) as { error?: { code?: unknown; message?: unknown } };
    if (typeof parsed?.error?.code === 'string') code = parsed.error.code;
    if (code || parsed?.error?.message) msg = `${code ?? ''}: ${String(parsed?.error?.message ?? '')}`;
  } catch {
    /* not JSON — log the raw text, bounded below */
  }
  return { code, detail: msg.replace(/[A-Za-z0-9._-]{40,}/g, '…').slice(0, 300) };
}

/**
 * The UTC [from, to] instants that bound ONE calendar month (`monthKey` = "YYYY-MM"), for a Custom-timeframe query.
 * `to` is the last day's 23:59:59.999Z so the whole final day is inside the window. Pure. `Date.UTC(y, m, 0)` is the
 * last day of month `m` (1-indexed) — the JS 0-day-of-next-month idiom, DST-immune because it is all UTC.
 */
export function monthWindow(monthKey: string): { from: string; to: string } {
  const [y, m] = monthKey.split('-').map(Number);
  const from = new Date(Date.UTC(y, m - 1, 1, 0, 0, 0, 0));
  const to = new Date(Date.UTC(y, m, 0, 23, 59, 59, 999));
  return { from: from.toISOString(), to: to.toISOString() };
}

/**
 * ActualCost query. `managedOnly` adds the managedBy tag filter (our slice); omitting it returns the
 * whole subscription's real spend. `orgNonce` ANDs the per-org owner tag filter (multi-tenant org isolation in a
 * shared subscription) — so the billed total is restricted to THIS org's claimed resources. `month` ("YYYY-MM")
 * switches the timeframe from MonthToDate (current month, partial) to a `Custom` window over that COMPLETE month —
 * the closed-month finalizer path, which captures the true final total after Cost Management's ~8–48h lag settles.
 */
export function buildQueryBody(managedOnly: boolean, orgNonce?: string, month?: string) {
  const dataset: Record<string, unknown> = {
    granularity: 'None',
    aggregation: { totalCost: { name: 'Cost', function: 'Sum' } },
  };
  const filters: Array<Record<string, unknown>> = [];
  // with an ownership code: that code's names (a malformed one throws, never an unfiltered read); without: both managed values
  const names = orgNonce ? namesFor(orgNonce) : null;
  if (managedOnly) filters.push({ tags: { name: OWNERSHIP_NAMES[1].managedBy, operator: 'In', values: names ? [names.managedValue] : NAME_GENERATIONS.map((g) => OWNERSHIP_NAMES[g].managedValue) } });
  if (names) filters.push({ tags: { name: names.owner, operator: 'In', values: [orgNonce] } });
  if (filters.length === 1) dataset.filter = filters[0];
  else if (filters.length > 1) dataset.filter = { and: filters };
  if (month) {
    const { from, to } = monthWindow(month);
    return { type: 'ActualCost', timeframe: 'Custom', timePeriod: { from, to }, dataset };
  }
  return { type: 'ActualCost', timeframe: 'MonthToDate', dataset };
}

/**
 * Pure parse of a Cost Management query response → billed total + currency.
 * Reads the cost from the first Number column (currency-name-agnostic, so it
 * works whether the aggregation is named Cost/PreTaxCost/CostUSD). Null = unparseable.
 */
export function parseCostQuery(body: CostQueryResponse): BilledActual | null {
  const cols = body.properties?.columns ?? [];
  const rows = body.properties?.rows ?? [];
  if (rows.length === 0) return null;

  let costIdx = cols.findIndex((c) => /^(pretax)?cost(usd)?$/i.test(c.name ?? ''));
  if (costIdx === -1) costIdx = cols.findIndex((c) => (c.type ?? '').toLowerCase() === 'number');
  if (costIdx === -1) return null;

  const curIdx = cols.findIndex((c) => /currency/i.test(c.name ?? ''));
  const actual = Number(rows[0][costIdx]);
  if (!Number.isFinite(actual)) return null;
  const currency = curIdx >= 0 ? String(rows[0][curIdx] ?? 'USD') : 'USD';
  return { actual: round(actual), currency };
}
