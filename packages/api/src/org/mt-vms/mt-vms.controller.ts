import { OwnershipRetryDto } from '../ownership/ownership-retry.dto';
import type { OwnershipReceiptV1 } from '@idlezero/contracts';
import { Body, Controller, Get, HttpStatus, Param, Post, Query, Req, Res, UseGuards, UseInterceptors } from '@nestjs/common';
import type { Request, Response } from 'express';
import { ArrayMaxSize, IsArray, IsBoolean, IsIn, IsInt, IsNumber, IsObject, IsOptional, IsString, Matches, Max, MaxLength, Min, MinLength, Validate, ValidateNested, ValidatorConstraint, type ValidatorConstraintInterface, type ValidationArguments } from 'class-validator';
import { Type } from 'class-transformer';
import { OrgContextGuard } from '../org-context.guard';
import { OrgRoles, OrgRolesGuard } from '../org-roles.guard';
import { CurrentOrg } from '../current-org.decorator';
import type { OrgContext } from '../org.service';
import { MtVmsService, type SafeVm, type MtVmSchedule, type MtVmAuditEntry } from './mt-vms.service';
import { MtVmOpsService } from './mt-vmops.service';
import { MtGovernanceService } from '../mt-governance/mt-governance.service';
import type { VmPlan, PlacementAdvice } from '@idlezero/contracts';
import { CreateAttemptFieldsDto } from '../mt-box-templates/box-template.dtos';
import { CreateNoAttemptInterceptor, markCreateHandlerEntered } from '../mt-box-templates/create-no-attempt.interceptor';
import { UnsafeJsonGuard } from '../mt-box-templates/unsafe-json.guard';
// VALUE imports via the relative contract file (event-classify.ts pattern — see mt-vm-provisioner.ts note).
import {
  DATA_DISK_GB, OS_DISK_GB,
  sshPublicKeyError, sshSourceCidrError, BOX_PRIORITIES, VM_SIZE_NAME_RE, PROVISION_MODES, BOX_ENVIRONMENTS, CREATE_BOX_IDLE_CHOICES,
  type BoxEnvironmentV1, type CreateBoxResponseExtrasV1, type CreateBoxIdleV1,
} from '../../../../contracts/src/m12-create-box';
import { WORKLOAD_TYPES, type WorkloadType } from '../../../../contracts/src/m9-idle-autostop';
import { DOMAIN_ID_RE } from '../mt-domains/box-address.port';

/** DTO bridges for the SHARED §4.8 grammars (@idlezero/contracts/m12-create-box) — the server re-validates with the
 *  SAME functions the wizard assists with; the class-validator wrapper only carries the message through. */
@ValidatorConstraint({ name: 'sshPublicKey' })
class SshPublicKeyRule implements ValidatorConstraintInterface {
  validate(v: unknown): boolean { return typeof v === 'string' && sshPublicKeyError(v) === null; }
  defaultMessage(args: ValidationArguments): string { return typeof args.value === 'string' ? (sshPublicKeyError(args.value) ?? 'invalid SSH public key') : 'sshPublicKey must be a string'; }
}
@ValidatorConstraint({ name: 'sshSourceCidr' })
class SshSourceCidrRule implements ValidatorConstraintInterface {
  validate(v: unknown): boolean { return typeof v === 'string' && sshSourceCidrError(v) === null; }
  defaultMessage(args: ValidationArguments): string { return typeof args.value === 'string' ? (sshSourceCidrError(args.value) ?? 'invalid CIDR') : 'sshSourceCidr must be a string'; }
}
@ValidatorConstraint({ name: 'dataDiskGb' })
class DataDiskGbRule implements ValidatorConstraintInterface {
  // 0 = no data disk, else the real disk bounds — 1..31 GiB is NOT a valid managed-disk ask (grammar, not @Min/@Max)
  validate(v: unknown): boolean { return typeof v === 'number' && Number.isInteger(v) && (v === DATA_DISK_GB.none || (v >= DATA_DISK_GB.min && v <= DATA_DISK_GB.max)); }
  defaultMessage(): string { return `dataDiskGb must be 0 (none) or ${DATA_DISK_GB.min}–${DATA_DISK_GB.max}`; }
}

