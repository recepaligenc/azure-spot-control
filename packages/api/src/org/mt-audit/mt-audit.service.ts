import { stopCauseProvenance, type StopCauseProvenance } from '../../../../contracts/src';
import { Injectable } from '@nestjs/common';
import { MongoAuditRepo, type AuditDoc } from '../repos/audit.repo';
import type { OrgContext } from '../org.service';

export interface AuditView {
  stopCause?: StopCauseProvenance;
  id: string;
  actorUserId: string;
  action: string;
  detail?: string;
  vmAzureId?: string;
  createdAt: Date;
}
const toView = (a: AuditDoc): AuditView => ({ id: a._id, actorUserId: a.actorUserId, action: a.action, detail: a.detail, vmAzureId: a.vmAzureId, createdAt: a.createdAt, ...(stopCauseProvenance(a) ? { stopCause: stopCauseProvenance(a) } : {}) });

/**
 * Org-scoped audit log (the audit cut-over). Reads are bound to the caller's org collection; `append` is the
 * write path other org-scoped services use (every mutation writes a secret-free audit row, scoped to the org).
 */
@Injectable()
export class MtAuditService {
  constructor(private readonly repo: MongoAuditRepo) {}

  async list(ctx: OrgContext): Promise<AuditView[]> {
    return (await this.repo.list(ctx)).map(toView);
  }

  /** Append a secret-free audit row in the caller's org (used by the org-scoped mutating services). */
  async append(ctx: OrgContext, entry: { actorUserId: string; action: string; detail?: string; vmAzureId?: string }): Promise<void> {
    await this.repo.append(ctx, entry);
  }
}
