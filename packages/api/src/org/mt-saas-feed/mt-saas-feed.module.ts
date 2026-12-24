import { Controller, Get, Injectable, Module, Optional, UseGuards } from '@nestjs/common';
import { OrgContextGuard } from '../org-context.guard';
import { OrgRoles, OrgRolesGuard } from '../org-roles.guard';
import { CurrentOrg } from '../current-org.decorator';
import type { OrgContext } from '../org.service';
import { OrgModule } from '../org.module';
import { MongoAuditRepo } from '../repos/audit.repo';
import { MongoVmsRepo } from '../repos/vms.repo';
import { isStartPending } from '../../reconcile-shared/pending-start';
import { UserStore } from '../../users/user-store.service';
// Re-exported so the existing importers of this module keep working; the rule itself lives in one place now.
export { actorLookupId } from '../actor-name';
import { actorLookupId } from '../actor-name';
import { isCapacityBlocked } from '../../spot/spot-block';
import { stopCauseNotice, stopCauseProvenance, type StopCauseProvenance, type AuditEntry, type EvictionHistory, type EvictionRow } from '../../../../contracts/src';
import { NotificationStreamStore } from './notification-stream.store';
import { NotificationStreamService } from './notification-stream.service';
import { NotificationStreamController } from './notification-stream.controller';
import { NOTIFICATION_ACTIONS } from './notification-actions';
import { StopCausesController } from './stop-causes.controller';
import { StopCauseReadStore } from '../../mt-events/stop-runtime/read-store';
import { StopRuntimeModule } from '../../mt-events/stop-runtime/stop-runtime.module';
import { StopRuntimeMode } from '../../mt-events/stop-runtime/runtime-mode';
import type { StopCauseSummary } from '../../../../contracts/src/stop-causes';

// UI-facing SaaS dashboard feed shapes (the web SaaS UI contract at /mt/activity, /mt/eviction, /mt/notifications).
export interface MtActivityEntry { id: string; at: string; actor: string; action: string; target: string }
export interface MtEvictionRow { sku: string; region: string; evictions: number; advisory: string }
export interface MtEviction { evictions30d: number; capacityBlockedNow: number; quotaBlockedNow: number; perSku: MtEvictionRow[];
  causeCoverage?: StopCauseSummary | { provenance: 'legacy' } }
/**
 * `vmId`/`vmName` (UI-F-010, additive): the machine a machine event is about — absent on an organisation notice (budget,
 * cost, account access, queues). `vmName` is the name the org's own mirror holds, else the Azure id's last segment for
 * a machine no longer mirrored; `vmId` is the platform machine id and is present only while the machine is mirrored.
 */
export interface MtNotification { stopCause?: StopCauseProvenance; id: string; kind: 'eviction' | 'idle' | 'budget' | 'health' | 'cost'; text: string; at: string;
  vmId?: string; vmName?: string }

const DAY = 86_400_000;


/**
 * Org-scoped SaaS dashboard feeds — the activity log, spot-eviction summary, and the notification center. All
 * derived from the org's OWN audit collection + VM mirror (no Azure call): activity = the audit feed; eviction =
 * 30d 'evicted' counts (grouped by the VM's SKU/region) + the live capacity/quota-blocked state the worker keeps
 * in the mirror; notifications = the recent meaningful domain events. Keeps eviction/capacity/quota DISTINCT (§4).
 */
@Injectable()
export class MtSaasFeedService {
  constructor(
    private readonly audit: MongoAuditRepo,
    private readonly vms: MongoVmsRepo,
    private readonly users: UserStore,
    @Optional() private readonly stopMode?: StopRuntimeMode,
    @Optional() private readonly stopReader?: StopCauseReadStore,
  ) {}

  /**
   * The org activity feed (recent audit rows → actor/action/target). Oversight roles only (mirrors /mt/audit).
   *
   * `actor` names the PERSON where the row's actor is a user: an audit row stores the user's id, and the screen used to
   * print that id raw, so "who did this?" was answered with `u3f9c…`. An actor that is not a user — `system:reconcile`,
   * `activator:<account>` — or a user who no longer exists keeps its stored value: it is shown as recorded rather than
   * replaced by a guess. `at` stays an ISO instant; the screen renders it relative.
   */
  async activity(ctx: OrgContext, limit = 50): Promise<MtActivityEntry[]> {
    const rows = await this.audit.recent(ctx, limit);
    const names = await this.users.usernamesByIds(rows.map((a) => actorLookupId(a.actorUserId)));
    return rows.map((a) => ({ id: a._id, at: a.createdAt.toISOString(), actor: names.get(actorLookupId(a.actorUserId)) ?? a.actorUserId, action: a.action, target: a.vmAzureId ? (a.vmAzureId.split('/').pop() ?? a.vmAzureId) : '—' }));
  }

