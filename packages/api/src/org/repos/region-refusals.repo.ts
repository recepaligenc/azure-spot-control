import { BadRequestException, Injectable } from '@nestjs/common';
import type { Document } from 'mongodb';
import { normalizeRegion } from '../../pricing/retail-prices.service';
import { isGuid } from '../mt-onboarding/express-consent';
import { OrgStore } from '../org-store';
import type { OrgContext } from '../org.service';

/**
 * AZURE'S LATEST RECORDED ANSWER per organization × subscription × region (LIVE-F2; owner decision LIVE-F2-1 =
 * `BOLGE=A1; KAPSAM=SUB`, 2026-10-23; plan `process/review-logs/2026-10-23-policy-precheck/plan-v7.md` §5.2).
 *
 * WHY IT EXISTS. On 2026-10-23 Azure refused every create in West Europe for the test subscription with
 * `RequestDisallowedByAzure` ("region is currently not accepting new customers") — Microsoft's eligibility for the
 * SUBSCRIPTION, which neither the policy pre-check API nor the region lists reveal. The create screen rated that region
 * "high chance of spot capacity". The app therefore LEARNS it: a live create refused with that signal is recorded here,
 * and the create screen shows a dated, advisory warning for the region.
 *
 * WHAT IS GUARANTEED, AND WHAT IS NOT (the claim was narrowed in review round 3 — triage-round3.json).
 *  - The record holds the latest RECORDED answer: last write wins, and the time is the DATABASE's clock at the write
 *    (`$currentDate`), never an api replica's. Each answer is written when the create path observes it.
 *  - Not guaranteed, by design: strict causal order between two answers recorded within moments of each other,
 *    answers lost on a restart or never observed, and answers whose write failed. The mark is advisory and dated; the
 *    region always stays selectable, so the cost of a wrong mark is a needless warning or another failed attempt.
 *  - A success never CREATES a record: with nothing refused there is nothing to clear, and a later refusal is then
 *    the latest answer anyway.
 *
 * ISOLATION. Like every tenant store this lives in the caller's own `o_<orgId>_region_refusals` collection
 * (`OrgStore.for`), stamps `orgId`, and refuses to return a doc whose stamp disagrees. The organization, subscription
 * and region come from the SERVER's own create context — never from a request body. Nothing returned to a client
 * carries the attempt id, and nothing from Azure's response is stored: ids, an outcome and a time only.
 */
export type RegionOutcome = 'refused' | 'succeeded';

export interface RegionRefusalDoc extends Document {
  _id: string; // `${subscriptionId}|${region}` — the key, unique by construction
  orgId: string;
  subscriptionId: string; // lower-case GUID
  region: string; // normalized Azure region name
  lastOutcome: RegionOutcome;
  lastOutcomeAt: Date; // the database's clock at the write; the TTL index ages the record out after 180 days
  attemptId: string; // internal: which create attempt wrote it; never returned to a client
}

/** What a reader may see: a refused region of a subscription, and when the refusal was recorded. */
export interface RegionRefusalView {
  subscriptionId: string;
  region: string;
  refusedAt: Date;
}

const REGION = /^[a-z0-9]{1,40}$/;
const ATTEMPT_ID = /^[A-Za-z0-9:_-]{1,128}$/;
const MAX_SUBSCRIPTIONS_PER_READ = 200;

/** The canonical key parts, or a 400. One rule for writes and reads, so a read can never miss a written record. */
function keyParts(subscriptionId: unknown, region: unknown): { subscriptionId: string; region: string } {
  if (typeof subscriptionId !== 'string' || !isGuid(subscriptionId)) throw new BadRequestException('Invalid subscription id');
  if (typeof region !== 'string') throw new BadRequestException('Invalid region');
  const normalized = normalizeRegion(region);
  if (!REGION.test(normalized)) throw new BadRequestException('Invalid region');
  return { subscriptionId: subscriptionId.trim().toLowerCase(), region: normalized };
}

@Injectable()
export class RegionRefusalsRepo {
  constructor(private readonly store: OrgStore) {}

  private coll(ctx: OrgContext) {
    return this.store.for(ctx.orgId).collection<RegionRefusalDoc>('region_refusals');
  }

  /**
   * Record Azure's answer to one live create. A refusal upserts the record; a success only overwrites an existing one
   * (see the header). Both stamp `lastOutcomeAt` with the database's clock.
   */
  async record(ctx: OrgContext, input: { subscriptionId: string; region: string; outcome: RegionOutcome; attemptId: string }): Promise<void> {
    const { subscriptionId, region } = keyParts(input.subscriptionId, input.region);
    if (input.outcome !== 'refused' && input.outcome !== 'succeeded') throw new BadRequestException('Invalid outcome');
    if (typeof input.attemptId !== 'string' || !ATTEMPT_ID.test(input.attemptId)) throw new BadRequestException('Invalid attempt id');
    await this.store.ensureProvisioned(ctx.orgId);
    const _id = `${subscriptionId}|${region}`;
    const update = {
      $set: { orgId: ctx.orgId, subscriptionId, region, lastOutcome: input.outcome, attemptId: input.attemptId },
      $currentDate: { lastOutcomeAt: true },
    };
    if (input.outcome === 'succeeded') {
      await this.coll(ctx).updateOne({ _id, orgId: ctx.orgId } as never, update as never);
      return;
    }
    try {
      await this.coll(ctx).updateOne({ _id, orgId: ctx.orgId } as never, update as never, { upsert: true });
    } catch (e) {
      // Two simultaneous FIRST refusals: one upsert inserts, the other hits the _id and retries as a plain update.
      if ((e as { code?: number }).code !== 11000) throw e;
      const retried = await this.coll(ctx).updateOne({ _id, orgId: ctx.orgId } as never, update as never);
      // Matching nothing here means the _id exists with ANOTHER org's stamp in this org's collection — a misfiled doc.
      // That is an isolation-invariant violation, never a refusal to drop silently (review round 1, R1-02).
      if (retried.matchedCount !== 1) {
        throw new Error(`org-isolation invariant violated: a region_refusals record in org ${ctx.orgId}'s collection is not stamped with that org`);
      }
    }
  }

  /** The refused regions of these subscriptions, for the caller's org only, without the attempt id. */
  async refusedFor(ctx: OrgContext, subscriptionIds: readonly string[]): Promise<RegionRefusalView[]> {
    if (subscriptionIds.length === 0) return [];
    if (subscriptionIds.length > MAX_SUBSCRIPTIONS_PER_READ) throw new BadRequestException('Too many subscriptions');
    const subs = [...new Set(subscriptionIds.map((s) => keyParts(s, 'eastus').subscriptionId))];
    const docs = await this.coll(ctx)
      .find({ subscriptionId: { $in: subs }, lastOutcome: 'refused' } as never, { projection: { attemptId: 0 } })
      .toArray();
    return docs.map((d) => {
      if (d.orgId !== ctx.orgId) {
        throw new Error(`org-isolation invariant violated: a region_refusals doc in org ${ctx.orgId}'s collection carries orgId ${d.orgId}`);
      }
      return { subscriptionId: d.subscriptionId, region: d.region, refusedAt: d.lastOutcomeAt };
    });
  }
}
