import { handOverVerdict } from './create-attempt';
import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import type { CreateAttemptCompletionV1, CompleteLandedAttemptResultV1 } from '@idlezero/contracts';
import { MongoService } from '../../mongo/mongo.service';
import { BillingAdmissionService } from '../../billing/billing-admission.service';
import { OrgStore } from '../org-store';
import type { OrgContext } from '../org.service';
import { MongoAuditRepo } from '../repos/audit.repo';
import type { CreateProgress, KeptDiskHoldDoc } from './box-template.types';
import { KeptDiskReservation } from './kept-disk-reservation.service';
import { LandedCreateVerifier } from './landed-create-verifier';
import { landedCompletionRevision } from './landed-completion-revision';

@Injectable()
export class LandedCreateClosureService {
  constructor(private readonly store: OrgStore, private readonly mongo: MongoService,
    private readonly reservation: KeptDiskReservation, private readonly admissions: BillingAdmissionService,
    private readonly audit: MongoAuditRepo, private readonly verifier: LandedCreateVerifier) {}
  async complete(ctx: OrgContext, requestId: string, expectedRevision: string, kind: CreateAttemptCompletionV1['kind'], reason?: string): Promise<CompleteLandedAttemptResultV1> {
    if (ctx.role !== 'org-admin') throw new ForbiddenException('Organization administrator required');
    if (!/^[a-f0-9]{64}$/.test(expectedRevision) || !['technical-verified', 'operator-attested'].includes(kind)
        || (kind === 'operator-attested' && (typeof reason !== 'string' || !reason.trim() || reason.length > 1000))) throw new BadRequestException('Invalid completion confirmation');
    const vms = this.store.for(ctx.orgId).collection('vms');
    const row = await vms.findOne({ createRequestId: requestId } as never) as Record<string, unknown> | null;
    if (!row || (row.orgId !== undefined && row.orgId !== ctx.orgId)) throw new NotFoundException('No such create attempt');
    const prior = row.createCompletion as (CreateAttemptCompletionV1 & { confirmedRevision: string }) | undefined;
    if (prior) {
      if (prior.confirmedRevision !== expectedRevision || prior.kind !== kind || prior.reason !== (kind === 'operator-attested' ? reason!.trim() : undefined)) throw new ConflictException('Attempt was completed with a different confirmation');
      return { completed: true, already: true, boxId: String(row._id), completion: prior };
    }
    if (row.createState !== 'landed-incomplete' || typeof row.azureId !== 'string' || row.azureId.startsWith('pending:') || row.deleting
        || !row.createProgress || typeof row.payloadHash !== 'string') throw new ConflictException('Only an existing incomplete landed attempt can be completed');
    if (landedCompletionRevision(row) !== expectedRevision) throw new ConflictException('Attempt changed; review its current identity and unconfirmed parts');
    const observed = kind === 'technical-verified' ? await this.verifier.verify(ctx, row) : null;
    const progress = row.createProgress as CreateProgress;
    if (observed && !handOverVerdict({ ...progress, verified: observed }).complete) throw new ConflictException('Fresh verification did not cover every requested resource');
    const completion: CreateAttemptCompletionV1 & { confirmedRevision: string } = {
      kind, at: new Date().toISOString(), actorUserId: ctx.userId, confirmedRevision: expectedRevision,
      ...(kind === 'operator-attested' ? { reason: reason!.trim(), acceptedUnverified: row.createLeftovers as CreateAttemptCompletionV1['acceptedUnverified'] } : {}),
    };
    await this.store.ensureProvisioned(ctx.orgId); await this.admissions.prepare(ctx.orgId);
    return this.mongo.withTransaction(async session => {
      const now = await vms.findOne({ _id: row._id } as never, { session }) as Record<string, unknown> | null;
      const existing = now?.createCompletion as typeof completion | undefined;
      if (existing?.confirmedRevision === expectedRevision && existing.kind === kind && existing.reason === completion.reason) {
        return { completed: true as const, already: true, boxId: String(row._id), completion: existing };
      }
      const changed = await vms.updateOne({ _id: row._id, createState: 'landed-incomplete', $expr: { $eq: ['$$ROOT', { $literal: row }] } } as never,
        { $set: { createState: null, createLeftovers: [], createCompletion: completion,
          ...(observed ? { createProgress: { ...progress, verified: observed } } : {}) } }, { session });
      if (changed.modifiedCount !== 1) throw new ConflictException('Attempt changed during completion; review it again');
      // The original reservation holder may differ from the discovered landed row id.
      const holder = progress.binding?.attemptId ?? (typeof row.createId === 'string' ? row.createId : String(row._id));
      const holds = this.store.for(ctx.orgId).collection<KeptDiskHoldDoc>('kept_disk_holds');
      const candidates = await holds.find({ accountId: row.accountId, purpose: 'create', holder } as never, { session }).limit(2).toArray();
      if (candidates.length > 1) throw new ConflictException('Multiple disk holds require operator investigation');
      const hold = candidates[0];
      if (row.createHoldId && !hold && await holds.findOne({ _id: row.createHoldId } as never, { session })) throw new ConflictException('Disk hold belongs to another attempt');
      if (hold) {
        const requested = progress.requested.dataDisk;
        if (hold.orgId !== ctx.orgId || requested.kind !== 'kept' || hold.diskIdLower !== requested.diskId.toLowerCase() || hold.instanceId !== requested.instanceId
            || (hold.targetVm && hold.targetVm.toLowerCase() !== String(row.azureId).toLowerCase())
            || (row.createHoldId && row.createHoldId !== hold._id)) throw new ConflictException('Disk hold does not match this attempt');
        const from = row.fromTemplate as { templateId: string; versionId: string } | undefined;
        if ((from && (hold.templateRef?.templateId !== from.templateId || hold.templateRef?.versionId !== from.versionId))
            || (!from && hold.templateRef)) throw new ConflictException('Template reference does not match this attempt');
        await this.reservation.settleCreateVerified(ctx, hold._id, String(row._id), session, { rowId: holder, accountId: String(row.accountId) });
      } else if (progress.requested.dataDisk.kind === 'kept' && row.fromTemplate) {
        const templateId = (row.fromTemplate as { templateId?: string }).templateId;
        const template = templateId ? await this.store.for(ctx.orgId).collection('box_templates').findOne({ _id: templateId } as never, { session }) : null;
        const reference = template?.reference as { state?: string; consumedBy?: string } | undefined;
        if (template && (reference?.state !== 'consumed' || reference.consumedBy !== row._id)) throw new ConflictException('Reserved template reference has no matching hold');
      }
      await this.admissions.discovered(ctx.orgId, String(row.azureId), holder, session);
      await this.audit.append(ctx, { actorUserId: ctx.userId, action: 'create-attempt-completed', providerEventId: `create-attempt-completed:${requestId}`,
        detail: kind === 'technical-verified' ? `Fresh identity-bound Azure verification completed attempt ${requestId}`
          : `Operator attestation completed attempt ${requestId}; not Azure technical proof. Reason: ${reason!.trim()}` }, session);
      return { completed: true as const, already: false, boxId: String(row._id), completion };
    });
  }
}
