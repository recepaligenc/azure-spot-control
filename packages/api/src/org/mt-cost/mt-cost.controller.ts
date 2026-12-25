import { BadRequestException, Body, Controller, Get, Param, Post, Query, UseGuards } from '@nestjs/common';
import { IsBoolean, IsIn, IsInt, IsOptional, Matches, Max, Min, Validate, ValidatorConstraint, type ValidatorConstraintInterface } from 'class-validator';
// VALUE imports via the relative contract files (repo convention — @idlezero/contracts is raw-TS ESM; a runtime
// bare-specifier require of a VALUE fails native resolution. Types are erased at compile, so they stay bare).
import { DATA_DISK_GB, OS_DISK_GB, BOX_PRIORITIES, VM_SIZE_NAME_RE } from '../../../../contracts/src/m12-create-box';

// M17 — region is validated by SHAPE (a lowercase-alnum Azure region code, injection-safe), not a hardcoded 5-region
// whitelist: the deployable regions are now the subscription's LIVE list. An unknown region prices to null (honest);
// create validates it authoritatively against the live region catalog in the service.
const REGION_RE = /^[a-z0-9]{1,32}$/;
import type { CostEstimateRequestV1, CostEstimateResultV1, CostForecast, CostHistory, SizePriceListV1 } from '@idlezero/contracts';
import { OrgContextGuard } from '../org-context.guard';
import { OrgRoles, OrgRolesGuard } from '../org-roles.guard';
import { CurrentOrg } from '../current-org.decorator';
import type { OrgContext } from '../org.service';
import { MtCostService, type CostView, type MtCost } from './mt-cost.service';
import { VmSizeCatalogService } from '../../pricing/vm-size-catalog.service';
import { RegionCatalogService } from '../../pricing/region-catalog.service';
import type { VmSizeCatalogV1, SelectedSizePriceV1, RegionListV1 } from '@idlezero/contracts';
import type { VmCostEstimate, CostSummary } from '../../cost-shared/cost-types';
import type { CostTrend } from '../../cost-shared/cost-types';

/**
 * Org-scoped cost. Routes mirror the single-tenant cost API: live summary, schedule-aware forecast, persisted
 * snapshots, and a per-VM estimate. LITERAL paths (forecast/snapshots) are declared BEFORE :vmId so the param
 * route can't capture them. Cost is MONEY data → finance + oversight roles only (codex Phase-4: was any-member,
 * which leaked org spend / per-VM rates to a plain operator). Class-level gate; mirrors mt-finance / mt-billing.
 */
// dataDiskGb grammar mirrors the create route EXACTLY (codex MAJOR): 0 = none, else DATA_DISK_GB.min..max — a
// 1..31-GiB ask is NOT a valid managed disk, so the estimate must not quote a config the create route would reject.
@ValidatorConstraint({ name: 'estimateDataDiskGb' })
class EstimateDataDiskGbRule implements ValidatorConstraintInterface {
  validate(v: unknown): boolean {
    return typeof v === 'number' && Number.isInteger(v) && (v === DATA_DISK_GB.none || (v >= DATA_DISK_GB.min && v <= DATA_DISK_GB.max));
  }
  defaultMessage(): string { return `dataDiskGb must be 0 (none) or ${DATA_DISK_GB.min}–${DATA_DISK_GB.max}`; }
}

/**
 * Pre-create estimate body — the create-form knobs that move the bill. Whitelisted/bounded the SAME way the create
 * DTO is (region/size from the spot whitelist, OS disk in-bounds, data disk 0-or-real-bounds) so a malformed body is
 * a 400 with no side effect, and the OData-injection guard in RetailPricesService gets already-clean input. `maxPrice`
 * is intentionally absent (eviction cap, not a rate); priority + disk SKU are fixed server-side (spot-only, Premium_LRS).
 */
class CostEstimateDto implements CostEstimateRequestV1 {
  @Matches(REGION_RE, { message: 'region must be a valid Azure region code' }) region!: string;
  // M16 — accept ANY well-formed size (the shared grammar keeps it injection-safe, hyphenated constrained-vCPU
  // names included); an unknown size just prices to null rates (honest, never $0). The create route does the
  // authoritative live-catalog validation.
  @Matches(VM_SIZE_NAME_RE, { message: 'size must be a valid Azure VM size name' }) size!: string;
  @IsOptional() @IsIn(BOX_PRIORITIES as readonly string[], { message: 'priority must be spot or on-demand' }) priority?: 'spot' | 'on-demand';
  @IsInt() @Min(OS_DISK_GB.min) @Max(OS_DISK_GB.max) osDiskGb!: number;
  @Validate(EstimateDataDiskGbRule) dataDiskGb!: number; // 0 (none) or the real managed-disk bounds — same grammar as create
  @IsBoolean() publicIp!: boolean;
}

@Controller('mt/cost')
@OrgRoles('org-admin', 'finops', 'auditor')
@UseGuards(OrgContextGuard, OrgRolesGuard)
export class MtCostController {
  constructor(
    private readonly cost: MtCostService,
    private readonly sizeCatalog: VmSizeCatalogService,
    private readonly regionCatalog: RegionCatalogService,
  ) {}

