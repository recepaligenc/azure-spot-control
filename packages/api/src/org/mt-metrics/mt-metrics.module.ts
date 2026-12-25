import { Controller, Get, Injectable, Module, Query, UseGuards } from '@nestjs/common';
import type { SpotMetrics } from '@idlezero/contracts';
import { OrgContextGuard } from '../org-context.guard';
import { OrgRolesGuard } from '../org-roles.guard';
import { CurrentOrg } from '../current-org.decorator';
import type { OrgContext } from '../org.service';
import { OrgModule } from '../org.module';
import { MongoAuditRepo } from '../repos/audit.repo';

/**
 * Org-scoped spot event history (the metrics cut-over): time-windowed counts of the distinct spot domain events
 * (eviction / recovery / capacity / quota / external-resize) the MT worker already writes to THIS org's audit
 * collection. Read-only aggregation — no Azure call. Keeps the failure modes DISTINCT (DOMAIN §4, never "down").
 */
@Injectable()
export class MtMetricsService {
  constructor(private readonly audit: MongoAuditRepo) {}

  async getMetrics(ctx: OrgContext, windowDays = 7): Promise<SpotMetrics> {
    // NaN (e.g. ?days=abc) → 7d default; any real number → a pure 1..90 clamp (0/negative → 1), mirroring single-tenant
    const raw = Math.trunc(Number(windowDays));
    const days = Number.isFinite(raw) ? Math.min(Math.max(raw, 1), 90) : 7;
    const since = new Date(Date.now() - days * 86_400_000);
    const c = await this.audit.countByActionSince(ctx, since);
    const n = (action: string) => c[action] ?? 0;
    return {
      windowDays: days,
      since: since.toISOString(),
      evictions: n('evicted'),
      recoveries: n('recovered'),
      capacityBlocks: n('capacity-blocked'),
      quotaBlocks: n('quota-blocked'),
      externalResizes: n('external-resize'),
    };
  }
}

@Controller('mt/metrics')
@UseGuards(OrgContextGuard, OrgRolesGuard)
export class MtMetricsController {
  constructor(private readonly metrics: MtMetricsService) {}

  /** Spot event history over a trailing window (default 7d, clamped 1..90). Any org member — aggregate counts only. */
  @Get()
  get(@CurrentOrg() ctx: OrgContext, @Query('days') days?: string): Promise<SpotMetrics> {
    return this.metrics.getMetrics(ctx, days ? Number(days) : 7);
  }
}

@Module({
  imports: [OrgModule],
  controllers: [MtMetricsController],
  providers: [MtMetricsService, MongoAuditRepo],
  exports: [MtMetricsService],
})
export class MtMetricsModule {}
