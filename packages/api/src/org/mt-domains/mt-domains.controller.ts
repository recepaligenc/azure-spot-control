import { Body, Controller, Delete, Get, Headers, HttpCode, HttpStatus, Param, Post, UseGuards } from '@nestjs/common';
import { IsString, Matches, MaxLength, MinLength } from 'class-validator';
import { randomBytes } from 'node:crypto';
import { OrgContextGuard } from '../org-context.guard';
import { OrgRoles, OrgRolesGuard } from '../org-roles.guard';
import { CurrentOrg } from '../current-org.decorator';
import type { OrgContext } from '../org.service';
import { MtDomainsService } from './mt-domains.service';
import type {
  MtDomainV1, DomainChallengeV1, BoxMappingV1, DnsCredentialInstructionV1, DomainCapabilitiesV1,
} from '../../../../contracts/src/m8-domains';

// A registrable-domain-ish input grammar (the SERVER canonicalizes + fully validates in the service, §5.1 — this is
// just the cheap boundary reject of obviously-bad shapes).
class RegisterDomainDto {
  @IsString() @MinLength(3) @MaxLength(255) @Matches(/^[A-Za-z0-9.-]+\.?$/, { message: 'invalid domain' }) domain!: string;
  @IsString() @MinLength(1) @MaxLength(64) accountId!: string;
}
class BindDto {
  @IsString() @MinLength(1) @MaxLength(64) accountId!: string;
}
class MapBoxDto {
  @IsString() @MinLength(1) @MaxLength(63) @Matches(/^[A-Za-z0-9-]+$/, { message: 'sub must be a single LDH label' }) sub!: string;
  @IsString() @MinLength(1) @MaxLength(256) @Matches(/^[A-Za-z0-9._\-/]+$/, { message: 'invalid boxAzureId' }) boxAzureId!: string;
}

/**
 * Org-scoped custom-domain management — all under `/v1/mt/domains`, behind `SessionAuthGuard + OrgContextGuard +
 * OrgRolesGuard`. Reads = any org member; every MUTATION is org-admin (a domain claim mints routing authority) except
 * box mapping which is org-admin OR operator (a day-2 box add). RBAC is re-checked at the service too (never UI-only —
 * §5.2). Every mutating route audits (in the service). A cross-org `:id` resolves to 404 (the resolver only ever builds
 * THIS org's collection — IDOR closed, §5).
 *
 * SAFE SLICE: all of these are metadata/registry writes + the desired-state computation + the event emit + the scoped-
 * cred INSTRUCTION (no secret). The LIVE customer-DNS change / real cert issuance / data-plane apply are GATE-D ports
 * the service never invokes on this path (design §8).
 */
@Controller('v1/mt/domains')
@UseGuards(OrgContextGuard, OrgRolesGuard)
export class MtDomainsController {
  constructor(private readonly domains: MtDomainsService) {}

  @Get()
  list(@CurrentOrg() ctx: OrgContext): Promise<MtDomainV1[]> {
    return this.domains.list(ctx);
  }

  /** UI-F-015: any org member — it says only whether this installation can verify a domain (no org data). */
  @Get('capabilities')
  capabilities(): DomainCapabilitiesV1 {
    return this.domains.capabilities();
  }

  @Post()
  @OrgRoles('org-admin')
  register(@CurrentOrg() ctx: OrgContext, @Body() dto: RegisterDomainDto): Promise<MtDomainV1> {
    return this.domains.register(ctx, dto);
  }

  @Post(':id/challenge')
  @OrgRoles('org-admin')
  @HttpCode(HttpStatus.OK)
  challenge(@CurrentOrg() ctx: OrgContext, @Param('id') id: string): Promise<DomainChallengeV1> {
    return this.domains.issueChallenge(ctx, id);
  }

  @Post(':id/verify')
  @OrgRoles('org-admin')
  @HttpCode(HttpStatus.OK)
  verify(
    @CurrentOrg() ctx: OrgContext,
    @Param('id') id: string,
    @Headers('x-correlation-id') correlationId?: string,
  ): Promise<MtDomainV1> {
    return this.domains.verify(ctx, id, correlationId || 'c' + randomBytes(8).toString('hex'));
  }

  @Post(':id/bind')
  @OrgRoles('org-admin')
  @HttpCode(HttpStatus.OK)
  bind(@CurrentOrg() ctx: OrgContext, @Param('id') id: string, @Body() dto: BindDto): Promise<MtDomainV1> {
    return this.domains.bind(ctx, id, dto.accountId);
  }

  @Post(':id/boxes')
  @OrgRoles('org-admin', 'operator')
  mapBox(@CurrentOrg() ctx: OrgContext, @Param('id') id: string, @Body() dto: MapBoxDto): Promise<BoxMappingV1> {
    return this.domains.mapBox(ctx, id, dto);
  }

  @Delete(':id/boxes/:host')
  @OrgRoles('org-admin', 'operator')
  @HttpCode(HttpStatus.NO_CONTENT)
  unmapBox(@CurrentOrg() ctx: OrgContext, @Param('id') id: string, @Param('host') host: string): Promise<void> {
    return this.domains.unmapBox(ctx, id, host);
  }

  @Get(':id/dns-credential')
  @OrgRoles('org-admin')
  dnsCredential(@CurrentOrg() ctx: OrgContext, @Param('id') id: string): Promise<DnsCredentialInstructionV1> {
    return this.domains.dnsCredential(ctx, id);
  }

  @Delete(':id')
  @OrgRoles('org-admin')
  @HttpCode(HttpStatus.NO_CONTENT)
  release(@CurrentOrg() ctx: OrgContext, @Param('id') id: string): Promise<void> {
    return this.domains.release(ctx, id);
  }
}
