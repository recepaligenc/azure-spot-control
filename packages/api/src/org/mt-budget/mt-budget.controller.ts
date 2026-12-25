import { Body, Controller, Get, HttpCode, HttpStatus, Post, Put, Query, UseGuards } from '@nestjs/common';
import { IsInt, IsNumber, IsOptional, IsString, Matches, Max, MaxLength, Min, MinLength } from 'class-validator';
import type { ProjectBudgets, ScopedBudget } from '@idlezero/contracts';
import { OrgContextGuard } from '../org-context.guard';
import { OrgRoles, OrgRolesGuard } from '../org-roles.guard';
import { CurrentOrg } from '../current-org.decorator';
import type { OrgContext } from '../org.service';
import { MtBudgetService } from './mt-budget.service';
import type { BudgetView } from '../../cost-shared/cost-types';

class SetBudgetDto {
  @IsNumber() @Min(0) @Max(1_000_000) target!: number;
  @IsOptional() @IsInt() @Min(1) @Max(100) thresholdPct?: number;
}
class SetProjectBudgetDto {
  @IsString() @MinLength(1) @MaxLength(120) @Matches(/^[A-Za-z0-9_.\- ]+$/) project!: string;
  @IsNumber() @Min(0) @Max(1_000_000) target!: number;
  @IsOptional() @IsInt() @Min(1) @Max(100) thresholdPct?: number;
}
class SetTagBudgetDto {
  @IsString() @MinLength(1) @MaxLength(64) @Matches(/^[A-Za-z0-9_.-]+$/) tagKey!: string;
  @IsString() @MinLength(1) @MaxLength(120) tagValue!: string;
  @IsNumber() @Min(0) @Max(1_000_000) target!: number;
  @IsOptional() @IsInt() @Min(1) @Max(100) thresholdPct?: number;
}

/**
 * Org-scoped budgets (MONEY data). Reads = finance + oversight (org-admin|finops|auditor); writes = org-admin|finops
 * (the method-level @OrgRoles overrides the class gate, dropping auditor). codex Phase-4: reads were any-member, which
 * leaked budget/spend by project/tag to a plain operator. Mirrors the single-tenant budget API.
 */
@Controller('mt/budget')
@OrgRoles('org-admin', 'finops', 'auditor')
@UseGuards(OrgContextGuard, OrgRolesGuard)
export class MtBudgetController {
  constructor(private readonly budget: MtBudgetService) {}

  @Get()
  get(@CurrentOrg() ctx: OrgContext): Promise<BudgetView> {
    return this.budget.get(ctx);
  }
  @Put()
  @OrgRoles('org-admin', 'finops')
  @HttpCode(HttpStatus.OK)
  set(@CurrentOrg() ctx: OrgContext, @Body() dto: SetBudgetDto): Promise<BudgetView> {
    return this.budget.set(ctx, { target: dto.target, thresholdPct: dto.thresholdPct }, `user:${ctx.userId}`);
  }

  @Get('projects')
  projects(@CurrentOrg() ctx: OrgContext): Promise<ProjectBudgets> {
    return this.budget.getProjects(ctx);
  }
  @Post('projects')
  @OrgRoles('org-admin', 'finops')
  @HttpCode(HttpStatus.OK)
  setProject(@CurrentOrg() ctx: OrgContext, @Body() dto: SetProjectBudgetDto): Promise<ScopedBudget> {
    return this.budget.setProject(ctx, { project: dto.project, target: dto.target, thresholdPct: dto.thresholdPct }, `user:${ctx.userId}`);
  }

  @Get('by-tag')
  byTag(@CurrentOrg() ctx: OrgContext, @Query('key') key: string): Promise<ProjectBudgets> {
    return this.budget.getByTag(ctx, key);
  }
  /** Every saved tag budget on every key — `by-tag` needs the key, this lists them all. Same guards and roles as `by-tag`. */
  @Get('tags')
  tags(@CurrentOrg() ctx: OrgContext): Promise<ScopedBudget[]> {
    return this.budget.listTagBudgets(ctx);
  }
  @Post('tag')
  @OrgRoles('org-admin', 'finops')
  @HttpCode(HttpStatus.OK)
  setTag(@CurrentOrg() ctx: OrgContext, @Body() dto: SetTagBudgetDto): Promise<ScopedBudget> {
    return this.budget.setTagBudget(ctx, { tagKey: dto.tagKey, tagValue: dto.tagValue, target: dto.target, thresholdPct: dto.thresholdPct }, `user:${ctx.userId}`);
  }
}
