import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Post, Put, Req, Res, UseGuards, UseInterceptors } from '@nestjs/common';
import type { Request, Response } from 'express';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';
import { OrgContextGuard } from '../org-context.guard';
import { OrgRoles, OrgRolesGuard } from '../org-roles.guard';
import { CurrentOrg } from '../current-org.decorator';
import type { OrgContext } from '../org.service';
import { MtVmOpsService } from './mt-vmops.service';
import type { SafeVm, MtVmSchedule } from './mt-vms.service';
import type { ReleaseResponseV1, BoxOperationV1, DataDiskChoiceV1, VmDisk, VmSnapshot, VmNetwork, VmLock, QuotaIncreaseResult } from '@idlezero/contracts';
import { BoxMutationInterceptor } from './box-mutation.interceptor';
import { DeleteTemplateFieldsDto } from '../mt-box-templates/box-template.dtos';
import { UnsafeJsonGuard } from '../mt-box-templates/unsafe-json.guard';
// VALUE import via the relative contract file (repo convention — see mt-vms.controller.ts).
import { VM_SIZE_NAME_RE } from '../../../../contracts/src/m12-create-box';

// 00:00–23:59 only (range-enforcing). Mirrors the legacy ScheduleDto so the SaaS schedule card swaps mock→real
// as a seam flip; the deeper tz/DST-aware + open<close cross-field check is in the service (validateScheduleInput).
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
class SetScheduleDto {
  @IsBoolean() enabled!: boolean;
  @IsOptional() @IsString() @Matches(HHMM, { message: 'openUk must be HH:MM (00:00–23:59)' }) openUk?: string;
  @IsOptional() @IsString() @Matches(HHMM, { message: 'closeUk must be HH:MM (00:00–23:59)' }) closeUk?: string;
  @IsOptional() @IsArray() @ArrayMaxSize(7) @IsInt({ each: true }) @Min(1, { each: true }) @Max(7, { each: true }) days?: number[];
}

/** Release may name the operation it retries (a ULID, §13.2). Optional: a bare retry resumes by the mirror id. */
class ReleaseDto {
  @IsOptional() @IsString() @Matches(/^[0-9A-HJKMNP-TV-Z]{26}$/, { message: 'operationId must be an operation id (26 characters)' }) operationId?: string;
}

const NAME = /^[a-zA-Z0-9._-]+$/;
class GrowDiskDto {
  @IsString() @MinLength(1) @MaxLength(400) diskId!: string; // trusted: validated to be one of THIS VM's disks
  @IsInt() @Min(1) @Max(32767) newSizeGiB!: number;
}
class AttachDiskDto {
  @IsInt() @Min(1) @Max(32767) sizeGiB!: number;
  @IsString() @IsIn(['Standard_LRS', 'StandardSSD_LRS', 'Premium_LRS']) sku!: string;
}
class DetachDiskDto {
  @IsString() @MinLength(1) @MaxLength(400) diskId!: string;
  @IsBoolean() deleteDisk!: boolean;
}
class CreateSnapshotDto {
  @IsIn(['os', 'data']) source!: 'os' | 'data';
  // optional human label only — the snapshot's Azure resource name is generated server-side (VM-namespaced)
  @IsOptional() @IsString() @Matches(NAME) @MaxLength(24) label?: string;
}
class RestoreSnapshotDto {
  // the destination disk name is generated server-side (codex isolation gate) — the client only picks the source
  @IsString() @MinLength(1) @MaxLength(400) snapshotId!: string;
}
class DeleteSnapshotDto {
  @IsString() @MinLength(1) @MaxLength(400) snapshotId!: string; // validated to be one of THIS VM's snapshots
}
class ResizeDto {
  // the SHARED size grammar (hyphenated constrained-vCPU names included, 1–64, injection-safe) — this gates
  // SHAPE only; Azure itself is authoritative on whether the target size exists/fits (codex review 2026-07-19).
  @IsString() @Matches(VM_SIZE_NAME_RE) size!: string;
}
class MaxPriceDto {
  @IsNumber() @Min(-1) @Max(1000) maxPrice!: number; // -1 = up to on-demand, or a FRACTIONAL $/hr cap (e.g. 0.5); full domain rule in the service
}
class RunCommandDto {
  @IsString() @MinLength(1) @MaxLength(8000) script!: string;
}
class NsgSourceDto {
  @IsString() @Matches(NAME) @MaxLength(120) ruleName!: string;
  @IsString() @MaxLength(64) source!: string; // a CIDR — validated (validateCidr) in the service before any mutation
}
// ---- Cut-over Phase A twins ----
class CloneVmDto {
  // the new clone's name (2–64, lowercase alnum/hyphen); the managed-prefix gate is re-checked in the service
  @IsString() @MinLength(2) @MaxLength(64) @Matches(/^[a-z0-9-]+$/, { message: 'name must be lowercase alphanumeric/hyphen' }) name!: string;
}
class SetProjectDto {
  // empty string CLEARS the project tag; a non-empty value is re-validated (1–64, letters/digits/._-) in the service
  @IsString() @MaxLength(64) project!: string;
}
class AttachExistingDiskDto {
  @IsString() @MinLength(1) @MaxLength(512) diskId!: string;
}
class DeleteVmDto extends DeleteTemplateFieldsDto {
  /** LIFE-1 Part D: what happens to the box's app-created data disks. Required (by the service) when it has any. */
  // The pre-LIFE-1 `deleteDisks` / `deletePublicIp` fields were removed with the old dialog (W6): the web now sends
  // the per-box data-disk choice, and any other field is refused (forbidNonWhitelisted → 400).
  @IsOptional() @IsIn(['delete', 'keep']) dataDisks?: DataDiskChoiceV1;
}
class QuotaIncreaseDto {
  @IsInt() @Min(1) @Max(10000) newLimit!: number; // whole vCPU limit, must exceed the current (re-checked in the service)
}

