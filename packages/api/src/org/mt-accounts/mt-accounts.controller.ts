import { BadRequestException, Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Patch, Post, UseGuards } from '@nestjs/common';
import { IsBoolean, IsISO8601, IsOptional, IsString, Matches, MaxLength, MinLength, ValidateIf } from 'class-validator';
import type { CapabilityStatusV1 } from '@idlezero/contracts';
import { OrgContextGuard } from '../org-context.guard';
import { OrgRoles, OrgRolesGuard } from '../org-roles.guard';
import { CurrentOrg } from '../current-org.decorator';
import type { OrgContext } from '../org.service';
import { MtAccountsService, type SafeMtAccount, type AccountResourceGroups } from './mt-accounts.service';

const GUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
// Azure resource-group name grammar (the wizard Step-5 scope): 1–90 of alphanumerics/._()-, not ending in a period.
// The service re-validates at the trust boundary (§5.1); this DTO check gives the 400 shape + message.
const RG_NAME = /^[A-Za-z0-9._()-]{0,89}[A-Za-z0-9_()-]$/;

class CreateMtAccountDto {
  @IsString() @MinLength(1) @MaxLength(80) name!: string;
  @Matches(GUID, { message: 'subscriptionId must be a GUID' }) subscriptionId!: string;
  @Matches(GUID, { message: 'azureTenantId must be a GUID' }) azureTenantId!: string;
  @Matches(GUID, { message: 'clientId must be a GUID' }) clientId!: string;
  @IsOptional() @IsString() @MinLength(1) @MaxLength(500) clientSecret?: string;
  @IsOptional() @IsString() @MinLength(1) @MaxLength(20000) @Matches(/-----BEGIN [A-Z ]+-----/, { message: 'clientCertificatePem must be a PEM block' }) clientCertificatePem?: string;
  // strict: reject an impossible calendar date (e.g. 2027-02-31, which bare @IsISO8601 accepts) — a bogus expiry must
  // not silently normalize (the mock mirrors this with a calendar round-trip). For a client SECRET only (cert expiry
  // is read from the PEM).
  @IsOptional() @IsISO8601({ strict: true }) secretExpiresAt?: string;
  // The Step-5 RG scope; omitted/blank = subscription-wide. `@IsOptional` also skips null (clear-on-update parity).
  @IsOptional() @Matches(RG_NAME, { message: 'scopeRg must be a valid Azure resource-group name' }) scopeRg?: string;
}

/** In-place edit/rotation — every field optional (only what's provided changes); same grammars as create. */
class UpdateMtAccountDto {
  @IsOptional() @IsString() @MinLength(1) @MaxLength(80) name?: string;
  @IsOptional() @Matches(GUID, { message: 'subscriptionId must be a GUID' }) subscriptionId?: string;
  @IsOptional() @Matches(GUID, { message: 'azureTenantId must be a GUID' }) azureTenantId?: string;
  @IsOptional() @Matches(GUID, { message: 'clientId must be a GUID' }) clientId?: string;
  @IsOptional() @IsString() @MinLength(1) @MaxLength(500) clientSecret?: string;
  @IsOptional() @IsString() @MinLength(1) @MaxLength(20000) @Matches(/-----BEGIN [A-Z ]+-----/, { message: 'clientCertificatePem must be a PEM block' }) clientCertificatePem?: string;
  @IsOptional() @IsISO8601({ strict: true }) secretExpiresAt?: string;
  // Set a new RG scope, or null/'' to clear back to subscription-wide (@IsOptional skips null; '' clears in-service).
  @IsOptional() @ValidateIf((o: UpdateMtAccountDto) => o.scopeRg !== '' && o.scopeRg !== null) @Matches(RG_NAME, { message: 'scopeRg must be a valid Azure resource-group name' }) scopeRg?: string | null;
}

/** Toggle one capability's admin intent. The capability key is a path param (validated in the service against the
 *  toggleable set → 400 on an unknown/non-toggleable key); the body carries only the boolean. */
class SetCapabilityIntentDto {
  @IsBoolean() intent!: boolean;
}

/**
 * Org-scoped accounts API (the multi-tenant accounts cut-over). Every route is org-BOUND (OrgContextGuard sets
 * the active org); reads need org membership, writes need org-admin (OrgRolesGuard). All access is physically
 * isolated to the caller's org via the repo. Coexists with the single-tenant `/accounts` until cut-over (§9.1).
 */
@Controller('mt/accounts')
@UseGuards(OrgContextGuard, OrgRolesGuard)
export class MtAccountsController {
  constructor(private readonly accounts: MtAccountsService) {}

  @Get()
  list(@CurrentOrg() ctx: OrgContext): Promise<SafeMtAccount[]> {
    return this.accounts.list(ctx);
  }

  @Get(':id')
  get(@CurrentOrg() ctx: OrgContext, @Param('id') id: string): Promise<SafeMtAccount> {
    return this.accounts.get(ctx, id);
  }

  /** The unified per-account capability status (intent ∧ real grant). Read: any org member (mirrors GET :id). */
  @Get(':id/capabilities')
  capabilities(@CurrentOrg() ctx: OrgContext, @Param('id') id: string): Promise<CapabilityStatusV1[]> {
    return this.accounts.capabilities(ctx, id);
  }

  /** Toggle ONE capability's admin intent. State-changing + cookie-auth ⇒ CSRF-protected globally; org-admin only
   *  (UI hiding is not authorization — §5.2). A non-toggleable/unknown key → 400; a cross-org id → 404. Audited. */
  @Patch(':id/capabilities/:key')
  @OrgRoles('org-admin')
  setCapabilityIntent(
    @CurrentOrg() ctx: OrgContext,
    @Param('id') id: string,
    @Param('key') key: string,
    @Body() dto: SetCapabilityIntentDto,
  ): Promise<CapabilityStatusV1[]> {
    return this.accounts.setCapabilityIntent(ctx, id, key, dto.intent);
  }