// HH:MM 00:00–23:59 (range-enforcing) — mirrors mt-vmops SetScheduleDto so create + edit share one grammar; the
// deeper cross-field (open<close) + IANA-tz checks run in the service via validateScheduleInput/resolveScheduleTz.
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

// Optional active-hours window set AT CREATE (TZ-3). tz is the box's own IANA zone (owner decision 2026-07-11:
// per-box override); an absent/invalid one falls back to the org default → deployment default in the service.
class CreateScheduleDto {
  @IsBoolean() enabled!: boolean;
  @IsOptional() @IsString() @Matches(HHMM, { message: 'openUk must be HH:MM (00:00–23:59)' }) openUk?: string;
  @IsOptional() @IsString() @Matches(HHMM, { message: 'closeUk must be HH:MM (00:00–23:59)' }) closeUk?: string;
  @IsOptional() @IsArray() @ArrayMaxSize(7) @IsInt({ each: true }) @Min(1, { each: true }) @Max(7, { each: true }) days?: number[];
  @IsOptional() @IsString() @MaxLength(64) tz?: string;
}

// UI-F-008: the wake address asked at create — a domain id in the format MtDomainsService issues, or a 400 before anything is created.
class CreateAddressDto {
  @IsString() @Matches(DOMAIN_ID_RE, { message: 'domainId must be a domain id (d followed by 24 hex characters)' }) domainId!: string;
}

export class CreateServerDto extends CreateAttemptFieldsDto {
  @IsString() @MinLength(1) @MaxLength(64) @Matches(/^[a-z0-9-]+$/, { message: 'name must be lowercase alphanumeric/hyphen' }) name!: string;
  @IsString() @MinLength(1) @MaxLength(64) accountId!: string;
  // M17 — accept ANY well-formed Azure region code (lowercase-alnum, injection-safe); the LIVE region catalog decides
  // validity per account in the service (region not deployable for the subscription → 400 there).
  @Matches(/^[a-z0-9]{1,32}$/, { message: 'region must be a valid Azure region code' }) region!: string;
  // C1: size may now be any KNOWN catalog size (spot-capable or B-series on-demand); the SPOT-capability rule is
  // enforced in the service by boxPriorityError against the chosen priority (a B-series with priority=spot → 400).
  // M16 — accept ANY well-formed Azure size name (the LIVE catalog decides validity per account/region in the service);
  // the SHARED grammar keeps it OData-injection-safe and admits hyphenated constrained-vCPU names the catalog serves.
  // The service rejects unknown/restricted/non-spot-capable sizes with a clear message.
  @Matches(VM_SIZE_NAME_RE, { message: 'size must be a valid Azure VM size name' }) size!: string;
  @IsOptional() @IsIn(BOX_PRIORITIES as readonly string[], { message: 'priority must be spot or on-demand' }) priority?: 'spot' | 'on-demand';
  @IsOptional() @IsBoolean() confirmOnDemand?: boolean;
  @IsOptional() @IsNumber() @Min(-1) @Max(1000) maxPrice?: number; // -1 = up to on-demand, or a FRACTIONAL $/hr cap; full domain rule in the service
  @IsOptional() @IsString() @MaxLength(60) project?: string;
  // ---- create-box live fields (M12, additive — design/CREATE-BOX-LIVE-DESIGN.md §3.1) ----
  @IsOptional() @Validate(SshPublicKeyRule) sshPublicKey?: string;
  @IsOptional() @IsInt() @Min(OS_DISK_GB.min) @Max(OS_DISK_GB.max) osDiskGb?: number;
  @IsOptional() @Validate(DataDiskGbRule) dataDiskGb?: number;
  // LIFE-1 Part D5: a KEPT disk's ARM id instead of a new data disk (the service checks everything about it)
  @IsOptional() @IsString() @MaxLength(512) existingDataDiskId?: string;
  @IsOptional() @IsBoolean() publicIp?: boolean;
  @IsOptional() @Validate(SshSourceCidrRule) sshSourceCidr?: string;
  @IsOptional() @IsObject() @ValidateNested() @Type(() => CreateScheduleDto) schedule?: CreateScheduleDto;
  // DEV per-box provision mode: 'live' is honoured only when IDLEZERO_ALLOW_LIVE_CREATE is on (service enforces), else 400.
  @IsOptional() @IsIn(PROVISION_MODES as readonly string[], { message: 'provisionMode must be mock or live' }) provisionMode?: 'mock' | 'live';
  // UI-P1-003 wave 6 (additive): the wizard's purpose and the workload its answers describe. Each is one of its shared
  // contract list or a 400 — the same lists the web and the mock read, so no side accepts a value the others refuse.
  @IsOptional() @IsIn(BOX_ENVIRONMENTS as readonly string[], { message: `environment must be one of ${BOX_ENVIRONMENTS.join(', ')}` }) environment?: BoxEnvironmentV1;
  @IsOptional() @IsIn(WORKLOAD_TYPES as readonly string[], { message: `workloadType must be one of ${WORKLOAD_TYPES.join(', ')}` }) workloadType?: WorkloadType;
  // UI-F-005 (additive): the wizard's idle choice — the number 30 or 60 (minutes) or the string 'never'; omitted = the org default.
  // Strict equality, no coercion: the string '30' is a 400 like any other value outside the shared list.
  @IsOptional() @IsIn(CREATE_BOX_IDLE_CHOICES as readonly unknown[], { message: `idle must be one of ${CREATE_BOX_IDLE_CHOICES.join(', ')}` }) idle?: CreateBoxIdleV1;
  // UI-F-008 (additive): map the new box as `<name>.<this verified domain>` once it exists; a mapping that cannot be made never
  // fails the create (answered as `addressNotMapped`), a malformed object or id is a 400 here.
  @IsOptional() @IsObject() @ValidateNested() @Type(() => CreateAddressDto) address?: CreateAddressDto;
}