/**
 * Org-scoped rich VM operations (disks + snapshots) — Wave 3 port. Reads = any org member; mutations = org-admin
 * or operator. All resolve the VM from the caller's org collection (cross-org id → 404). LIVE Azure = owner-gated.
 */
@Controller('mt/vms/:id')
@UseGuards(OrgContextGuard, OrgRolesGuard)
@UseInterceptors(BoxMutationInterceptor) // LIFE-1: every mutating action registers, then checks the delete fence
export class MtVmOpsController {
  constructor(private readonly ops: MtVmOpsService) {}

  @Get('disks')
  disks(@CurrentOrg() ctx: OrgContext, @Param('id') id: string): Promise<VmDisk[]> {
    return this.ops.listDisks(ctx, id);
  }
  @Post('disks/grow')
  @OrgRoles('org-admin', 'operator')
  @HttpCode(HttpStatus.OK)
  grow(@CurrentOrg() ctx: OrgContext, @Param('id') id: string, @Body() dto: GrowDiskDto): Promise<void> {
    return this.ops.growDisk(ctx, id, dto.diskId, dto.newSizeGiB);
  }
  @Post('disks')
  @OrgRoles('org-admin', 'operator')
  attach(@CurrentOrg() ctx: OrgContext, @Param('id') id: string, @Body() dto: AttachDiskDto): Promise<void> {
    return this.ops.attachDisk(ctx, id, dto.sizeGiB, dto.sku);
  }
  /** LIFE-1 Part D4: attach a KEPT disk (from GET mt/disks?state=kept) to this box. No new spend → not money-gated. */
  @Post('disks/attach-existing')
  @OrgRoles('org-admin')
  @HttpCode(HttpStatus.NO_CONTENT)
  attachExisting(@CurrentOrg() ctx: OrgContext, @Param('id') id: string, @Body() dto: AttachExistingDiskDto): Promise<void> {
    return this.ops.attachExistingDisk(ctx, id, dto.diskId);
  }
  @Post('disks/detach')
  @OrgRoles('org-admin', 'operator')
  @HttpCode(HttpStatus.OK)
  detach(@CurrentOrg() ctx: OrgContext, @Param('id') id: string, @Body() dto: DetachDiskDto): Promise<{ deleted: boolean; reason?: string }> {
    return this.ops.detachDisk(ctx, id, dto.diskId, dto.deleteDisk);
  }

  @Get('snapshots')
  snapshots(@CurrentOrg() ctx: OrgContext, @Param('id') id: string): Promise<VmSnapshot[]> {
    return this.ops.listSnapshots(ctx, id);
  }
  @Post('snapshots')
  @OrgRoles('org-admin', 'operator')
  take(@CurrentOrg() ctx: OrgContext, @Param('id') id: string, @Body() dto: CreateSnapshotDto): Promise<void> {
    return this.ops.createSnapshot(ctx, id, dto.source, dto.label);
  }
  @Post('snapshots/restore')
  @OrgRoles('org-admin', 'operator')
  @HttpCode(HttpStatus.OK)
  restore(@CurrentOrg() ctx: OrgContext, @Param('id') id: string, @Body() dto: RestoreSnapshotDto): Promise<{ newDiskId: string }> {
    return this.ops.restoreSnapshot(ctx, id, dto.snapshotId).then((newDiskId) => ({ newDiskId }));
  }
  @Post('snapshots/delete')
  @OrgRoles('org-admin', 'operator')
  @HttpCode(HttpStatus.OK)
  deleteSnapshot(@CurrentOrg() ctx: OrgContext, @Param('id') id: string, @Body() dto: DeleteSnapshotDto): Promise<void> {
    return this.ops.deleteSnapshot(ctx, id, dto.snapshotId);
  }

