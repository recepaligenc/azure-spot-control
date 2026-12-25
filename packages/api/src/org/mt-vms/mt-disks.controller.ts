import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Post, Query, UseGuards } from '@nestjs/common';
import { IsIn, IsString, MaxLength, MinLength } from 'class-validator';
import type { ConfirmKeptDiskDeleteGoneResultV1, DeleteKeptDiskResultV1, KeptDiskStatusV1, KeptDisksViewV1, ReleaseKeptDiskHoldResultV1 } from '@idlezero/contracts';
import { CurrentOrg } from '../current-org.decorator';
import { OrgContextGuard } from '../org-context.guard';
import { OrgRoles, OrgRolesGuard } from '../org-roles.guard';
import type { OrgContext } from '../org.service';
import { UnsafeJsonGuard } from '../mt-box-templates/unsafe-json.guard';
import { KeptDisksService } from './kept-disks.service';

class KeptDisksQuery {
  @IsIn(['kept']) state!: 'kept';
}

class KeptDiskStatusQuery {
  @IsString() @MinLength(1) @MaxLength(400) id!: string;
  @IsString() @MinLength(1) @MaxLength(64) instanceId!: string;
}

class DeleteKeptDiskDto {
  @IsString() @MinLength(1) @MaxLength(80) confirmName!: string;
  @IsString() @MinLength(1) @MaxLength(64) instanceId!: string;
}

class KeptDiskHoldActionDto {
  @IsString() @MinLength(1) @MaxLength(64) instanceId!: string;
}

/**
 * KEPT DISKS (LIFE-1 Part D2/D3): app-created data disks left unattached, usually by a Delete that kept them. They
 * bill until deleted or attached again. org-admin only; org-scoped (a disk outside this org's accounts → 404);
 * CSRF guards the DELETE (global guard). Attaching one to a box is a box action: POST mt/vms/:id/disks/attach-existing.
 */
@Controller('mt/disks')
@UseGuards(OrgContextGuard, OrgRolesGuard)
export class MtDisksController {
  constructor(private readonly kept: KeptDisksService) {}

  @Get()
  @OrgRoles('org-admin')
  list(@CurrentOrg() ctx: OrgContext, @Query() _q: KeptDisksQuery): Promise<KeptDisksViewV1> {
    return this.kept.list(ctx);
  }

  /** LIFE-1 W6: Azure's word on the exact disk instance a person deleted (gone / deleting / present). Read-only. */
  @Get('status')
  @OrgRoles('org-admin')
  status(@CurrentOrg() ctx: OrgContext, @Query() q: KeptDiskStatusQuery): Promise<KeptDiskStatusV1> {
    return this.kept.status(ctx, q.id, q.instanceId);
  }

  /** `:id` is the disk's ARM id, URL-encoded. */
  @Delete(':id')
  @OrgRoles('org-admin')
  @UseGuards(UnsafeJsonGuard) // prototype-pollution keys / absurd nesting → 400 before anything is read or written (global §5.1); was missing
  @HttpCode(HttpStatus.OK)
  remove(@CurrentOrg() ctx: OrgContext, @Param('id') id: string, @Body() dto: DeleteKeptDiskDto): Promise<DeleteKeptDiskResultV1> {
    return this.kept.delete(ctx, id, dto.confirmName, dto.instanceId);
  }

  /**
   * REQ-BOX-TEMPLATE T6 (design §3.2 (e)): the audited OPERATOR RELEASE of an `unconfirmed` attach hold. 409 with the reason unless
   * the abort window has passed and a fresh read shows the disk unattached and not Deleting; never for a delete hold.
   */
  @Post(':id/holds/release')
  @OrgRoles('org-admin')
  @UseGuards(UnsafeJsonGuard) // prototype-pollution keys / absurd nesting → 400 before anything is read or written (global §5.1)
  @HttpCode(HttpStatus.OK)
  releaseHold(@CurrentOrg() ctx: OrgContext, @Param('id') id: string, @Body() dto: KeptDiskHoldActionDto): Promise<ReleaseKeptDiskHoldResultV1> {
    return this.kept.releaseHoldByOperator(ctx, id, dto.instanceId);
  }

  /** REQ-BOX-TEMPLATE T6: "I deleted it in Azure" — clears a DELETE hold, only when a fresh read shows the disk gone; else 409. */
  @Post(':id/holds/confirm-gone')
  @OrgRoles('org-admin')
  @UseGuards(UnsafeJsonGuard) // prototype-pollution keys / absurd nesting → 400 before anything is read or written (global §5.1)
  @HttpCode(HttpStatus.OK)
  confirmDeleteGone(@CurrentOrg() ctx: OrgContext, @Param('id') id: string, @Body() dto: KeptDiskHoldActionDto): Promise<ConfirmKeptDiskDeleteGoneResultV1> {
    return this.kept.confirmDeleteGone(ctx, id, dto.instanceId);
  }
}