  /** Spot-eviction summary: 30d eviction count + currently capacity/quota-blocked + per-SKU eviction tally. */
  async eviction(ctx: OrgContext): Promise<MtEviction> {
    const since = new Date(Date.now() - 30 * DAY);
    if (this.stopMode?.enabled) {
      if (!this.stopReader) throw new Error('Durable stop summary provider unavailable');
      const [summary, vms] = await Promise.all([this.stopReader.summary(ctx, since, new Date()), this.vms.list(ctx)]);
      return { evictions30d: summary.confirmed, causeCoverage: summary,
        capacityBlockedNow: vms.filter(v => !v.quarantinedAt && !isStartPending(v) && v.lastStartError === 'capacity').length,
        quotaBlockedNow: vms.filter(v => !v.quarantinedAt && !isStartPending(v) && v.lastStartError === 'quota').length,
        perSku: summary.confirmed ? [{ sku: '(unrecorded)', region: '—', evictions: summary.confirmed,
          advisory: 'SKU and region at the occurrence were not recorded; no placement recommendation is inferred.' }] : [] };
    }
    const [evicted, vms] = await Promise.all([this.audit.listByActionsSince(ctx, ['evicted'], since), this.vms.list(ctx)]);
    // live blocked state from the mirror (the worker records lastStartError per VM) — capacity vs quota stay DISTINCT.
    // EXCLUDE quarantined rows (codex): a VM that left the org's live managed set must not count its stale failure.
    // A box whose last start Azure accepted (not yet observed running) carries a PRIOR failure, not a live block.
    const capacityBlockedNow = vms.filter((v) => !v.quarantinedAt && !isStartPending(v) && v.lastStartError === 'capacity').length;
    const quotaBlockedNow = vms.filter((v) => !v.quarantinedAt && !isStartPending(v) && v.lastStartError === 'quota').length;
    // per-SKU eviction tally: join each evicted event's VM → its size/region. Events whose VM is gone go into a
    // '(removed)' bucket so Σ perSku ALWAYS reconciles with evictions30d (codex: no silent undercount).
    const skuOf = new Map(vms.map((v) => [v.azureId, { sku: v.size, region: v.region }]));
    const tally = new Map<string, MtEvictionRow>();
    for (const e of evicted) {
      const meta = (e.vmAzureId ? skuOf.get(e.vmAzureId) : undefined) ?? { sku: '(removed)', region: '—' };
      const key = `${meta.sku}|${meta.region}`;
      const row = tally.get(key) ?? { sku: meta.sku, region: meta.region, evictions: 0, advisory: '' };
      row.evictions += 1;
      tally.set(key, row);
    }
    const perSku = [...tally.values()]
      .map((r) => ({ ...r, advisory: r.sku === '(removed)' ? 'these VMs no longer exist' : r.evictions >= 5 ? 'high eviction — try another SKU/region or raise max-price' : 'within normal spot variance' }))
      .sort((a, b) => b.evictions - a.evictions);
    return { evictions30d: evicted.length, capacityBlockedNow, quotaBlockedNow, perSku, causeCoverage: { provenance: 'legacy' } };
  }