  // ---- manual power / override (the manual action writes the intent tag; the worker only reads it) ----
  // start/stop thread `req.sessionID` into the service so the OBO layer (W4) can resolve THIS session's SSO subject
  // token for the delegated per-user Azure op (when AUTH_OBO_ENABLED; off → the session id is simply unused).
  @Post('start')
  @OrgRoles('org-admin', 'operator')
  @HttpCode(HttpStatus.OK)
  start(@CurrentOrg() ctx: OrgContext, @Param('id') id: string, @Req() req: Request): Promise<SafeVm> {
    return this.ops.start(ctx, id, { sessionId: req.sessionID });
  }
  @Post('stop')
  @OrgRoles('org-admin', 'operator')
  @HttpCode(HttpStatus.OK)
  stop(@CurrentOrg() ctx: OrgContext, @Param('id') id: string, @Req() req: Request): Promise<SafeVm> {
    return this.ops.stop(ctx, id, { sessionId: req.sessionID });
  }
  @Post('clear-override')
  @OrgRoles('org-admin', 'operator')
  @HttpCode(HttpStatus.OK)
  clearOverride(@CurrentOrg() ctx: OrgContext, @Param('id') id: string): Promise<SafeVm> {
    return this.ops.clearOverride(ctx, id);
  }

  /**
   * Wave 3 — SET the per-VM schedule (writes the Azure schedule TAGS; the worker reads them + converges power).
   * org-admin or operator (the SAME RBAC as the power actions — it sets power intent). The live ARM tag write is
   * GATE-D (default-off ALLOW_LIVE_TAG_WRITES); the route + validation + audit run mocked. Returns the new schedule.
   */
  @Put('schedule')
  @OrgRoles('org-admin', 'operator')
  @HttpCode(HttpStatus.OK)
  setSchedule(@CurrentOrg() ctx: OrgContext, @Param('id') id: string, @Body() dto: SetScheduleDto): Promise<MtVmSchedule> {
    return this.ops.setSchedule(ctx, id, {
      enabled: dto.enabled,
      openUk: dto.openUk ?? null,
      closeUk: dto.closeUk ?? null,
      days: dto.days ?? [],
    });
  }

  // ---- compute / lifecycle ----
  @Post('redeploy')
  @OrgRoles('org-admin', 'operator')
  @HttpCode(HttpStatus.OK)
  redeploy(@CurrentOrg() ctx: OrgContext, @Param('id') id: string): Promise<void> {
    return this.ops.redeploy(ctx, id);
  }
  @Post('reimage')
  @OrgRoles('org-admin', 'operator')
  @HttpCode(HttpStatus.OK)
  reimage(@CurrentOrg() ctx: OrgContext, @Param('id') id: string): Promise<void> {
    return this.ops.reimage(ctx, id);
  }
  @Post('resize')
  @OrgRoles('org-admin', 'operator')
  @HttpCode(HttpStatus.OK)
  resize(@CurrentOrg() ctx: OrgContext, @Param('id') id: string, @Body() dto: ResizeDto): Promise<void> {
    return this.ops.resize(ctx, id, dto.size);
  }
  @Post('max-price')
  @OrgRoles('org-admin', 'operator')
  @HttpCode(HttpStatus.OK)
  setMaxPrice(@CurrentOrg() ctx: OrgContext, @Param('id') id: string, @Body() dto: MaxPriceDto): Promise<void> {
    return this.ops.setMaxPrice(ctx, id, dto.maxPrice);
  }
  // run-command is ROOT-level guest execution (arbitrary code IN the VM) — org-admin ONLY, never a plain operator
  // (codex Phase-4 HIGH: matches the single-tenant admin-gate; an operator must not get root on the box).
  @Post('run-command')
  @OrgRoles('org-admin')
  @HttpCode(HttpStatus.OK)
  runCommand(@CurrentOrg() ctx: OrgContext, @Param('id') id: string, @Body() dto: RunCommandDto): Promise<{ output: string; exitCode: number | null }> {
    return this.ops.runCommand(ctx, id, dto.script);
  }