/**
 * Org-scoped VM read API (the vms cut-over). Org-bound + read-only (any org member); VMs are mirrored by the
 * reconcile worker, not created via this API. Physically isolated to the caller's org. Coexists with the
 * single-tenant /vms until cut-over.
 */
/**
 * The placement query — every field bounded at the trust boundary (§5.1), because these values reach a live
 * Azure REST call. `regions` is a comma-separated list rather than a repeated parameter so a malformed value is
 * ONE string to validate; the count is capped so a caller cannot turn one request into an unbounded fan-out.
 */
// Up to EIGHT regions — Azure's documented limit for one placement request (it was ten, which Azure would refuse).
const PLACEMENT_REGIONS_RE = /^[a-z0-9]{1,32}(,[a-z0-9]{1,32}){0,7}$/;

class PlacementQueryDto {
  @IsString() @Matches(/^[A-Za-z0-9_-]{1,64}$/, { message: 'accountId must be a valid id' }) accountId!: string;
  @Matches(VM_SIZE_NAME_RE, { message: 'size must be a valid Azure VM size name' }) size!: string;
  @Matches(PLACEMENT_REGIONS_RE, { message: 'regions must be 1-8 comma-separated Azure region codes' }) regions!: string;
}

@Controller('mt/vms')
@UseGuards(OrgContextGuard, OrgRolesGuard)
export class MtVmsController {
  constructor(
    private readonly vms: MtVmsService,
    // The placement advisory lives on the ops service because that is where the credential resolution and the
    // live-Azure seams already are; duplicating either here would be a second place to keep in step (§1.4).
    private readonly ops: MtVmOpsService,
    // Re-adopt reuses the ONE conditional adoption path (claim arbiter + live re-read), never a raw tag write.
    private readonly governance: MtGovernanceService,
  ) {}

  @Get()
  list(@CurrentOrg() ctx: OrgContext): Promise<SafeVm[]> {
    return this.vms.list(ctx);
  }

  /** DEV provision-mode config: whether the server's live-create gate (IDLEZERO_ALLOW_LIVE_CREATE) is on, so the create
   *  wizard can enable/disable the per-box "live" option. Read; any org member. Declared BEFORE `:id` (route order). */
  @Get('provision-config')
  provisionConfig(): { liveCreateEnabled: boolean; spendEnabled: boolean } {
    return this.vms.provisionConfig();
  }

