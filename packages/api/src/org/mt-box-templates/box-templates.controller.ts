import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Patch, Post, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import type { BoxTemplateV1, CreateAttemptStatusResolvedV1, MarkAttemptCheckedResultV1 } from '@idlezero/contracts';
import { CurrentOrg } from '../current-org.decorator';
import { OrgContextGuard } from '../org-context.guard';
import { OrgRoles, OrgRolesGuard } from '../org-roles.guard';
import type { OrgContext } from '../org.service';
import { UnsafeJsonGuard } from './unsafe-json.guard';
import { AttemptIdParams, CreateBoxTemplateDto, MarkAttemptCheckedDto, RenameBoxTemplateDto, TemplateIdParams } from './box-template.dtos';
import { BoxTemplatesService, type BoxTemplateStartAgainV1 } from './box-templates.service';
import { CreateAttemptsService } from './create-attempts.service';

/**
 * BOX TEMPLATES (REQ-BOX-TEMPLATE, design §3.2). The guards are the existing ones, reused exactly: `OrgContextGuard` binds
 * the caller's org (a cross-org id is simply not in their collection → 404), `OrgRolesGuard` enforces the role, and CSRF is
 * the global middleware (a no-session POST is refused before the handler). Reads = any org member (list / Details / Start
 * again); save / rename / delete = org-admin.
 */
@Controller('mt/box-templates')
@UseGuards(OrgContextGuard, OrgRolesGuard, UnsafeJsonGuard)
export class MtBoxTemplatesController {
  constructor(private readonly templates: BoxTemplatesService) {}

  /** Save a template from a box (the delete dialog). 201 for a new template, 200 for a replay of the same request id. */
  @Post()
  @OrgRoles('org-admin')
  async save(@CurrentOrg() ctx: OrgContext, @Body() dto: CreateBoxTemplateDto, @Res({ passthrough: true }) res: Response): Promise<BoxTemplateV1> {
    const { template, created } = await this.templates.save(ctx, {
      boxId: dto.boxId, name: dto.name, requestId: dto.requestId, dataDiskChoice: dto.dataDiskChoice,
      sshKey: dto.sshKey.kind === 'saved' ? { kind: 'saved', keyId: dto.sshKey.keyId as string } : { kind: 'none' },
    });
    res.status(created ? HttpStatus.CREATED : HttpStatus.OK);
    return template;
  }

  @Get()
  list(@CurrentOrg() ctx: OrgContext): Promise<BoxTemplateV1[]> {
    return this.templates.list(ctx);
  }

  @Get(':id')
  get(@CurrentOrg() ctx: OrgContext, @Param() p: TemplateIdParams): Promise<BoxTemplateV1> {
    return this.templates.get(ctx, p.id);
  }

  /** ADDITION beyond the design's five routes (T3 report, question 4): the template plus the kept-disk eligibility read. */
  @Get(':id/start-again')
  startAgain(@CurrentOrg() ctx: OrgContext, @Param() p: TemplateIdParams): Promise<BoxTemplateStartAgainV1> {
    return this.templates.startAgain(ctx, p.id);
  }

  @Patch(':id')
  @OrgRoles('org-admin')
  rename(@CurrentOrg() ctx: OrgContext, @Param() p: TemplateIdParams, @Body() dto: RenameBoxTemplateDto): Promise<BoxTemplateV1> {
    return this.templates.rename(ctx, p.id, dto.name);
  }

  /** Deletes the TEMPLATE only. Nothing in Azure changes. */
  @Delete(':id')
  @OrgRoles('org-admin')
  @HttpCode(HttpStatus.NO_CONTENT)
  async remove(@CurrentOrg() ctx: OrgContext, @Param() p: TemplateIdParams): Promise<void> {
    await this.templates.remove(ctx, p.id);
  }
}

/**
 * `GET mt/vms/attempts/:requestId` — the readable state of one create attempt (org-admin). Unknown id → 404, which the
 * client treats as "not yet reserved", NEVER as terminal (R3-08). T4 must mount this module so this path resolves.
 */
@Controller('mt/vms/attempts')
@UseGuards(OrgContextGuard, OrgRolesGuard, UnsafeJsonGuard)
export class MtCreateAttemptsController {
  constructor(private readonly attempts: CreateAttemptsService) {}

  @Get(':requestId')
  @OrgRoles('org-admin')
  status(@CurrentOrg() ctx: OrgContext, @Param() p: AttemptIdParams): Promise<CreateAttemptStatusResolvedV1> {
    return this.attempts.status(ctx, p.requestId);
  }

  /**
   * The audited operator action "Mark as checked in Azure" (design §3.2): closes THIS org's `reaped-unresolved` record after the
   * owner looked in Azure. org-admin; CSRF is the global middleware; body `{}`. Nothing in Azure changes. Unknown or another
   * org's id → 404; an attempt that is not a cleaned-up unresolved one → 409 with the reason; a second press → `already: true`.
   */
  @Post(':requestId/checked')
  @OrgRoles('org-admin')
  @HttpCode(HttpStatus.OK)
  markChecked(@CurrentOrg() ctx: OrgContext, @Param() p: AttemptIdParams, @Body() _dto: MarkAttemptCheckedDto): Promise<MarkAttemptCheckedResultV1> {
    return this.attempts.markCheckedByOperator(ctx, p.requestId);
  }
}
