import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Post, Put, UseGuards } from '@nestjs/common';
import { ArrayMaxSize, IsArray, IsBoolean, IsIn, IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';
import { OrgContextGuard } from '../org-context.guard';
import { OrgRoles, OrgRolesGuard } from '../org-roles.guard';
import { CurrentOrg } from '../current-org.decorator';
import type { OrgContext } from '../org.service';
import { MtIdleService } from './mt-idle.service';
import type {
  KeepAwakeResult,
  OrgIdleDefaults,
  VmIdlePolicyView,
  VmIdleStatus,
  WorkloadType,
} from './contracts';

const WORKLOAD_VALUES = ['interactive', 'serving', 'k8s'] as const;

class PutDefaultsDto {
  @IsOptional() @IsBoolean() enabled?: boolean;
  @IsOptional() @IsInt() @Min(5) @Max(1440) idleThresholdMin?: number;
  @IsOptional() @IsInt() @Min(0) @Max(120) graceMin?: number;
  @IsOptional() @IsInt() @Min(0) @Max(60) bootGraceMin?: number;
  @IsOptional() @IsBoolean() idleOverridesSticky?: boolean;
  // §5.1: `@IsIn(..., { each: true })` validates elements but neither asserts it IS an array nor bounds its length.
  @IsOptional() @IsArray() @ArrayMaxSize(WORKLOAD_VALUES.length) @IsIn(WORKLOAD_VALUES, { each: true }) enabledWorkloads?: WorkloadType[];
  @IsOptional() @IsBoolean() allowCoarse?: boolean;
}

class PutVmPolicyDto {
  @IsOptional() @IsBoolean() enabled?: boolean;
  @IsOptional() @IsInt() @Min(5) @Max(1440) idleThresholdMin?: number;
  @IsOptional() @IsInt() @Min(0) @Max(120) graceMin?: number;
  @IsOptional() @IsInt() @Min(0) @Max(60) bootGraceMin?: number;
  @IsOptional() @IsBoolean() idleOverridesSticky?: boolean;
  @IsOptional() @IsBoolean() allowCoarse?: boolean;
}

class PutWorkloadDto {
  @IsIn(WORKLOAD_VALUES) workload!: WorkloadType;
}

class KeepAwakeDto {
  @IsInt() @Min(15) @Max(1440) minutes!: number;
  @IsOptional() @IsString() @MaxLength(128) idempotencyKey?: string;
}

/**
 * Org-scoped idle policy + status + the "keep awake" user action — all under `/mt/idle`, behind
 * `SessionAuthGuard + OrgContextGuard + OrgRolesGuard`. Reads = any org member; policy/workload writes = org-admin;
 * keep-awake = operator+. RBAC is re-checked at the service too (never UI-only — §5.2). LITERAL paths (defaults)
 * are declared BEFORE the `:vmId` param routes so they can't be captured. Everything here is a POLICY/FACT write to
 * our own DB — no cloud mutation, no money (SAFE); the live deallocate a stop implies is the worker's GATE-D action.
 */
@Controller('mt/idle')
@UseGuards(OrgContextGuard, OrgRolesGuard)
export class MtIdleController {
  constructor(private readonly idle: MtIdleService) {}

  // ---- org defaults (literal — before :vmId) ----
  @Get('defaults')
  getDefaults(@CurrentOrg() ctx: OrgContext): Promise<OrgIdleDefaults> {
    return this.idle.getDefaults(ctx);
  }

  @Put('defaults')
  @OrgRoles('org-admin')
  putDefaults(@CurrentOrg() ctx: OrgContext, @Body() dto: PutDefaultsDto): Promise<OrgIdleDefaults> {
    return this.idle.putDefaults(ctx, dto);
  }

  // ---- per-VM idle status + policy ----
  @Get('vms/:vmId')
  getVmStatus(@CurrentOrg() ctx: OrgContext, @Param('vmId') vmId: string): Promise<VmIdleStatus> {
    return this.idle.getVmStatus(ctx, vmId);
  }

  @Put('vms/:vmId/policy')
  @OrgRoles('org-admin')
  putVmPolicy(@CurrentOrg() ctx: OrgContext, @Param('vmId') vmId: string, @Body() dto: PutVmPolicyDto): Promise<VmIdlePolicyView> {
    return this.idle.putVmPolicy(ctx, vmId, dto);
  }

  @Delete('vms/:vmId/policy')
  @OrgRoles('org-admin')
  @HttpCode(HttpStatus.NO_CONTENT)
  deleteVmPolicy(@CurrentOrg() ctx: OrgContext, @Param('vmId') vmId: string): Promise<void> {
    return this.idle.deleteVmPolicy(ctx, vmId);
  }

  @Put('vms/:vmId/workload')
  @OrgRoles('org-admin')
  @HttpCode(HttpStatus.OK)
  putWorkload(@CurrentOrg() ctx: OrgContext, @Param('vmId') vmId: string, @Body() dto: PutWorkloadDto): Promise<void> {
    return this.idle.putWorkload(ctx, vmId, dto.workload);
  }

  // ---- "keep awake" user action (operator+; defers the stop — a FACT, not intent) ----
  @Post('vms/:vmId/keep-awake')
  @OrgRoles('org-admin', 'operator')
  @HttpCode(HttpStatus.OK)
  keepAwake(@CurrentOrg() ctx: OrgContext, @Param('vmId') vmId: string, @Body() dto: KeepAwakeDto): Promise<KeepAwakeResult> {
    return this.idle.keepAwake(ctx, vmId, dto);
  }
}

// NOTE: the agent ingest endpoint (POST /agent/idle-report) is gateway-terminated + agent-authenticated (mTLS /
// signed token, §2.2) — it is NOT an org-session route, so it is wired at the gateway/ingest edge that resolves a
// VerifiedAgentClaim and calls MtIdleService.ingest(), never through this OrgContext session controller.