  /**
   * PRE-CREATE capacity advice for the create form: for one size, how likely is spot capacity in each region?
   *
   * Declared BEFORE `:id` — route order, the same reason `provision-config` is. Any org member may read it: it is
   * a management-plane READ that costs nothing, touches no resource and reveals nothing about another tenant.
   * DOMAIN §4: this is CAPACITY only, and the response says so in its own note — quota, max-price and an
   * unavailable size are three different blocks with three different remedies, and the score answers none of them.
   */
  @Get('placement')
  placement(@CurrentOrg() ctx: OrgContext, @Query() q: PlacementQueryDto): Promise<PlacementAdvice> {
    return this.ops.placementAdvice(ctx, q.accountId, q.size, q.regions.split(',').map((r) => r.trim()).filter(Boolean));
  }

  @Get(':id')
  get(@CurrentOrg() ctx: OrgContext, @Param('id') id: string): Promise<SafeVm> {
    return this.vms.get(ctx, id);
  }

  /** The per-VM schedule (Wave 2 — read; any org member). `scheduleView` over the mirrored tags + the tz. */
  @Get(':id/schedule')
  getSchedule(@CurrentOrg() ctx: OrgContext, @Param('id') id: string): Promise<MtVmSchedule> {
    return this.vms.getSchedule(ctx, id);
  }

  /** The per-VM AUDIT slice (twin of legacy `GET /vms/:id/audit`) — this VM's recent activity from the org's own
   *  audit log, newest-first. Read; any org member. Mirror-only (physically org-scoped; a cross-org id → 404). */
  @Get(':id/audit')
  auditSlice(@CurrentOrg() ctx: OrgContext, @Param('id') id: string): Promise<MtVmAuditEntry[]> {
    return this.vms.audit(ctx, id);
  }

  /** DRY-RUN: what the reconcile worker would do for this VM next tick (twin of legacy `GET /vms/:id/plan`).
   *  Read-only; any org member. No Azure call — purely the org mirror + the pure `explainPlan`. */
  @Get(':id/plan')
  plan(@CurrentOrg() ctx: OrgContext, @Param('id') id: string): Promise<VmPlan> {
    return this.vms.getPlan(ctx, id);
  }

  /**
   * Create a SPOT server in the org — ENFORCES the plan's server cap (402 PLAN_LIMIT over the limit, no Azure
   * call). org-admin only. Azure provisioning is MOCKED; the LIVE create is owner-gated (GATE-D).
   */
  @Post()
  @OrgRoles('org-admin')
  @UseGuards(UnsafeJsonGuard) // prototype-pollution keys / absurd nesting → 400 before anything is written (global §5.1)
  @UseInterceptors(CreateNoAttemptInterceptor) // a body the pipe refuses carries `attempt: 'none'` when it is journaled
  async create(
    @CurrentOrg() ctx: OrgContext, @Body() dto: CreateServerDto, @Req() req: Request, @Res({ passthrough: true }) res: Response,
  ): Promise<SafeVm & { deduplicated?: true } & CreateBoxResponseExtrasV1> {
    markCreateHandlerEntered(req); // from here the service owns the `attempt: 'none'` marking
    const out = await this.vms.createServer(ctx, dto);
    if (out.deduplicated) res.status(HttpStatus.OK); // a replay of a journaled create answers the same box with 200, not 201
    return out;
  }

  /**
   * RE-ADOPT a quarantined VM back into management. org-admin only.
   *
   * A quarantined VM has left the org's live managed set (tag-drift, not-found, or unknown when the reason probe failed). Re-adoption
   * runs the conditional adoption path: it claims the VM only if Azure shows it unmanaged, repairs it if it is still
   * ours, and refuses a VM another org now holds or that is gone — then clears the quarantine marker. A VM that is
   * not quarantined is returned unchanged (idempotent).
   */
  @Post(':id/re-adopt')
  @OrgRoles('org-admin')
  async readopt(@CurrentOrg() ctx: OrgContext, @Param('id') id: string, @Body() dto: OwnershipRetryDto = {}): Promise<SafeVm | OwnershipReceiptV1> {
    const receipt = await this.governance.readoptQuarantined(ctx, id, `user:${ctx.userId}`, dto.operationId);
    if (dto.operationId !== undefined && receipt) return receipt;
    return this.vms.get(ctx, id);
  }
}
