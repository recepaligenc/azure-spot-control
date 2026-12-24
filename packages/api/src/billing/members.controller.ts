import { Body, Controller, Get, NotFoundException, Post, UseGuards } from '@nestjs/common';
import { IsIn, IsString, MaxLength, MinLength } from 'class-validator';
import { OrgContextGuard } from '../org/org-context.guard';
import { OrgRoles, OrgRolesGuard } from '../org/org-roles.guard';
import { CurrentOrg } from '../org/current-org.decorator';
import { OrgService, type OrgContext } from '../org/org.service';
import { UserStore } from '../users/user-store.service';
import { EntitlementService } from './entitlement.service';

const ORG_ROLES = ['org-admin', 'operator', 'auditor', 'finops'] as const;

class AddMemberDto {
  @IsString() @MinLength(1) @MaxLength(64) username!: string;
  @IsIn(ORG_ROLES) role!: (typeof ORG_ROLES)[number];
}

/**
 * Org membership management — the first ENTITLEMENT-GATED write (DOMAIN-BILLING.md §3). Adding a member runs
 * the plan's user-limit gate (402 + upgrade target when at the cap), so per-package user limits are enforced
 * server-side. Org-bound + org-admin.
 */
@Controller('orgs/members')
@UseGuards(OrgContextGuard, OrgRolesGuard)
export class MembersController {
  constructor(
    private readonly orgs: OrgService,
    private readonly entitlement: EntitlementService,
    private readonly users: UserStore,
  ) {}

  @Get()
  list(@CurrentOrg() ctx: OrgContext): Promise<Array<{ userId: string; role: string }>> {
    return this.orgs.listMembers(ctx.orgId);
  }

  @Post()
  @OrgRoles('org-admin')
  async add(@CurrentOrg() ctx: OrgContext, @Body() dto: AddMemberDto): Promise<{ userId: string; role: string }> {
    const user = await this.users.findByUsername(dto.username);
    if (!user) throw new NotFoundException('no such user'); // (a real invite flow would email a pending invite)
    // ATOMIC entitlement-gated add: cap enforced inside the transaction (402/403/400, no side effect on failure).
    await this.entitlement.addUserWithLimit(ctx.orgId, user._id, dto.role);
    return { userId: user._id, role: dto.role };
  }
}
