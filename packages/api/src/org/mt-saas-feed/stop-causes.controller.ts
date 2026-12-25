import { BadRequestException, Controller, Get, NotFoundException, Param, Query, UseGuards } from '@nestjs/common';
import type { StopCausePage, StopCauseSummary } from '@idlezero/contracts';
import { CurrentOrg } from '../current-org.decorator';
import { OrgContextGuard } from '../org-context.guard';
import type { OrgContext } from '../org.service';
import { StopCauseReadStore } from '../../mt-events/stop-runtime/read-store';
import { StopRuntimeMode } from '../../mt-events/stop-runtime/runtime-mode';
import { MongoVmsRepo } from '../repos/vms.repo';
import { canonicalStopResource } from '../../mt-events/stop-runtime/evidence-store';

@Controller('mt/stop-causes')
@UseGuards(OrgContextGuard)
export class StopCausesController {
  constructor(private readonly reads: StopCauseReadStore, private readonly mode: StopRuntimeMode, private readonly vms: MongoVmsRepo) {}

  @Get('vm/:id')
  async vmSummary(@CurrentOrg() ctx: OrgContext, @Param('id') id: string, @Query() query: Record<string, unknown>): Promise<StopCauseSummary | { provenance: 'legacy' }> {
    if (!/^[a-z0-9_.:-]{1,256}$/i.test(id) || Object.keys(query).length) throw new BadRequestException('Invalid VM stop summary query');
    const vm = await this.vms.get(ctx, id);
    if (!vm) throw new NotFoundException('VM not found');
    if (!this.mode.enabled || !vm.azureId.toLowerCase().startsWith('/subscriptions/')) return { provenance: 'legacy' };
    const to = new Date();
    return this.reads.summary(ctx, new Date(to.getTime() - 30 * 86400000), to,
      { accountId: vm.accountId, resourceId: canonicalStopResource(vm.azureId), vmId: vm.vmId ?? null });
  }

  @Get(':groupId')
  page(@CurrentOrg() ctx: OrgContext, @Param('groupId') groupId: string,
    @Query() query: Record<string, unknown>): Promise<StopCausePage> {
    if (!/^[a-f0-9]{64}$/.test(groupId) || Object.keys(query).some(k => !['take', 'publicationId', 'afterOrdinal'].includes(k))) {
      throw new BadRequestException('Invalid stop page query');
    }
    const integer = (value: unknown, fallback: number) => {
      if (value === undefined) return fallback;
      if (typeof value !== 'string' || !/^\d{1,16}$/.test(value) || !Number.isSafeInteger(Number(value))) {
        throw new BadRequestException('Invalid stop page integer');
      }
      return Number(value);
    };
    const take = integer(query.take, 50), afterOrdinal = integer(query.afterOrdinal, 0);
    if (take < 1 || take > 100 || (query.afterOrdinal !== undefined && query.publicationId === undefined) ||
      (query.publicationId !== undefined && (typeof query.publicationId !== 'string' || !/^[a-f0-9]{64}$/.test(query.publicationId)))) {
      throw new BadRequestException('Invalid stop page cursor or size');
    }
    return this.reads.page(ctx, groupId, take, query.publicationId
      ? { publicationId: query.publicationId as string, afterOrdinal } : undefined);
  }
}