  /**
   * The legacy `EvictionHistory` contract, org-scoped — the twin of the single-tenant `GET /eviction-history`. Two
   * parts, mapped 1:1 from the legacy semantics (`eviction/eviction.service.ts`):
   *   - `events`: the most recent 200 audit rows for `evicted | recovered | capacity-blocked`, newest-first (the
   *     eviction/capacity feed). Read from the org's OWN audit collection (never cross-org).
   *   - `bySku`: per SKU|region aggregation over the org's VM mirror — `evictions` = VMs with an OPEN eviction
   *     (`evictedAt`); `capacityBlocked` = VMs at/over the spot capacity-block threshold; `maxPrice` = null unless
   *     the whole group agrees. Eviction and capacity stay DISTINCT counts (spot gate, §4) — never collapsed.
   *
   * Capacity semantics: uses the SHARED `isCapacityBlocked` verdict (spot priority + class==='capacity' +
   * failures ≥ threshold) — the SAME one the VM cards / alerts use — so the history agrees with them. This is the
   * corrected org semantic: the legacy tool keyed on `spotStartFailures ≥ threshold` alone, but the richer failure
   * taxonomy means a price/SKU-blocked VM carrying a stale capacity streak must NOT read as capacity (it needs a
   * different action). The eviction count is unchanged (open `evictedAt`), and quota is never folded into capacity.
   */
  async evictionHistory(ctx: OrgContext): Promise<EvictionHistory> {
    const [rows, vms] = await Promise.all([
      this.audit.listRecentByActions(ctx, ['evicted', 'recovered', 'capacity-blocked', 'stop-cause-corrected'], 200),
      this.vms.list(ctx),
    ]);
    const events: AuditEntry[] = rows.map((r) => ({
      id: r._id,
      actor: r.actorUserId,
      action: r.action,
      detail: r.detail ?? null,
      createdAt: (r.occurredAt ?? r.createdAt).toISOString(),
      vmId: r.vmAzureId ?? null,
      ...(stopCauseProvenance(r) ? { stopCause: stopCauseProvenance(r) } : {}),
    }));

    // Aggregate spot trouble per SKU/region, keeping eviction and capacity-pressure DISTINCT. maxPrice is null
    // unless the whole group agrees on one value (never one VM's value). EXCLUDE quarantined rows (a VM that left
    // the org's live managed set must not count its stale failure/eviction — parity with the /mt/eviction feed).
    const map = new Map<string, EvictionRow & { _prices: Set<number | null> }>();
    for (const v of vms) {
      if (v.quarantinedAt) continue;
      const key = `${v.size}|${v.region}`;
      const row =
        map.get(key) ?? { sku: v.size, region: v.region, evictions: 0, capacityBlocked: 0, maxPrice: null, _prices: new Set<number | null>() };
      if (v.evictedAt && (!this.stopMode?.enabled || (v.stopPublicationId && v.stopClass === 'evicted' && v.stopCoverage?.status !== 'limited'))) row.evictions += 1;
      if (isCapacityBlocked({ priority: v.priority, spotStartFailures: v.spotStartFailures ?? 0, lastStartError: isStartPending(v) ? null : (v.lastStartError ?? null) })) {
        row.capacityBlocked += 1; // count the VM, not its failure tally
      }
      row._prices.add(v.maxPrice ?? null);
      map.set(key, row);
    }
    const bySku: EvictionRow[] = [...map.values()]
      .map(({ _prices, ...r }) => ({ ...r, maxPrice: _prices.size === 1 ? [..._prices][0] : null }))
      .sort((a, b) => b.evictions + b.capacityBlocked - (a.evictions + a.capacityBlocked));
    return { events, bySku };
  }

