/**
 * Org-scoped observability — all under `/v1/mt/observability`, behind `SessionAuthGuard + OrgContextGuard +
 * OrgRolesGuard`. The org is resolved from the SESSION (never a query/body param — IDOR-safe by construction, O1).
 * RBAC per §5.1: metrics/SLO = any org member; billing/export = money-viewers (org-admin/finops/auditor);
 * drift = org-admin/operator/auditor; quota = org-admin/operator/finops; SLO-target write = org-admin only; a
 * LIVE drift/quota read (?live=1) = org-admin/operator only (GATE-D-adjacent). The role is RE-CHECKED at the
 * server on every route (UI hiding is not authorization, §5.2). The PUT + the audited export are state-changing
 * cookie-auth routes → they carry CSRF (the global middleware protects every cookie-authed POST/PUT).
 *
 * SAFE SLICE: every read here is over the org's OWN already-owned data with the cloud reads MOCKED; the only
 * gated boundary is a LIVE cloud read (the ?live=1 leg + live quota), bound to a GATE-D port that THROWS a clear
 * contract error (501) here — never a fabricated read (design §8).
 */
import { Body, Controller, Get, Param, Post, Put, Query, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { IsIn, IsISO8601, IsInt, IsNumber, IsOptional, IsString, Max, Min } from 'class-validator';
import { Type } from 'class-transformer';
import { OrgContextGuard } from '../org-context.guard';
import { OrgRoles, OrgRolesGuard } from '../org-roles.guard';
import { ObservabilityRateLimitGuard } from './observability-rate-limit.guard';
import { CurrentOrg } from '../current-org.decorator';
import type { OrgContext } from '../org.service';
import { ObservabilityService, ObservabilityError } from './observability.service';
import type {
  BillingAttributionV1, BudgetAttributionV1, DriftReportV1, MetricsSnapshotV1,
  QuotaHeadroomV1, SloKind, SloReportV1, SloTargetV1,
} from '../../../../contracts/src/m11-observability';

const SLO_KINDS: SloKind[] = ['reconcile-liveness', 'wake-success', 'wake-latency', 'eviction-rate'];

class SetSloTargetDto {
  @Type(() => Number) @IsNumber() target!: number; // a finite number (the per-kind range is validated in the service, O11)
}
class ExportDto {
  @IsIn(['cost', 'audit']) kind!: 'cost' | 'audit';
  @IsISO8601() from!: string;
  @IsISO8601() to!: string;
  @IsIn(['csv', 'json']) format!: 'csv' | 'json';
  @IsOptional() @IsString() cursor?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(1000) limit?: number;
}

@Controller('v1/mt/observability')
// Guard order matters: OrgContextGuard binds req.orgContext BEFORE the rate-limit guard keys its bucket by
// (orgId,userId) (O7 — the per-org DoS/amplification bound), then OrgRolesGuard re-checks the route's role (§5.2).
@UseGuards(OrgContextGuard, ObservabilityRateLimitGuard, OrgRolesGuard)
export class MtObservabilityController {
  constructor(private readonly obs: ObservabilityService) {}

  // ── Metrics + SLO (any org member — aggregate only) ─────────────────────────────────────────────────────
  @Get('metrics')
  metrics(@CurrentOrg() ctx: OrgContext, @Query('days') days?: string): Promise<MetricsSnapshotV1> {
    return this.obs.metrics(ctx, days);
  }

  @Get('slo')
  slo(@CurrentOrg() ctx: OrgContext, @Query('days') days?: string): Promise<SloReportV1> {
    return this.obs.slo(ctx, days);
  }

  @Put('slo/:kind')
  @OrgRoles('org-admin')
  async setSloTarget(@CurrentOrg() ctx: OrgContext, @Param('kind') kind: string, @Body() dto: SetSloTargetDto): Promise<SloTargetV1> {
    if (!SLO_KINDS.includes(kind as SloKind)) throw new ObservabilityError('slo_target_invalid', 'unknown slo kind');
    return this.obs.setSloTarget(ctx, kind as SloKind, Number(dto.target));
  }

  // ── Billing attribution + export (money-viewers) ────────────────────────────────────────────────────────
  @Get('billing')
  @OrgRoles('org-admin', 'finops', 'auditor')
  billing(@CurrentOrg() ctx: OrgContext): Promise<BillingAttributionV1> {
    return this.obs.billing(ctx);
  }

  @Get('budget-attribution')
  @OrgRoles('org-admin', 'finops', 'auditor')
  budgetAttribution(@CurrentOrg() ctx: OrgContext): Promise<BudgetAttributionV1> {
    return this.obs.budgetAttribution(ctx);
  }

  /** Audited bulk egress — POST (it has a side effect + CSRF), money-viewers only (O3). */
  @Post('export')
  @OrgRoles('org-admin', 'finops', 'auditor')
  async export(@CurrentOrg() ctx: OrgContext, @Body() dto: ExportDto, @Res() res: Response): Promise<void> {
    const out = await this.obs.exportData(ctx, dto);
    res.setHeader('Content-Type', out.contentType);
    res.setHeader('X-Row-Count', String(out.rowCount));
    res.send(out.body);
  }

  // ── Drift / fleet integrity (org-admin/operator/auditor; live read operator+) ──────────────────────────
  @Get('drift')
  @OrgRoles('org-admin', 'operator', 'auditor')
  drift(@CurrentOrg() ctx: OrgContext, @Query('live') live?: string): Promise<DriftReportV1> {
    return this.obs.drift(ctx, isLive(live, ctx));
  }

  // ── Quota headroom (org-admin/operator/finops; live read operator+) ────────────────────────────────────
  @Get('quota')
  @OrgRoles('org-admin', 'operator', 'finops')
  quota(@CurrentOrg() ctx: OrgContext, @Query('live') live?: string): Promise<QuotaHeadroomV1> {
    return this.obs.quota(ctx, isLive(live, ctx));
  }
}

/** A LIVE cloud read is org-admin/operator ONLY (GATE-D-adjacent, §5.1) — a forbidden role degrades to model-only. */
function isLive(live: string | undefined, ctx: OrgContext): boolean {
  if (live !== '1' && live !== 'true') return false;
  return ctx.role === 'org-admin' || ctx.role === 'operator';
}
