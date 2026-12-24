import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { BoxOperationV1, DataDiskChoiceV1 } from '@spot/contracts';
import type { AccountRef } from '../../azure/azure-credential';
import { AzureDeleteOps, rgAndName } from '../../azure/azure-delete-ops.service';
import { isAppDataDisk, provenCreatedByApp } from '../../azure/creation-provenance';
import { tagHoldsExactly } from '../../azure/spot-org-gate';
import { TAG } from '../../azure/vm-tags';
import { MtAzureCredentialFactory } from '../mt-reconcile/mt-azure-credential.factory';
import type { OrgContext } from '../org.service';
import { MongoAccountsRepo, type AccountDoc } from '../repos/accounts.repo';
import { MongoAuditRepo } from '../repos/audit.repo';
import { MongoBoxOperationsRepo, type BoxOpDoc, type BoxOpStepDoc } from '../repos/box-operations.repo';
import type { VmDoc } from '../repos/vms.repo';
import { trustedScopeFromContext } from '../trusted-org-scope';
import { BoxActivityRegistry } from './box-activity-registry';
import { BoxDeleteExecutor, toBoxOperationV1 } from './box-delete.executor';

/**
 * BOX OPERATIONS — accept, resume, cancel and acknowledge a journaled delete, and list them for the "Box operations"
 * card (LIFE-1 Part 2 A3/A5, design/BOX-LIFECYCLE-PLAN.md). Every entry point holds the in-process registry for the box
 * for its whole duration, and every change to an operation goes through a new attempt token, so two of these never
 * run on one box at once and a replaced attempt cannot overwrite a newer one.
 */

/** The VM's create id as the box row knows it: recorded, or the reservation id a confirmed create row was born with. */
export function createIdOf(vm: Pick<VmDoc, '_id' | 'createId'>): string | null {
  if (vm.createId) return vm.createId;
  // a row the worker discovered is keyed by the ARM id; only a create reservation's own id is a create id
  return vm._id.startsWith('/subscriptions/') ? null : vm._id;
}

const UNRESOLVED = new Set(['planned', 'sending', 'sent', 'unknown']);

/**
 * Eligibility, applied INSIDE the claim's conditional update (review W4A-B2), so a decision made on an earlier read
 * can never act on an operation that has since finished.
 */
const RESUMABLE = { open: true, state: { $in: ['running', 'unknown', 'partial-failed'] } };
const CANCELLABLE = { open: true, state: { $in: ['running', 'unknown'] } };
const ACKNOWLEDGEABLE = { state: 'partial-failed', acknowledged: false };

/** Cancel only while nothing may have reached Azure: no inventory yet, or the VM step planned / unknown-without-send. */
function cancellable(op: BoxOpDoc): boolean {
  const vm = op.steps[0];
  return op.open && (!op.inventoried || vm?.status === 'planned' || (vm?.status === 'unknown' && !vm.uncertainSince));
}

@Injectable()
export class BoxOperationsService {
  constructor(
    private readonly ops: MongoBoxOperationsRepo,
    private readonly executor: BoxDeleteExecutor,
    private readonly registry: BoxActivityRegistry,
    private readonly azure: AzureDeleteOps,
    private readonly accounts: MongoAccountsRepo,
    private readonly creds: MtAzureCredentialFactory,
    private readonly audit: MongoAuditRepo,
  ) {}

  /** Run `work` holding the box's delete registration; refused while any other action runs on the box. */
  async withDelete<T>(boxId: string, work: () => Promise<T>): Promise<T> {
    if (!this.registry.tryBeginDelete(boxId)) {
      throw new ConflictException('another action is running on this box — try again when it has finished');
    }
    try {
      return await work();
    } finally {
      this.registry.endDelete(boxId);
    }
  }

  findOpenForBox(ctx: OrgContext, boxId: string): Promise<BoxOpDoc | null> {
    return this.ops.findOpenByBox(ctx, boxId);
  }

