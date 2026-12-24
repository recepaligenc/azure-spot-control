import { Controller, Get, UseGuards, Module } from '@nestjs/common';
import { OrgContextGuard } from '../org-context.guard';
import { OrgRoles, OrgRolesGuard } from '../org-roles.guard';
import { CurrentOrg } from '../current-org.decorator';
import type { OrgContext } from '../org.service';
import { OrgModule } from '../org.module';
import { MongoAuditRepo } from '../repos/audit.repo';
import { MtAuditService, type AuditView } from './mt-audit.service';

/** Org-scoped audit feed — OVERSIGHT roles (admin/auditor), like the single-tenant global audit gate. */
@Controller('mt/audit')
@UseGuards(OrgContextGuard, OrgRolesGuard)
export class MtAuditController {
  constructor(private readonly audit: MtAuditService) {}

  @Get()
  @OrgRoles('org-admin', 'auditor')
  list(@CurrentOrg() ctx: OrgContext): Promise<AuditView[]> {
    return this.audit.list(ctx);
  }
}

@Module({
  imports: [OrgModule],
  controllers: [MtAuditController],
  providers: [MtAuditService, MongoAuditRepo],
  exports: [MtAuditService],
})
export class MtAuditModule {}