  @Post()
  @OrgRoles('org-admin')
  create(@CurrentOrg() ctx: OrgContext, @Body() dto: CreateMtAccountDto): Promise<SafeMtAccount> {
    return this.accounts.create(ctx, dto);
  }

  /**
   * In-place EDIT / credential ROTATION (the Manage screen's fix path). State-changing + cookie-auth ⇒ CSRF-protected
   * by the global middleware; org-admin only. A new secret/cert replaces the vaulted credential; auth-relevant edits
   * reset the probe markers to `unchecked` (honest — re-verify sign-in after fixing). READ-ONLY on Azure (no probe here).
   */
  @Patch(':id')
  @OrgRoles('org-admin')
  update(@CurrentOrg() ctx: OrgContext, @Param('id') id: string, @Body() dto: UpdateMtAccountDto): Promise<SafeMtAccount> {
    return this.accounts.update(ctx, id, dto);
  }

  @Delete(':id')
  @OrgRoles('org-admin')
  @HttpCode(HttpStatus.NO_CONTENT)
  remove(@CurrentOrg() ctx: OrgContext, @Param('id') id: string): Promise<void> {
    // 204 stays the contract: the number of box records removed is written to the audit row rather than widening
    // this response — no client has to change for the cascade to be recorded.
    return this.accounts.remove(ctx, id).then(() => undefined);
  }

  /**
   * Re-probe the account's credential health (the legacy `POST /accounts/:id/recheck` twin). State-changing (writes
   * the health markers) + cookie-auth ⇒ CSRF-protected by the global middleware; org-admin only (matches the legacy
   * admin gate + the create/delete gate here). READ-ONLY on Azure (a token mint probe — no VM, no spend).
   */
  @Post(':id/recheck')
  @OrgRoles('org-admin')
  @HttpCode(HttpStatus.OK) // a recheck re-probes + returns the EXISTING account's updated state — 200, not 201 Created
  recheck(@CurrentOrg() ctx: OrgContext, @Param('id') id: string): Promise<SafeMtAccount> {
    return this.accounts.recheck(ctx, id);
  }

  /**
   * Acknowledge "cost unavailable on this subscription type" (design PERMISSIONS-AT-CONNECT §4).
   * UNAUTHORIZED-only (400 otherwise — a grantable forbidden is never acknowledgeable); suppresses ONLY the
   * health escalation (the classifier recomputes) — verify/permissions evidence stays truthful. State-changing
   * + cookie-auth ⇒ CSRF-protected; org-admin; audited; cross-org → 404 (repo scoping), no side effect.
   */
  @Post(':id/cost-ack')
  @OrgRoles('org-admin')
  @HttpCode(HttpStatus.OK)
  ackCost(@CurrentOrg() ctx: OrgContext, @Param('id') id: string): Promise<SafeMtAccount> {
    return this.accounts.setCostAck(ctx, id, true);
  }

  /**
   * Record/clear an operator-DECLARED grant (design D5R/D6R — Network Contributor / Monitoring Reader are not
   * live-provable; every surface renders the declaration as "declared", never a verified ✓). org-admin, CSRF,
   * audited, cross-org → 404, 400 on an unknown role key.
   */
  @Post(':id/declared-grant/:roleKey')
  @OrgRoles('org-admin')
  @HttpCode(HttpStatus.OK)
  declareGrant(@CurrentOrg() ctx: OrgContext, @Param('id') id: string, @Param('roleKey') roleKey: string): Promise<SafeMtAccount> {
    if (roleKey !== 'network-contributor' && roleKey !== 'monitoring-reader')
      throw new BadRequestException('unknown role key');
    return this.accounts.declareGrant(ctx, id, roleKey, true);
  }

  @Delete(':id/declared-grant/:roleKey')
  @OrgRoles('org-admin')
  @HttpCode(HttpStatus.OK)
  clearDeclaredGrant(@CurrentOrg() ctx: OrgContext, @Param('id') id: string, @Param('roleKey') roleKey: string): Promise<SafeMtAccount> {
    if (roleKey !== 'network-contributor' && roleKey !== 'monitoring-reader')
      throw new BadRequestException('unknown role key');
    return this.accounts.declareGrant(ctx, id, roleKey, false);
  }

  /** Clear the acknowledgment — the attention state returns while the condition persists. */
  @Delete(':id/cost-ack')
  @OrgRoles('org-admin')
  @HttpCode(HttpStatus.OK)
  clearCostAck(@CurrentOrg() ctx: OrgContext, @Param('id') id: string): Promise<SafeMtAccount> {
    return this.accounts.setCostAck(ctx, id, false);
  }

  /**
   * The AUTO-POPULATED resource groups for the Manage-screen picker — the RGs that hold this account's managed boxes,
   * derived from the vaulted SP's own VM inventory (POST-grant: pre-grant the SP has no role, and the host `az` is never
   * used). READ-ONLY on Azure (a listAll snapshot — no VM, no spend). org-admin (uses the privileged credential); a SP
   * that lacks read folds into a safe `reason`, never a leak.
   */
  @Get(':id/resource-groups')
  @OrgRoles('org-admin')
  resourceGroups(@CurrentOrg() ctx: OrgContext, @Param('id') id: string): Promise<AccountResourceGroups> {
    return this.accounts.listResourceGroups(ctx, id);
  }
}
