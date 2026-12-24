import { Body, Controller, Get, HttpCode, HttpStatus, Post, Req, ServiceUnavailableException, UnauthorizedException, UseGuards } from '@nestjs/common';
import { requestUserId, type GatewayBoundRequest } from '../auth/gateway-context.service';
import { IsOptional, IsString, Matches, MaxLength, MinLength } from 'class-validator';
import type { Request } from 'express';
import { MongoService } from '../mongo/mongo.service';
import { OrgService, type OrgContext } from './org.service';
import { OrgStore } from './org-store';
import { OrgContextGuard } from './org-context.guard';
import { CurrentOrg } from './current-org.decorator';

class CreateOrgDto {
  @IsString() @MinLength(1) @MaxLength(80) name!: string;
  // a collection-safe org id (o + hex) when creating a sub-org; omitted = root org
  @IsOptional() @Matches(/^o[0-9a-f]+$/, { message: 'parentId must be an org id' }) parentId?: string;
}
class SwitchOrgDto {
  @Matches(/^o[0-9a-f]+$/, { message: 'orgId must be an org id' }) orgId!: string;
}

type OrgSession = Request['session'] & { userId?: string; activeOrgId?: string };

/**
 * Org management + the active-org switcher. All routes require authentication (SessionAuthGuard) but NOT
 * OrgContextGuard — creating/switching an org must work BEFORE (or regardless of) the current active org,
 * including when the current active org is suspended (codex BLOCKER-1). Requires the Mongo store (503 otherwise).
 */
@Controller('orgs')
export class OrgController {
  constructor(
    private readonly orgs: OrgService,
    private readonly mongo: MongoService,
    private readonly orgStore: OrgStore,
  ) {}

  private requireMongo() {
    if (!this.mongo.isConnected()) throw new ServiceUnavailableException('multi-tenant is not enabled (no Mongo store)');
  }

  /** The caller's ACTIVE-org context (id + their org role) — the UI gates in-page actions on this org role,
   *  not the legacy session role (codex). OrgContextGuard resolves it; 403/404 if no valid active org. */
  @Get('context')
  @UseGuards(OrgContextGuard)
  context(@CurrentOrg() ctx: OrgContext): { orgId: string; role: string } {
    return { orgId: ctx.orgId, role: ctx.role };
  }

  /** Create an org (root, or a sub-org if the caller admins an ancestor). A user with no active org gets it set. */
  @Post()
  async create(@Body() dto: CreateOrgDto, @Req() req: Request): Promise<{ orgId: string; name: string }> {
    this.requireMongo();
    const session = req.session as OrgSession;
    const org = await this.orgs.createOrg({ name: dto.name, parentId: dto.parentId ?? null }, requestUserId(req as never)!);
    await this.orgStore.provision(org._id); // create the org's tenant-collection indexes (idempotent, post-txn)
    if (!(req as GatewayBoundRequest).gatewayContext && session && !session.activeOrgId) session.activeOrgId = org._id;
    return { orgId: org._id, name: org.name };
  }

  /** The orgs the caller belongs to (the switcher list). */
  @Get()
  async list(@Req() req: Request) {
    this.requireMongo();
    return this.orgs.listOrgsFor(requestUserId(req as never)!);
  }

  /** Switch the active org (membership-verified; works even if the current active org is suspended). */
  @Post('active')
  @HttpCode(HttpStatus.OK) // switching the active org is not a resource creation
  async switchActive(@Body() dto: SwitchOrgDto, @Req() req: Request): Promise<{ activeOrgId: string }> {
    this.requireMongo();
    const session = req.session as OrgSession;
    // The CANONICAL principal, not the API session's own userId — the same `requestUserId` that `create` above uses.
    // Reading `session.userId` directly meant a request carrying a valid gateway login AND an unrelated co-present API
    // cookie was authorized as the COOKIE's person, which the session guard's own rule forbids ("never inherited from
    // an unrelated co-present legacy session cookie"). Found by review of decision D14, where the co-present cookie
    // was a personal-Microsoft session that had just been turned off (2026-09-22).
    const userId = requestUserId(req as never);
    if (!userId) throw new UnauthorizedException('Authentication required');
    await this.orgs.assertCanActivate(userId, dto.orgId); // 403/404 if not allowed
    if (!(req as GatewayBoundRequest).gatewayContext && session) session.activeOrgId = dto.orgId;
    return { activeOrgId: dto.orgId };
  }
}