  /**
   * Accept and run a NEW delete (B1 guards that need the live VM, then A3 acceptance, then the executor). The caller
   * holds `withDelete` for this box and has already run the org/ownership re-gate and the lock preflight.
   */
  async acceptAndRun(ctx: OrgContext, args: {
    acct: AccountDoc; account: AccountRef; vm: VmDoc; nonce: string; dataDisks: DataDiskChoiceV1 | null;
    /** REQ-BOX-TEMPLATE: the template saved from this box — checked INSIDE the acceptance transaction (save-before-accept). */
    templateReceipt?: { templateId: string } | null;
    /** REQ-BOX-TEMPLATE F1-01: the exact data disks the dialog showed; the choice applies only to these identities. */
    dataDiskIds?: Array<{ id: string; instanceId: string }> | null;
  }): Promise<BoxOperationV1> {
    const { acct, account, vm, nonce, dataDisks } = args;
    const dataDiskIds = args.dataDiskIds ? args.dataDiskIds.map((d) => ({ id: d.id.toLowerCase(), instanceId: d.instanceId })) : null;
    // `delete` is destructive, so it is only accepted when it names WHICH disks it applies to (F1-01): a disk that attached after
    // the person confirmed must never inherit a delete they never saw. `keep` deletes nothing and stays valid without a list.
    if (dataDisks === 'delete' && !dataDiskIds) {
      throw new BadRequestException('deleting data disks must name the disks you were shown (dataDiskIds) — reload the delete dialog');
    }
    const live = await this.azure.readVm(account, vm.azureId);
    const vmSeenAt = new Date(); // the LATEST moment that read could have happened (see MongoVmsRepo.recordInstanceId)
    if (!live) throw new NotFoundException('the VM is no longer in Azure — refresh the box list');
    const createId = createIdOf(vm);
    if (!createId || !tagHoldsExactly(live.tags, TAG.spotCreateId, createId) || !provenCreatedByApp(live.tags, nonce, createId).createdByApp) {
      throw new ConflictException('this box was not created by the app, so the app does not delete it — delete it in Azure if you want it gone');
    }
    if (!live.vmId) throw new ConflictException('Azure did not report this VM\'s instance id, so the delete cannot be tracked safely — try again');
    // the delete's own scope, recorded below as the operation's: the SAME rule and inputs the executor and the dialog use
    const scope = { subscriptionId: acct.subscriptionId, rg: acct.scopeRg ?? vm.resourceGroup };
    if (!dataDisks && (await this.hasAppDataDisks(account, live.dataDisks.map((d) => d.id), nonce, scope))) {
      throw new BadRequestException('choose what happens to the data disks first: delete them, or keep them for later use');
    }
    // a choice that names a disk this box does not have is refused before anything is recorded or fenced (nothing was shown that
    // could have produced it): the dialog is stale or the request is not the dialog's
    if (dataDiskIds) {
      const onBox = new Set(live.dataDisks.map((d) => d.id.toLowerCase()));
      const stranger = dataDiskIds.find((d) => !onBox.has(d.id));
      if (stranger) throw new BadRequestException('the data disks you chose are not all attached to this box any more — reload the delete dialog');
    }
    const now = new Date();
    const op: BoxOpDoc = {
      _id: `op_${randomUUID()}`, orgId: ctx.orgId, kind: 'delete', boxId: vm._id, boxName: vm.name, createId,
      vmAzureId: vm.azureId, vmId: live.vmId, createdOsDiskId: vm.createdOsDiskId ?? null,
      accountId: acct._id, subscriptionId: scope.subscriptionId, scopeRg: scope.rg,
      actorUserId: ctx.userId, choices: { dataDisks, ...(dataDiskIds ? { dataDiskIds } : {}) }, state: 'running', open: true, inventoried: false,
      acknowledged: false, seenAt: null, autoRetry: { count: 0, nextAt: null, stoppedReason: null },
      owner: this.newOwner(), steps: [], createdAt: now, updatedAt: now, rev: 0,
    };
    await this.ops.accept(ctx, op, vmSeenAt, args.templateReceipt ?? undefined);
    await this.audit.append(ctx, {
      actorUserId: ctx.userId, action: 'delete', vmAzureId: vm.azureId,
      detail: `requested: delete (operation ${op._id}; data disks: ${dataDisks ?? 'none to choose'})`,
    });
    const done = await this.executor.run(ctx, op, account, { orgNonce: nonce });
    return toBoxOperationV1(done, false);
  }

