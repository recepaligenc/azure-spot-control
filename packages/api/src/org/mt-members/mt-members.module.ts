import { Controller, Get, Injectable, Module, UseGuards } from '@nestjs/common';
import { OrgContextGuard } from '../org-context.guard';
import { OrgRoles, OrgRolesGuard } from '../org-roles.guard';
import { CurrentOrg } from '../current-org.decorator';
import type { OrgContext } from '../org.service';
import { OrgModule } from '../org.module';
import { MongoService } from '../../mongo/mongo.service';
import { UserStore } from '../../users/user-store.service';

// The SaaS Members screen contract (web api.ts MtMember). `scope` = the org (within the subtree) the membership is in.
export interface MtMember {
  id: string;
  name: string;
  scope: string;
  role: string;
  status: 'active' | 'invited';
}

interface MembershipDoc { _id: string; userId: string; orgId: string; role: string }
interface OrgDoc { _id: string; name: string }

/**
 * Org-scoped Members directory (the SaaS Members screen). Lists memberships across the caller's visible SUBTREE
 * (parent orgs see sub-org members, §7 subtreeIds) joined to the user's name + the org's display name. Reads the
 * GLOBAL registry collections (orgs/memberships) + UserStore — scoped to ctx.subtreeIds so it never crosses the
 * org tree. org-admin only (member management is an admin surface). Read-only here (add/remove is a later mutation).
 */
@Injectable()
export class MtMembersService {
  constructor(
    private readonly mongo: MongoService,
    private readonly users: UserStore,
  ) {}

  async list(ctx: OrgContext): Promise<MtMember[]> {
    const scope = ctx.subtreeIds?.length ? ctx.subtreeIds : [ctx.orgId];
    const memberships = (await this.mongo.registryCollection<MembershipDoc>('memberships').find({ orgId: { $in: scope } } as never).toArray()) as MembershipDoc[];
    const orgs = (await this.mongo.registryCollection<OrgDoc>('orgs').find({ _id: { $in: scope } } as never).toArray()) as OrgDoc[];
    const orgName = new Map(orgs.map((o) => [o._id, o.name]));
    const rows = await Promise.all(
      memberships.map(async (m) => {
        const user = await this.users.findById(m.userId);
        return { id: m._id, name: user?.username ?? m.userId, scope: orgName.get(m.orgId) ?? m.orgId, role: m.role, status: 'active' as const };
      }),
    );
    return rows.sort((a, b) => a.scope.localeCompare(b.scope) || a.name.localeCompare(b.name));
  }
}

@Controller('mt/members')
@UseGuards(OrgContextGuard, OrgRolesGuard)
export class MtMembersController {
  constructor(private readonly members: MtMembersService) {}

  /** The org (subtree) member directory — org-admin only (the member-management surface). */
  @Get()
  @OrgRoles('org-admin')
  list(@CurrentOrg() ctx: OrgContext): Promise<MtMember[]> {
    return this.members.list(ctx);
  }
}

@Module({
  imports: [OrgModule],
  controllers: [MtMembersController],
  providers: [MtMembersService],
})
export class MtMembersModule {}
