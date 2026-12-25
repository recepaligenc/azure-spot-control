import { BadRequestException, Controller, Get, Query, UseGuards } from '@nestjs/common';
import { IsString, Matches } from 'class-validator';
import type { RegionRefusalListV1 } from '@idlezero/contracts';
import { CurrentOrg } from '../current-org.decorator';
import { OrgContextGuard } from '../org-context.guard';
import { OrgRoles, OrgRolesGuard } from '../org-roles.guard';
import type { OrgContext } from '../org.service';
import { MongoAccountsRepo } from '../repos/accounts.repo';
import { RegionRefusalsRepo } from '../repos/region-refusals.repo';

class RegionRefusalsQueryDto {
  // The same account-id grammar as the placement read (mt-vms.controller.ts PlacementQueryDto).
  @IsString() @Matches(/^[A-Za-z0-9_-]{1,64}$/, { message: 'accountId must be a valid id' }) accountId!: string;
}

/**
 * LIVE-F2 — the create screen's read of the regions Azure refused for the chosen connection's subscription (plan v7
 * §5.4; owner decision LIVE-F2-1 = A1 + SUB). org-admin only, like create. The connection must belong to THIS org; a
 * foreign or unknown id is "no such account", the same answer the placement read gives, never another org's marks.
 * The marks come only for the subscription of a CURRENT connection, so a removed connection's subscription is not
 * readable through it. GET only: nothing here writes.
 */
@Controller('mt/region-refusals')
@UseGuards(OrgContextGuard, OrgRolesGuard)
export class MtRegionRefusalsController {
  constructor(
    private readonly accounts: MongoAccountsRepo,
    private readonly refusals: RegionRefusalsRepo,
  ) {}

  @Get()
  @OrgRoles('org-admin')
  async list(@CurrentOrg() ctx: OrgContext, @Query() q: RegionRefusalsQueryDto): Promise<RegionRefusalListV1> {
    const account = await this.accounts.get(ctx, q.accountId);
    if (!account) throw new BadRequestException('no such account in this organization');
    const views = await this.refusals.refusedFor(ctx, [account.subscriptionId]);
    return {
      v: 1,
      accountId: account._id,
      refusals: views
        .map((v) => ({ region: v.region, refusedAt: v.refusedAt.toISOString() }))
        .sort((a, b) => a.region.localeCompare(b.region)),
    };
  }
}