  /**
   * Does this box have a data disk the delete would act on? `isAppDataDisk` — the one rule the executor applies and the
   * dialog shows (review W6-G2: this preflight used provenance alone, so a disk outside the scope demanded a choice the
   * dialog never offered).
   */
  private async hasAppDataDisks(account: AccountRef, ids: string[], nonce: string, scope: { subscriptionId: string; rg: string }): Promise<boolean> {
    for (const id of ids) {
      const d = await this.azure.readResource(account, 'disk', id);
      if (d && isAppDataDisk(d.tags, d.id || id, nonce, scope)) return true;
    }
    return false;
  }

  /** Resume (A5): a new attempt over the recorded choices and steps. Never for a finished or failed operation. */
  async resume(ctx: OrgContext, id: string): Promise<BoxOperationV1> {
    const op = await this.mustGet(ctx, id);
    if (!op.open || op.state === 'failed' || op.state === 'completed') {
      throw new ConflictException('this delete has finished — there is nothing to resume');
    }
    return this.withDelete(op.boxId, async () => {
      const claimed = await this.ops.claim(ctx, op._id, op.owner.attempt, this.newOwner(), RESUMABLE);
      if (!claimed) throw new ConflictException('this delete has finished or another attempt took it over — refresh to see where it stands');
      const { account, nonce } = await this.accountFor(ctx, claimed);
      const done = await this.executor.run(ctx, claimed, account, { orgNonce: nonce });
      return toBoxOperationV1(done, false);
    });
  }

  /**
   * Cancel (A5): only while nothing may have reached Azure — the VM step planned, or unknown without an uncertain
   * DELETE — and a fresh read shows the same VM, not being deleted. Otherwise Resume is the way out.
   */
  async cancel(ctx: OrgContext, id: string): Promise<BoxOperationV1> {
    const first = await this.mustGet(ctx, id);
    if (!first.open || first.state === 'failed' || first.state === 'completed') {
      throw new ConflictException('this delete has finished — there is nothing to cancel');
    }
    return this.withDelete(first.boxId, async () => {
      const op = await this.mustGet(ctx, id);
      const notCancellable = 'Azure may already be deleting this VM, so the delete cannot be cancelled — use Resume to finish it';
      if (!cancellable(op)) throw new ConflictException(notCancellable);
      const { account } = await this.accountFor(ctx, op);
      const live = await this.azure.readVm(account, op.vmAzureId);
      if (!live || live.vmId !== op.vmId || (live.provisioningState ?? '').toLowerCase() === 'deleting') {
        throw new ConflictException('the VM is no longer as this delete found it — use Resume to settle what happened');
      }
      const claimed = await this.ops.claim(ctx, op._id, op.owner.attempt, this.newOwner(), CANCELLABLE);
      if (!claimed) throw new ConflictException('this delete has finished or another attempt took it over — refresh to see where it stands');
      if (!cancellable(claimed)) throw new ConflictException(notCancellable);
      const { name } = rgAndName(op.vmAzureId);
      const cancelledVm: BoxOpStepDoc = {
        ...(claimed.steps[0] ?? {
          kind: 'vm', name, resourceId: op.vmAzureId, decision: 'delete', identity: null, category: null, lastMaterial: null,
          uncertainSince: null, notBefore: null, monthlyCost: null, dependsOn: null,
        }),
        status: 'failed', reason: 'cancelled by you — nothing was deleted',
      } as BoxOpStepDoc;
      const steps = [cancelledVm, ...claimed.steps.slice(1).map((s) => (UNRESOLVED.has(s.status) ? { ...s, status: 'not-run' as const } : s))];
      // closed AND unfenced in one transaction (review W4A-B1): a crash between two writes stranded the box
      await this.ops.closeFailed(ctx, claimed, claimed.owner.attempt, { steps });
      await this.audit.append(ctx, { actorUserId: ctx.userId, action: 'delete-cancelled', vmAzureId: op.vmAzureId, detail: `operation ${op._id} cancelled before anything was deleted` });
      return toBoxOperationV1({ ...claimed, steps, state: 'failed', open: false }, false);
    });
  }

