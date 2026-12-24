/**
 * The AWS CostReader adapter (design §3.3) — implements the shared `CostReaderV1` seam over Cost Explorer, SDK
 * MOCKED behind the `CostExplorerPort` edge (every `.send()` is a fixture; zero live AWS — GATE-D). Returns the
 * SAME `BilledResultV1` the finance layer consumes, so per-account financials work cross-cloud unchanged.
 *
 * DOMAIN §3 HONESTY (each tested):
 *  - `accountTotalMtd` is the WHOLE-account MTD (no filter) — the real bill, INCLUDING EBS + Elastic IP + egress.
 *    So a STOPPED box is NOT free: its disk/IP still appear in billed actuals.
 *  - `managedSliceMtd` REQUIRES the org nonce and filters to `managedBy` + the nonce — it NEVER sums another org
 *    on a shared account (the §5.2 leak the seam's required-nonce signature prevents).
 *  - a role lacking `ce:GetCostAndUsage` → `forbidden` (NEVER $0 for "couldn't read"); transient → `unavailable`.
 */
import { Injectable, Optional } from '@nestjs/common';
import type { AccountRefV1, BilledResultV1, CostReaderV1 } from '../provider-seam';
import { classifyAwsError } from './aws-error';
import {
  ce,
  type CostExplorerPort,
  type GetCostAndUsageOutput,
} from './aws-sdk-ports';

const MANAGED_BY_KEY = 'managedBy';
const MANAGED_BY_VALUE = 'spot-gatekeeper';
const SPOT_ORG_KEY = 'spotOrg';

/** Compute the month-to-date `[Start, End)` window (UTC, YYYY-MM-DD) Cost Explorer's TimePeriod takes. */
function monthToDate(now: Date): { Start: string; End: string } {
  const y = now.getUTCFullYear();
  const m = now.getUTCMonth();
  const start = new Date(Date.UTC(y, m, 1));
  // CE End is EXCLUSIVE; use tomorrow so today's partial spend is included.
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
  const iso = (d: Date) => d.toISOString().slice(0, 10);
  return { Start: iso(start), End: iso(end) };
}

/** Parse the CE UnblendedCost out of a GetCostAndUsage response → a numeric ok result, or unavailable on a bad shape. */
function parseUnblended(out: GetCostAndUsageOutput): BilledResultV1 {
  // This MTD query asks for one monthly total. Never present a first row/page as the complete bill.
  if (out?.NextPageToken || !Array.isArray(out?.ResultsByTime) || out.ResultsByTime.length !== 1) {
    return { status: 'unavailable', actual: null, currency: null };
  }
  const total = out?.ResultsByTime?.[0]?.Total?.UnblendedCost;
  const amountStr = typeof total?.Amount === 'string' ? total.Amount : '';
  const currency = typeof total?.Unit === 'string' && total.Unit ? total.Unit : null;
  const actual = /^-?\d+(?:\.\d+)?$/.test(amountStr) ? Number(amountStr) : NaN;
  if (!Number.isFinite(actual) || !currency || !/^[A-Z]{3}$/.test(currency)) {
    // a missing/garbage amount is "couldn't read", NEVER $0 (DOMAIN §3) — surface unavailable.
    return { status: 'unavailable', actual: null, currency: null };
  }
  return { status: 'ok', actual, currency };
}

@Injectable()
export class AwsCostReader implements CostReaderV1 {
  /**
   * @param ceFor factory for the injected, MOCKED Cost Explorer client. In tests a fake returning fixtures; at
   *        GATE-D a real `CostExplorerClient`. Optional so DI can construct the adapter; a real wiring overrides it.
   * @param now  injectable clock for deterministic MTD windows (Optional default — must be @Optional per the
   *        ctor-default DI rule).
   */
  constructor(
    @Optional()
    private readonly ceFor: (acct: AccountRefV1) => CostExplorerPort = () => {
      throw new Error('AWS Cost Explorer client not wired (mocked seam — inject ceFor; live = GATE-D)');
    },
    @Optional() private readonly now: () => Date = () => new Date(),
  ) {}

  async accountTotalMtd(acct: AccountRefV1): Promise<BilledResultV1> {
    // No org filter: all services for the selected linked account, including EBS/IP/data transfer.
    return this.query(acct, undefined);
  }

  async accountTotalForOrgMtd(acct: AccountRefV1, orgScope: string): Promise<BilledResultV1> {
    // BLOCKER #3 (seam-rewire-DESIGN §2.4): the ORG-SCOPED account total — all services for THIS org, filtered by the
    // org nonce ONLY (NOT also managedBy — that narrower filter is `managedSliceMtd`). The nonce is REQUIRED: a blank
    // nonce would build a `Values:['']` filter or risk the un-scoped whole-account sum (leaking other orgs, §5.2).
    if (typeof orgScope !== 'string' || orgScope.trim() === '') {
      return { status: 'unavailable', actual: null, currency: null };
    }
    return this.query(acct, { Tags: { Key: SPOT_ORG_KEY, Values: [orgScope] } });
  }

  async managedSliceMtd(acct: AccountRefV1, orgScope: string): Promise<BilledResultV1> {
    // The org nonce is REQUIRED at runtime, not just in the type. A blank/whitespace nonce would build a
    // `Values:['']` filter (or risk an unfiltered sum on a shared account) — a cross-org leak (§5.2). Refuse it
    // as "couldn't read" (unavailable, NEVER $0 and NEVER an unscoped query) rather than query with no scope.
    if (typeof orgScope !== 'string' || orgScope.trim() === '') {
      return { status: 'unavailable', actual: null, currency: null };
    }
    // REQUIRED nonce → filter to managedBy + this org's nonce so a shared account never sums another org (§5.2).
    const filter = {
      And: [
        { Tags: { Key: MANAGED_BY_KEY, Values: [MANAGED_BY_VALUE] } },
        { Tags: { Key: SPOT_ORG_KEY, Values: [orgScope] } },
      ],
    };
    return this.query(acct, filter);
  }

  private async query(acct: AccountRefV1, filter: unknown): Promise<BilledResultV1> {
    if (acct.provider !== 'aws' || !/^\d{12}$/.test(acct.accountScopeId)) return { status: 'unavailable', actual: null, currency: null };
    try {
      const client = this.ceFor(acct);
      const period = monthToDate(this.now());
      // A management-account credential may see all linked accounts. Scope even the account-total call
      // to this selected account, before adding the org/managed slice filters.
      const accountFilter = { Dimensions: { Key: 'LINKED_ACCOUNT', Values: [acct.accountScopeId] } };
      const out = (await client.send(
        ce.getCostAndUsage({
          TimePeriod: period,
          Granularity: 'MONTHLY',
          Metrics: ['UnblendedCost'],
          Filter: filter ? { And: [accountFilter, filter] } : accountFilter,
        }),
      )) as GetCostAndUsageOutput;
      return parseUnblended(out);
    } catch (err) {
      const cat = classifyAwsError(err);
      // role lacks ce:GetCostAndUsage → forbidden; auth/network/throttle/unknown → unavailable. NEVER $0.
      if (cat === 'forbidden') return { status: 'forbidden', actual: null, currency: null };
      return { status: 'unavailable', actual: null, currency: null };
    }
  }
}