  /**
   * Notification center: the recent meaningful domain events, newest-first. Kinds stay DISTINCT (§4):
   * eviction (evicted/recovered) · health (capacity/quota-blocked) · budget (over/near threshold, MtBudgetAlertService)
   * · cost (a daily-spend SPIKE vs the trailing baseline, MtCostAnomalyService) — each a proactive push that lands
   * here just like eviction, not only on-view. Budget-threshold ≠ cost-spike: distinct concepts, distinct kinds.
   */
  async notifications(ctx: OrgContext, limit = 20): Promise<MtNotification[]> {
    const since = new Date(Date.now() - 7 * DAY);
    const [rows, vms] = await Promise.all([
      this.audit.listByActionsSince(
        ctx,
        // `account-access-changed` (D2 = SELF, 2026-09-19): the access watch found our Azure access changed — the notice a
        // customer used to get only as an action failing in front of them.
        [...NOTIFICATION_ACTIONS],
        since,
      ),
      // The caller's OWN mirror (same ctx): names the machine a machine event is about. Azure ids are case-insensitive.
      this.vms.list(ctx),
    ]);
    const mirrorOf = new Map(vms.map((v) => [v.azureId.toLowerCase(), v]));
    const machineOf = (vmAzureId: string | undefined): Pick<MtNotification, 'vmId' | 'vmName'> => {
      if (!vmAzureId) return {};
      const v = mirrorOf.get(vmAzureId.toLowerCase());
      return v ? { vmId: v._id, vmName: v.name } : { vmName: vmAzureId.split('/').filter(Boolean).pop() ?? vmAzureId };
    };
    const kindOf = (action: string): MtNotification['kind'] =>
      action === 'cost-anomaly'
        ? 'cost'
        : action === 'budget-over' || action === 'budget-near'
          ? 'budget'
          : action === 'capacity-blocked' || action === 'quota-blocked' || action === 'account-access-changed' || action === 'outbox-delivery-failed' || action === 'domain-projection-failed'
            ? 'health'
            : 'eviction';
    const textOf = (a: { action: string; vmAzureId?: string; detail?: string; stopClass?: string; stopRevisionId?: string; stopGroupId?: string; stopDigest?: string; stopState?: string; stopRetired?: boolean; stopRecoveredAt?: Date }): string => {
      const vm = a.vmAzureId ? (a.vmAzureId.split('/').pop() ?? 'a server') : 'a server';
      switch (a.action) {
        case 'domain-projection-failed': return 'A routing update could not be applied. An authorized operator must review the domain projection queue before retrying.';
        case 'outbox-delivery-failed': return 'An event could not be delivered. An authorized operator must review the failed-event queue before retrying.';
        case 'stop-cause-corrected': return stopCauseNotice(a, vm).text;
        case 'evicted': return `${vm}: legacy report said evicted; cause is unverified.`;
        case 'recovered': return `${vm}: legacy recovery report; the earlier stop cause is unverified.`;
        case 'capacity-blocked': return `${vm} is capacity-blocked (no spot capacity) — retrying`;
        case 'quota-blocked': return `${vm} is quota-blocked — raise the quota`;
        // budget rows carry the currency-aware detail from the verdict; fall back to a plain message if absent.
        case 'budget-over': return `Budget exceeded — ${a.detail ?? 'spend is over the target'}`;
        case 'budget-near': return `Budget nearing its limit — ${a.detail ?? 'spend crossed the alert threshold'}`;
        case 'cost-anomaly': return `Cost spike — ${a.detail ?? 'daily spend jumped vs the recent baseline'}`;
        // The detail is the whole sentence (`describeAccessChanges`): which account, what stopped or came back.
        case 'account-access-changed': return a.detail ?? 'A cloud account\'s Azure access changed';
        default: return `${vm}: ${a.action}`;
      }
    };
    return rows.slice(0, limit).map((a) => {
      const cause = stopCauseProvenance(a);
      const kind = a.action === 'stop-cause-corrected' ? stopCauseNotice(a, '').kind : kindOf(a.action);
      return { id: a._id, kind, text: textOf(a), at: a.createdAt.toISOString(), ...machineOf(a.vmAzureId), ...(cause ? { stopCause: cause } : {}) };
    });
  }
}

@Controller('mt')
@UseGuards(OrgContextGuard, OrgRolesGuard)
export class MtSaasFeedController {
  constructor(private readonly feed: MtSaasFeedService) {}

  /** Activity log — OVERSIGHT roles only (org-admin/auditor), mirroring the audit-view gate. */
  @Get('activity')
  @OrgRoles('org-admin', 'auditor')
  activity(@CurrentOrg() ctx: OrgContext): Promise<MtActivityEntry[]> {
    return this.feed.activity(ctx);
  }

  /** Spot-eviction summary — any org member. */
  @Get('eviction')
  eviction(@CurrentOrg() ctx: OrgContext): Promise<MtEviction> {
    return this.feed.eviction(ctx);
  }

  /** Eviction history (the legacy `EvictionHistory` contract twin) — audit feed + per-SKU/region aggregation. Any
   *  org member; the web swaps `GET /eviction-history` → `GET /mt/eviction-history` for the same contract shape. */
  @Get('eviction-history')
  evictionHistory(@CurrentOrg() ctx: OrgContext): Promise<EvictionHistory> {
    return this.feed.evictionHistory(ctx);
  }

  /** Notification center — any org member. */
  @Get('notifications')
  notifications(@CurrentOrg() ctx: OrgContext): Promise<MtNotification[]> {
    return this.feed.notifications(ctx);
  }
}

@Module({
  imports: [OrgModule, StopRuntimeModule],
  controllers: [MtSaasFeedController, NotificationStreamController, StopCausesController],
  providers: [MtSaasFeedService, MongoAuditRepo, MongoVmsRepo, NotificationStreamStore, NotificationStreamService],
  exports: [MtSaasFeedService], // the assistant's read port (UI-P1-003 W8) reads eviction history and notifications through it
})
export class MtSaasFeedModule {}