  /**
   * Acknowledge (A5): the owner accepts the listed Azure leftovers of a partly failed delete. Only once the app's own
   * records are settled; the app then stops offering to clean those leftovers up.
   */
  async acknowledge(ctx: OrgContext, id: string): Promise<BoxOperationV1> {
    const first = await this.mustGet(ctx, id);
    this.assertAcknowledgeable(first);
    return this.withDelete(first.boxId, async () => {
      const claimed = await this.ops.claim(ctx, id, first.owner.attempt, this.newOwner(), ACKNOWLEDGEABLE);
      if (!claimed) throw new ConflictException('this delete is no longer waiting for acknowledgement, or another attempt took it over — refresh');
      this.assertAcknowledgeable(claimed);
      await this.ops.write(ctx, id, claimed.owner.attempt, { acknowledged: true, open: false });
      const left = claimed.steps.filter((s) => s.status === 'failed').map((s) => `${s.kind} ${s.name}`).join(', ');
      await this.audit.append(ctx, { actorUserId: ctx.userId, action: 'delete-acknowledged', vmAzureId: claimed.vmAzureId, detail: `operation ${id}: leftovers accepted by the owner: ${left || 'none'}` });
      return toBoxOperationV1({ ...claimed, acknowledged: true, open: false }, false);
    });
  }

  private assertAcknowledgeable(op: BoxOpDoc): void {
    if (op.state !== 'partial-failed' || op.acknowledged) {
      throw new ConflictException('only a partly failed delete can be acknowledged');
    }
    if (!op.steps.filter((s) => s.decision === 'store').every((s) => s.status === 'done' || s.status === 'skipped')) {
      throw new ConflictException('the app has not finished updating its own records for this delete — use Resume first');
    }
  }

  async list(ctx: OrgContext): Promise<BoxOperationV1[]> {
    return (await this.ops.listForView(ctx)).map((op) => toBoxOperationV1(op, this.registry.deleteRunning(op.boxId)));
  }

  async get(ctx: OrgContext, id: string): Promise<BoxOperationV1> {
    const op = await this.mustGet(ctx, id);
    return toBoxOperationV1(op, this.registry.deleteRunning(op.boxId));
  }

  /** The owner has seen a finished result: it leaves the "Box operations" card. */
  async markSeen(ctx: OrgContext, id: string): Promise<void> {
    await this.mustGet(ctx, id);
    await this.ops.markSeen(ctx, id);
  }

  private async mustGet(ctx: OrgContext, id: string): Promise<BoxOpDoc> {
    const op = await this.ops.get(ctx, id);
    if (!op) throw new NotFoundException('no such box operation');
    return op;
  }

  private async accountFor(ctx: OrgContext, op: BoxOpDoc): Promise<{ account: AccountRef; nonce: string }> {
    const acct = await this.accounts.get(ctx, op.accountId);
    if (!acct || acct.subscriptionId.toLowerCase() !== op.subscriptionId.toLowerCase()) {
      throw new ConflictException('the Azure account this box belonged to is gone or changed, so the app cannot reach its parts');
    }
    return { account: await this.creds.toAccountRef(trustedScopeFromContext(ctx), acct), nonce: acct.spOrgNonce };
  }

  private newOwner(): BoxOpDoc['owner'] {
    return { processBootId: this.registry.processBootId, attempt: randomUUID() };
  }
}