  // ---- network (describe = any member; mutations = org-admin|operator) ----
  @Get('network')
  network(@CurrentOrg() ctx: OrgContext, @Param('id') id: string): Promise<VmNetwork> {
    return this.ops.getNetwork(ctx, id);
  }
  @Post('network/nsg')
  @OrgRoles('org-admin', 'operator')
  @HttpCode(HttpStatus.OK)
  restrictNsg(@CurrentOrg() ctx: OrgContext, @Param('id') id: string, @Body() dto: NsgSourceDto): Promise<VmNetwork> {
    return this.ops.restrictNsgSource(ctx, id, dto.ruleName, dto.source);
  }
  @Post('network/attach-ip')
  @OrgRoles('org-admin', 'operator')
  @HttpCode(HttpStatus.OK)
  attachIp(@CurrentOrg() ctx: OrgContext, @Param('id') id: string): Promise<VmNetwork> {
    return this.ops.attachPublicIp(ctx, id);
  }
  @Post('network/detach-ip')
  @OrgRoles('org-admin', 'operator')
  @HttpCode(HttpStatus.OK)
  detachIp(@CurrentOrg() ctx: OrgContext, @Param('id') id: string): Promise<VmNetwork> {
    return this.ops.detachPublicIp(ctx, id);
  }
  /** Provision an Azure Bastion on the VM's VNet — billable/irreversible (live ⛔ GATE-D). */
  @Post('network/bastion')
  @OrgRoles('org-admin', 'operator')
  @HttpCode(HttpStatus.CREATED)
  provisionBastion(@CurrentOrg() ctx: OrgContext, @Param('id') id: string): Promise<{ bastionId: string; name: string }> {
    return this.ops.provisionBastion(ctx, id);
  }

  // ==== Cut-over Phase A twins (/vms → mt/vms) ====

  /** Read the effective Azure management lock (twin of `GET /vms/:id/locks`). Read; any org member (live re-gated). */
  @Get('locks')
  locks(@CurrentOrg() ctx: OrgContext, @Param('id') id: string): Promise<VmLock> {
    return this.ops.getLocks(ctx, id);
  }

  /** Clone into a NEW spot VM from a snapshot of the OS disk (twin of `POST /vms/:id/clone`). org-admin only —
   *  billable/irreversible (the LIVE clone is owner-gated; provisioning is MOCKED). Enforces the plan server cap. */
  @Post('clone')
  @OrgRoles('org-admin')
  @HttpCode(HttpStatus.CREATED)
  clone(@CurrentOrg() ctx: OrgContext, @Param('id') id: string, @Body() dto: CloneVmDto): Promise<SafeVm> {
    return this.ops.cloneVm(ctx, id, dto.name);
  }

  /** Release from management (twin of `POST /vms/:id/release`): drop managedBy + the org mirror row. org-admin only. */
  @Post('release')
  @OrgRoles('org-admin')
  @HttpCode(HttpStatus.OK)
  release(@CurrentOrg() ctx: OrgContext, @Param('id') id: string, @Body() dto: ReleaseDto): Promise<ReleaseResponseV1> {
    return this.ops.release(ctx, id, { operationId: dto?.operationId });
  }

  /** Set/clear the project cost-allocation tag (twin of `POST /vms/:id/project`). org-admin OR operator (a cost tag,
   *  not intent/power — DIVERGENCE from legacy admin-only, per the task's RBAC). GATE-D tag write. */
  @Post('project')
  @OrgRoles('org-admin', 'operator')
  @HttpCode(HttpStatus.OK)
  setProject(@CurrentOrg() ctx: OrgContext, @Param('id') id: string, @Body() dto: SetProjectDto): Promise<SafeVm> {
    return this.ops.setProject(ctx, id, dto.project);
  }

  /** Delete a box. org-admin only — destructive. A MOCK box answers 204 as before (only the record goes); a REAL box
   *  answers 200 with the journaled operation (LIFE-1 Part 2), whose result stays readable under `mt/box-operations`. */
  @Delete()
  @OrgRoles('org-admin')
  @UseGuards(UnsafeJsonGuard) // prototype-pollution keys / absurd nesting in the body → 400 before anything is touched (global §5.1)
  async remove(
    @CurrentOrg() ctx: OrgContext, @Param('id') id: string, @Body() dto: DeleteVmDto,
    @Res({ passthrough: true }) res: Response,
  ): Promise<BoxOperationV1 | undefined> {
    const op = await this.ops.deleteVm(ctx, id, { dataDisks: dto.dataDisks, templateReceipt: dto.templateReceipt, dataDiskIds: dto.dataDiskIds });
    if (!op) {
      res.status(HttpStatus.NO_CONTENT);
      return undefined;
    }
    res.status(HttpStatus.OK);
    return op;
  }

  /** Request a spot vCPU quota increase for this VM's region (twin of `POST /vms/:id/quota-increase`; DOMAIN §4).
   *  org-admin only — external submission (degrades with a status; throttled per VM via the org audit log). */
  @Post('quota-increase')
  @OrgRoles('org-admin')
  @HttpCode(HttpStatus.OK)
  quotaIncrease(@CurrentOrg() ctx: OrgContext, @Param('id') id: string, @Body() dto: QuotaIncreaseDto): Promise<QuotaIncreaseResult> {
    return this.ops.requestQuotaIncrease(ctx, id, dto.newLimit);
  }
}