  /**
   * M17 — the subscription's LIVE deployable Azure regions (management `locations` REST, cached 1 day) for the create/
   * explorer region pickers. Account-scoped; literal path BEFORE :vmId; role-gated (cost is money data). Falls back to
   * the built-in region subset when Azure can't be reached (this environment).
   */
  @Get('regions')
  regions(@CurrentOrg() ctx: OrgContext, @Query('accountId') accountId: string): Promise<RegionListV1> {
    if (typeof accountId !== 'string' || accountId.length === 0 || accountId.length > 64) throw new BadRequestException('accountId is required');
    return this.regionCatalog.list(ctx, accountId);
  }

  /**
   * M16 — the region's LIVE VM-size catalog (Azure Resource SKUs, cached 1 day) for the create picker. Account-scoped
   * (the SKU list + per-subscription restrictions come via the account's credential). Literal path BEFORE :vmId.
   * Falls back to a labelled static subset when Azure can't be reached (this environment). Cost is money → role-gated.
   */
  @Get('vm-sizes')
  vmSizes(@CurrentOrg() ctx: OrgContext, @Query('accountId') accountId: string, @Query('region') region: string): Promise<VmSizeCatalogV1> {
    const r = (region ?? '').trim();
    if (!REGION_RE.test(r)) throw new BadRequestException('region must be a valid Azure region code');
    if (typeof accountId !== 'string' || accountId.length === 0 || accountId.length > 64) throw new BadRequestException('accountId is required');
    return this.sizeCatalog.catalog(ctx, accountId, r);
  }

  /** M16 — price for ONE selected size (spot + on-demand + 24/7). Literal path BEFORE :vmId. region + size validated. */
  @Get('size-price')
  sizePrice(@Query('region') region: string, @Query('size') size: string): Promise<SelectedSizePriceV1> {
    const r = (region ?? '').trim();
    if (!REGION_RE.test(r)) throw new BadRequestException('region must be a valid Azure region code');
    // getHourlyRate re-guards the sku against OData injection (same shared grammar), but reject a bad shape early.
    if (typeof size !== 'string' || !VM_SIZE_NAME_RE.test(size)) throw new BadRequestException('size must be a valid VM size name');
    return this.cost.sizePriceOne(r, size);
  }

  /**
   * Pre-create monthly estimate for a box the user is still configuring (no vmId yet). POST (not GET) so the config
   * travels in the body — and so it never collides with the `:vmId` param route below. Public retail pricing, but
   * still role-gated (cost is money data). Returns running vs idle monthly, each null-not-$0 when unknown (DOMAIN §3).
   */
  @Post('estimate')
  estimate_config(@Body() dto: CostEstimateDto): Promise<CostEstimateResultV1> {
    return this.cost.estimateConfig(dto);
  }

  /** SaaS dashboard cost summary (MtCost: MTD billed, scale-to-zero savings, disk+IP idle floor) — the web UI contract. */
  @Get()
  dashboard(@CurrentOrg() ctx: OrgContext): Promise<MtCost> {
    return this.cost.dashboard(ctx);
  }

  /** The rich per-VM cost breakdown (estimate components + billed actuals) — the detail view (literal before :vmId). */
  @Get('detail')
  detail(@CurrentOrg() ctx: OrgContext): Promise<CostSummary> {
    return this.cost.summary(ctx);
  }

  /**
   * M15 (BEYOND-SPOT wave C3) — per-size SPOT + ON-DEMAND price + 24/7 monthly for a region (PAYG list, compute-only).
   * Literal path BEFORE the :vmId routes. Role-gated (cost is money data). region validated against the whitelist.
   */
  @Get('sizes')
  sizes(@Query('region') region: string): Promise<SizePriceListV1> {
    const r = (region ?? '').trim();
    if (!REGION_RE.test(r)) throw new BadRequestException('region must be a valid Azure region code');
    return this.cost.sizePrices(r);
  }

  /** Schedule-aware month-end forecast (literal path — before :vmId). */
  @Get('forecast')
  forecast(@CurrentOrg() ctx: OrgContext): Promise<CostForecast> {
    return this.cost.forecast(ctx);
  }

  /** Daily cost trend (estimate vs billed) from persisted snapshots (literal path — before :vmId). 90-day window to
   *  match the SaaS "Trend (90d)" chart — the service default (14) would silently short the labelled 90-day view. */
  @Get('trend')
  trend(@CurrentOrg() ctx: OrgContext): Promise<CostTrend> {
    return this.cost.trend(ctx, 90);
  }

  /** Per-month spend history — the final rollup for each of the last N months (default 6; literal path — before :vmId). */
  @Get('history')
  history(@CurrentOrg() ctx: OrgContext, @Query('months') months?: string): Promise<CostHistory> {
    return this.cost.history(ctx, months ? Number(months) : 6);
  }

  /** Persisted cost snapshots (the trend store; literal path — before :vmId). */
  @Get('snapshots')
  snapshots(@CurrentOrg() ctx: OrgContext, @Query('month') month?: string): Promise<CostView[]> {
    return this.cost.listSnapshots(ctx, month);
  }

  /** Per-VM live estimate (param route — declared last). */
  @Get(':vmId')
  estimate(@CurrentOrg() ctx: OrgContext, @Param('vmId') vmId: string): Promise<VmCostEstimate> {
    return this.cost.estimate(ctx, vmId);
  }
}
