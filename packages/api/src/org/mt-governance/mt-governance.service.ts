import type { OwnershipReceiptV1 } from '@idlezero/contracts';
import { MongoVmsRepo } from '../repos/vms.repo';
import { BoxActivityRegistry } from '../mt-vms/box-activity-registry';
import { AzureConnectionMetricsRepo } from '../repos/azure-connection-metrics.repo';
import { ConflictException, BadRequestException, Injectable, Logger, Optional, NotFoundException } from '@nestjs/common';
import { OrgService } from '../org.service';
import { OrgStore } from '../org-store';
import type { UnmanagedAccountStatusV1, UnmanagedReportV1, UnmanagedVm } from '@idlezero/contracts';
import { MongoAccountsRepo } from '../repos/accounts.repo';
import type { GrantScope } from '../capabilities/grant-scope';
import { MongoAuditRepo } from '../repos/audit.repo';
import { MtAzureCredentialFactory } from '../mt-reconcile/mt-azure-credential.factory';
import { AzureComputeService } from '../../azure/azure-compute.service';
import { AzureDiskService } from '../../azure/azure-disk.service';
import { AzureNetworkService } from '../../azure/azure-network.service';
import { orgClaimTags, vmBelongsToOrgAccount } from '../../azure/spot-org-gate';
import { generationOf, namesFor } from '../../azure/ownership-names';
import { classifyAzureError, safeAzureMessage } from '../../azure/azure-error';
import { LedgerSendRefusedError, ticketFromEntry } from '../ownership/ownership-ledger';
import { OperationLostError } from '../ownership/ownership-fence';
import { azureRefFromId, type AzureRef, type OpKind } from '../ownership/ownership-record';
import {
  REFUSAL_WORDS, RECOVERY_KINDS, RecoveryRefusedBeforeWriteError, recoveryPatch, recoveryProof,
  type RecoveryAmbiguity, type RecoveryKind, type RecoveryRefusal,
} from '../ownership/recovery-proof';
import {
  OwnershipOperationsService, isUnconfirmedWriteError, observeVm, type FailurePolicy, type OperationHandle,
} from '../ownership/ownership-operations.service';
import type { VmDoc } from '../repos/vms.repo';
import { quarantineReasonWords } from '../quarantine-reason';
import { readPriority } from '../vm-priority';
import { resourceGroupFromId } from '../../azure/vm-tags';
import type { AccountRef } from '../../azure/azure-credential';
import type { OrgContext } from '../org.service';
import { trustedScopeFromContext } from '../trusted-org-scope';

/**
 * PURE (§3.6): deterministic AzureErrorCode → UnmanagedAccountStatusV1 mapping for discovery status rows.
 * Exhaustive by construction over the taxonomy's failure families — never inferred from message text.
 */
export function discoveryStatusOf(err: unknown): UnmanagedAccountStatusV1 {
  switch (classifyAzureError(err)) {
    case 'auth_failed':
      return 'token-error';
    case 'forbidden':
      return 'forbidden';
    case 'network':
      return 'transient';
    default:
      // not_found / cli_unavailable / wif_* / quota-class / unknown: the account is unusable for discovery
      // for a non-credential, non-network reason — surfaced as 'unavailable' with the sanitized message.
      return 'unavailable';
  }
}

/**
 * Multi-tenant fleet governance (Wave 3 port): discover VMs in the ORG'S OWN accounts that are NOT yet managed by
 * spot-gatekeeper, and ADOPT a spot one into THIS org by stamping orgClaimTags(nonce) — the WRITE side of the
 * spotOrg isolation gate (the read side is vmBelongsToOrgAccount). Adoption is the ONLY way an existing VM enters
 * management; the worker never touches an unclaimed VM. SPOT-ONLY: a non-spot VM is listed but adopt is refused.
 * LIVE tag write = ⛔ owner-gated (GATE-D); the Azure call is injected + mocked in tests.
 */
/** The scope this account's grant was issued at — the bound every child mutation is checked against. */
function grantScopeOf(acc: { subscriptionId: string; scopeRg?: string | null }): GrantScope {
  return { subscriptionId: acc.subscriptionId, resourceGroup: acc.scopeRg ?? null };
}

@Injectable()
export class MtGovernanceService {
  private readonly log = new Logger(MtGovernanceService.name);

  constructor(
    private readonly accounts: MongoAccountsRepo,
    private readonly audit: MongoAuditRepo,
    private readonly creds: MtAzureCredentialFactory,
    private readonly compute: AzureComputeService,
    private readonly disk: AzureDiskService,
    private readonly network: AzureNetworkService,
    // LIFE-1: the org-scoped box rows (the delete fence) and the shared in-process box registry (one provider)
    private readonly vms: MongoVmsRepo,
    private readonly boxActivity: BoxActivityRegistry,
    // the ownership operations (design §13): the registry document, the ledger and the phase runner are theirs
    private readonly ops: OwnershipOperationsService,
    // the ambiguity check (§13.9) reads every organization's mirror
    private readonly orgs: OrgService,
    private readonly stores: OrgStore,
    @Optional() private readonly connectionMetrics?: AzureConnectionMetricsRepo,
  ) {}

  /** Unmanaged VMs across THIS org's accounts (best-effort: an account we can't read is skipped, never fatal).
   *  LEGACY shape (kept for back-compat) — the UI consumes unmanagedReport(), which reports per-account status. */
  async listUnmanaged(ctx: OrgContext): Promise<UnmanagedVm[]> {
    const report = await this.unmanagedReport(ctx);
    return report.vms;
  }

  /**
   * Account-honest unmanaged discovery (GAP-CONN A2): every VM is bound to the org account whose SCOPED
   * credential discovered it, and every account reports its read status — a failing account is a VISIBLE
   * status row, never a silent empty. Categorization is the deterministic classifyAzureError taxonomy
   * (never message-text guessing); the reason string is the sanitized safeAzureMessage (§5.3).
   */
  async unmanagedReport(ctx: OrgContext): Promise<UnmanagedReportV1> {
    const accounts = await this.accounts.list(ctx); // org-scoped: only this org's registered subscriptions
    const report: UnmanagedReportV1 = { vms: [], accounts: [] };
    for (const acc of accounts) {
      const nameGeneration = generationOf(acc.spOrgNonce) ?? undefined;
      try {
        const vms = await this.compute.listUnmanagedVms(await this.creds.toAccountRef(trustedScopeFromContext(ctx), acc));
        await this.connectionMetrics?.recordExpressInventory(ctx, acc);
        report.vms.push(...vms.map((v) => ({ ...v, accountId: acc._id })));
        report.accounts.push({ accountId: acc._id, name: acc.name, nameGeneration, status: 'ok', vmCount: vms.length });
      } catch (err) {
        this.log.warn(`unmanaged discovery failed for account ${acc.name}: ${safeAzureMessage(err)}`);
        report.accounts.push({
          accountId: acc._id,
          name: acc.name,
          nameGeneration,
          status: discoveryStatusOf(err),
          reason: safeAzureMessage(err),
          vmCount: 0,
        });
      }
    }
    return report;
  }


  /**
   * Adopt an existing SPOT VM into THIS org — ACCOUNT-BOUND (GAP-CONN A2, codex r1): the caller names the org
   * account the VM was DISCOVERED through, and the server verifies (a) that account belongs to THIS org (404
   * otherwise — never adopt under a foreign/other-org account), (b) the azureId's subscription matches THAT
   * account (with two credentials/scopes on one subscription, discovery via account B must not adopt via
   * account A), and (c) the VM is visible in that account's SCOPED unmanaged list. Re-reads from Azure and
   * never trusts the client that it's spot + still unmanaged. Stamps managedBy + THIS account's spotOrg nonce.
   *
   * It runs as an OPERATION on the VM's registry document (design §13.6.2): the checks below stay BEFORE acceptance
   * (no document write, today's errors); then `request: 'adopt'` is accepted or refused by the document, and the phases
   * run as fenced steps — `adopt` (claim the unmanaged VM) or `repair` (re-stamp one that is already ours), which the
   * fresh read decides.
   */
  async adopt(ctx: OrgContext, accountId: string, azureId: string, actor: string, operationId?: string): Promise<void | OwnershipReceiptV1> {
    const named = async () => {
      const azure = azureRefFromId(azureId);
      if (!azure) throw new BadRequestException('invalid azureId');
      return this.ops.namedReceipt({ ctx, accountId, azure, request: 'adopt', operationId });
    };
    if (operationId !== undefined) {
      const receipt = await named();
      if (receipt) return { operationId: receipt.opId, request: receipt.request, outcome: receipt.outcome, ...(receipt.outcome === 'failed' ? { reason: 'failed-before-write' as const } : {}) };
    }
    const acc = await this.preflight(ctx, accountId, azureId);
    await this.withBoxFence(ctx, azureId, () => this.runOperation(ctx, acc, accountId, azureId, actor, 'adopt', undefined, operationId));
    if (operationId !== undefined) {
      const receipt = await named();
      if (!receipt) throw new ConflictException('ownership operation is unfinished');
      return { operationId: receipt.opId, request: receipt.request, outcome: receipt.outcome, ...(receipt.outcome === 'failed' ? { reason: 'failed-before-write' as const } : {}) };
    }
  }

  /**
   * RE-ADOPT a quarantined box (tag drift): a box this org managed whose claim tags were changed or removed outside
   * the app. It is the `readopt` operation (design §13.6.4): accepted only for a quarantined row of the caller's own
   * mirror (or to resume an unfinished re-adopt), the ambiguity check (§13.9) runs after acceptance, then the adopt or
   * repair phases, then ONE fenced step that clears the quarantine on the EPISODE read at acceptance and writes the
   * `re-adopt` audit row with the outcome — a crash cannot separate the two. It goes through the same conditional path
   * as any adoption, never a raw tag write, because a quarantined box may now belong to ANOTHER org in a shared
   * subscription. The episode (code review 2026-10-23 OCT-R3-01) is stored on the operation and never re-read, so a
   * takeover finishes the same episode; the clear applies only to that version, and the audit row says which of the four
   * outcomes happened (cleared · already clear · a newer quarantine kept · the row is gone).
   */
  async readoptQuarantined(ctx: OrgContext, vmId: string, actor: string, operationId?: string): Promise<void | OwnershipReceiptV1> {
    if (operationId !== undefined) {
      const receipt = await this.ops.namedMirrorReceipt(ctx, vmId, operationId);
      if (receipt) return { operationId: receipt.opId, request: receipt.request, outcome: receipt.outcome, ...(receipt.outcome === 'failed' ? { reason: 'failed-before-write' as const } : {}) };
    }
    const found = await this.vms.get(ctx, vmId); // the org's own collection: another org's id resolves to nothing
    let row: VmDoc | null = found;
    if (!row) {
      // the box record may be gone while a re-adopt is unfinished (released or deleted meanwhile, §13.6.4 "row missing"):
      // the registry finds the operation by its mirror id, and the finalization then records that outcome
      const held = await this.ops.repo.findByMirror(ctx.orgId, vmId);
      if (held?.state !== 'op' || held.op?.request !== 'readopt' || held.op.target.mirrorId !== vmId) throw new NotFoundException('vm not found');
      row = { _id: vmId, azureId: held.azure.resourceId, accountId: held.accountId ?? '', name: held.azure.name, vmId: held.azure.instanceId ?? null } as unknown as VmDoc;
    }
    const unfinished = await this.unfinishedReadopt(ctx, row);
    if (!row.quarantinedAt && !unfinished) {
      if (operationId !== undefined) {
        const receipt = await this.ops.namedMirrorReceipt(ctx, vmId, operationId);
        if (!receipt) throw new ConflictException('ownership operation is unfinished');
        return { operationId: receipt.opId, request: receipt.request, outcome: receipt.outcome, ...(receipt.outcome === 'failed' ? { reason: 'failed-before-write' as const } : {}) };
      }
      return;
    }
    const episode = unfinished?.target.quarantineEpisode ?? row.quarantineVersion ?? 0; // a row written before the version field reads as 0
    const acc = await this.preflight(ctx, row.accountId, row.azureId);
    // the row's recorded kind is pinned on the operation (tag-drift recovery compares the live kind with it, also on a successor).
    // Absent and `spot` mean the same to the D10 rule (the spot era), so only a kind that is NOT spot is stored: the target of
    // every ordinary re-adopt stays exactly {mirrorId, quarantineEpisode}.
    const mirroredPriority = unfinished?.target.mirroredPriority ?? (typeof row.priority === 'string' && readPriority(row.priority) !== 'spot' ? row.priority : undefined);
    await this.withBoxFence(ctx, row.azureId, () => this.runOperation(ctx, acc, row.accountId, row.azureId, actor, 'readopt', { row: row!, episode, unfinished: !!unfinished, mirroredPriority }, operationId));
    if (operationId !== undefined) {
      const receipt = await this.ops.namedMirrorReceipt(ctx, vmId, operationId);
      if (!receipt) throw new ConflictException('ownership operation is unfinished');
      return { operationId: receipt.opId, request: receipt.request, outcome: receipt.outcome, ...(receipt.outcome === 'failed' ? { reason: 'failed-before-write' as const } : {}) };
    }
  }

  /** The unfinished `readopt` operation of THIS organization for this mirror row, if any (it makes a re-adopt resumable). */
  private async unfinishedReadopt(ctx: OrgContext, row: VmDoc) {
    const d = await this.ops.repo.get(row.azureId);
    const op = d && d.orgId === ctx.orgId && d.state === 'op' ? d.op : undefined;
    return op && op.request === 'readopt' && op.target.mirrorId === row._id ? op : null;
  }

  /** The checks that run BEFORE acceptance (§13.6.1): grammar, account, subscription. A refusal leaves no trace. */
  private async preflight(ctx: OrgContext, accountId: string, azureId: string) {
    // Service-level grammar guard (defense in depth beside the DTO, codex B1): the EXACT VM resource grammar —
    // a forged non-VM provider suffix must die here even for a caller that bypassed the HTTP DTO.
    const sub = /^\/subscriptions\/([^/]+)\/resourceGroups\/[^/]+\/providers\/Microsoft\.Compute\/virtualMachines\/[^/]+$/i.exec(azureId)?.[1];
    if (!sub) throw new BadRequestException('invalid azureId — must be a virtualMachines resource id');
    const acc = (await this.accounts.list(ctx)).find((a) => a._id === accountId);
    if (!acc) throw new NotFoundException('no such account in this organization');
    if (acc.subscriptionId !== sub)
      throw new BadRequestException('azureId subscription does not match the named account — adopt through the account that discovered the VM');
    return acc;
  }

  /**
   * LIFE-1 (plan Part 2 A2/A4): never adopt or repair a box a delete has fenced or is running on. A box that already
   * has a row registers this action for it (so no delete can start meanwhile), then its fence is read FRESH. Matched
   * without regard to case — ARM ids are case-insensitive, and the row keeps the casing Azure listed it with.
   */
  private async withBoxFence(ctx: OrgContext, azureId: string, work: () => Promise<void>): Promise<void> {
    const row = await this.vms.getByAzureIdAnyCase(ctx, azureId);
    const beingDeleted = new ConflictException('this box is being deleted — it cannot be adopted or repaired now (see Operations in progress and finished)');
    if (row && !this.boxActivity.tryBeginAction(row._id)) throw beingDeleted;
    try {
      if (row && (await this.vms.get(ctx, row._id))?.deleting) throw beingDeleted;
      await work();
    } finally {
      if (row) this.boxActivity.endAction(row._id);
    }
  }

  /** Accept the operation, run it, and settle whatever it throws from the LEDGER (never from a message). */
  private async runOperation(ctx: OrgContext, acc: Awaited<ReturnType<MongoAccountsRepo['list']>>[number], accountId: string, azureId: string, actor: string,
    request: 'adopt' | 'readopt', readopt?: { row: VmDoc; episode: number; unfinished: boolean; mirroredPriority?: string }, operationId?: string): Promise<void> {
    const rg = resourceGroupFromId(azureId);
    // SCOPE gate (codex wave-review B1): the repair path reads the VM directly by {rg,name}, so the account's
    // declared RG scope must bind BOTH paths explicitly — a broader Azure credential must never let an admin
    // reach an out-of-scope RG through adopt/repair. Case-insensitive (ARM RG names are).
    if (acc.scopeRg && rg.toLowerCase() !== acc.scopeRg.toLowerCase())
      throw new NotFoundException('not visible in this account\'s declared resource-group scope');
    const ref = await this.creds.toAccountRef(trustedScopeFromContext(ctx), acc);
    const name = azureId.split('/').pop() ?? '';
    // orgClaimTags throws on a malformed nonce — never stamp a blank/garbage org id. Built BEFORE the operation is
    // accepted, so that refusal leaves no trace (and no admission).
    const claimTags = orgClaimTags(acc.spOrgNonce);
    const azure: AzureRef | null = azureRefFromId(azureId);
    if (!azure) throw new BadRequestException('invalid azureId — must be a virtualMachines resource id');
    const outcome = await this.ops.begin({
      ctx, accountId, azure: { ...azure, ...(readopt?.row.vmId ? { instanceId: readopt.row.vmId } : {}) }, vmAzureId: azureId, request, actor,
      target: readopt ? { mirrorId: readopt.row._id, quarantineEpisode: readopt.episode, ...(readopt.mirroredPriority ? { mirroredPriority: readopt.mirroredPriority } : {}) } : undefined,
      observe: () => observeVm(this.compute, ref, rg, name, acc.spOrgNonce),
      account: ref, operationId,
    });
    if (outcome.kind === 'receipt') return;
    const h = outcome.handle;
    const run: Run = { ctx, acc, accountId, ref, rg, name, azureId, claimTags, actor, scope: grantScopeOf(acc), row: readopt?.row, unfinished: readopt?.unfinished ?? false };
    try {
      // A historic repair/verified tag write is not current authority over children.
      // begin re-reads Azure AFTER poller resumption on every takeover (§13.6.6).
      const requiresParentClaim = ['claim-issued', 'verified', 'children', 'recorded'].includes(h.phase)
        || (h.phase === 'resolving' && h.kind === 'repair');
      if (h.resumed && requiresParentClaim && h.resumeObservation?.observed !== 'ours') {
        throw new ConflictException('current ownership of this VM could not be confirmed — no child tags were changed');
      }
      await this.drive(h, run);
    } catch (err) {
      await this.settle(h, err, run);
    } finally {
      this.ops.release(h);
    }
  }

  /** The failure policy of this operation (§13.6.1 `failed`): what a thrown error does, decided from the ledger. */
  private async settle(h: OperationHandle, err: unknown, run: Run): Promise<never> {
    await this.ops.refresh(h).catch(() => undefined); // the policy reads the kind and the admission; a lost operation is handled inside
    const kind = h.op.kind ?? 'adopt';
    const policy: FailurePolicy = {
      // §13.6.1: `failed` from any phase before `claim-issued`; a repair has no claim, so it may fail until its children begin
      failablePhases: kind === 'adopt' ? ['accepted', 'resolving', 'admitted'] : ['accepted', 'resolving'],
      failureFact: (reason) => {
        // a recovery refusal (§14.5) is worded for the admin and carries the condition it failed; every other failure keeps its class + message
        const refusal = refusalOf(err);
        const why = refusal ? `${REFUSAL_WORDS[refusal.reason]} [condition ${refusal.condition}: ${refusal.reason}]` : reason;
        return {
          actorUserId: run.actor, action: h.request === 'readopt' ? 're-adopt-refused' : 'adopt-refused', vmAzureId: run.azureId,
          detail: `${h.request === 'readopt' ? 're-adopt' : 'adoption'} of ${run.name} was refused — nothing was changed in Azure (${why})`,
          providerEventId: `op:${h.opId}:failed`,
        };
      },
      ...(kind === 'adopt' && h.op.admissionId ? { settleAdmission: { resourceId: run.azureId } } : {}),
    };
    return this.ops.settleFailure(h, err, policy);
  }

  /** Run the phases from the one the document records (§13.6.2). Each case does the NEXT piece of work and moves the phase. */
  private async drive(h: OperationHandle, run: Run): Promise<void> {
    for (;;) {
      // a legacy document converted by `begin` carries no `kind`: it was an adopt (repair never used the pending state)
      const kind = h.op.kind ?? 'adopt';
      switch (h.phase) {
        case 'accepted': await this.phaseResolve(h, run); break;
        case 'resolving':
          if (kind === 'adopt') {
            // billing admission opened (or the pending one reused by its deterministic id, §13.8) in the SAME transaction as the phase
            await this.ops.advance(h, 'admitted', {
              set: { 'op.admissionId': `${h.orgId}:adopt:${run.azureId.toLowerCase()}` }, patch: { admissionId: `${h.orgId}:adopt:${run.azureId.toLowerCase()}` },
              write: this.ops.admitInStep(h, run.azureId),
            });
          } else if (isRecoveryKind(kind)) {
            // tag-drift recovery (§14.4): the ledgered tag write runs in this phase; no billing admission is opened
            await this.phaseRecover(h, run, kind);
          } else {
            // repair is evidence of a real managed VM: the billing fence is acquired BEFORE any child mutation (kept from today)
            await this.ops.advance(h, 'children', { write: this.ops.discoveredInStep(h, run.azureId) });
          }
          break;
        case 'admitted': await this.phaseClaim(h, run); break;
        case 'claim-issued':
          // the admission is settled `managed` in the same transaction as the phase that proves the outcome; a recovery
          // opened none (a quarantined box's row already counts as managed use, §13.8)
          await this.ops.advance(h, 'verified', { write: isRecoveryKind(kind) ? undefined : this.ops.settleAdmissionInStep(h, run.azureId, 'managed') });
          break;
        case 'verified':
          // a legacy-converted document arrives here without having settled its admission: `discovered()` is idempotent and
          // is the evidence-of-use call; a normal adopt settled it on the way in, and the replay-safe `discovered` is a no-op.
          // A recovery calls it here as repair does: BEFORE any child mutation (AC5)
          await this.ops.advance(h, 'children', { write: h.op.actor === 'legacy' || isRecoveryKind(kind) ? this.ops.discoveredInStep(h, run.azureId) : undefined });
          break;
        case 'children': await this.phaseChildren(h, run); break;
        case 'recorded':
          await this.ops.terminal(h, 'confirmed', h.request === 'readopt' ? 're-adopted' : kind === 'repair' ? 'repaired' : 'adopted');
          return;
        default:
          throw new Error(`adopt: operation ${h.opId} is at phase '${h.phase}', which this operation does not run`);
      }
    }
  }

  /**
   * `accepted → resolving`: the ambiguity check (re-adopt, EVERY kind — it runs before the kind is known), the FRESH READ
   * that decides the kind, and `op.kind`. A re-adopt whose VM is neither an unmanaged spot VM (`adopt`) nor already ours
   * (`repair`) goes to the tag-drift recovery proof (design §14.3): `recover-a` (only `spotOrg` stripped) or `recover-b`
   * (a drifted on-demand box), or a refusal that names the condition. A plain ADOPT never reaches the proof: its
   * spot-only rule for unmanaged VMs is unchanged.
   */
  private async phaseResolve(h: OperationHandle, run: Run): Promise<void> {
    const recovering = h.request === 'readopt' && !!run.row;
    let ambiguity: RecoveryAmbiguity = 'none';
    if (recovering) {
      ambiguity = await this.ambiguity(h, run);
      if (ambiguity !== 'none') throw new AmbiguousOwnershipError();
    }
    // re-read from Azure — never trust the client that it's spot + unmanaged (codex isolation lesson)
    const unmanaged = await this.compute.listUnmanagedVms(run.ref);
    await this.connectionMetrics?.recordExpressInventory(run.ctx, run.acc);
    const target = unmanaged.find((v) => v.azureId === run.azureId);
    let kind: OpKind;
    if (target) {
      if (!target.isSpot) {
        // plain adoption stays spot-only; a RE-ADOPT of the box this organization recorded is recovery case B (owner CASE-B=NOW)
        if (!recovering) throw new BadRequestException('spot-only — a non-spot (Regular) VM cannot be adopted');
        kind = await this.proveRecovery(run, ambiguity);
      } else {
        run.target = target;
        kind = 'adopt';
      }
    } else {
      // REPAIR (codex: best-effort needs a real repair route): the VM isn't unmanaged — if it is ALREADY managed by THIS org,
      // re-running adopt RE-PROPAGATES the claim to any children whose earlier tag write failed (idempotent). A VM managed
      // by ANOTHER org (or gone) is still refused.
      const managed = await this.compute.getManagedVm(run.ref, run.rg, run.name);
      // Canonical-coordinate check (codex wave-review B1): the live VM's own ARM id must equal the submitted one
      // (case-insensitive) — the repair path may never act on a coordinate the submitted id did not truly name.
      if (managed?.azureId && managed.azureId.toLowerCase() !== run.azureId.toLowerCase())
        throw new NotFoundException('resource id does not match the live VM — refusing repair');
      const gate = managed ? vmBelongsToOrgAccount({ name: run.name, tags: managed.tags }, run.acc.spOrgNonce) : { ok: false as const };
      if (gate.ok) kind = 'repair';
      else if (recovering) kind = await this.proveRecovery(run, ambiguity); // case A (spotOrg stripped), or a refusal that says why
      else throw new NotFoundException('not an unmanaged VM in this subscription (already managed by another org, or gone)');
    }
    const attemptFact = h.request === 'readopt' && run.row
      ? this.ops.auditWrite(h, {
        actorUserId: run.actor, action: 're-adopt', vmAzureId: run.azureId,
        detail: `re-adopt of ${run.row.name} requested (it had left: ${quarantineReasonWords(run.row.quarantineReason)})`,
        providerEventId: `op:${h.opId}:requested`,
      })
      : undefined;
    await this.ops.advance(h, 'resolving', { set: { 'op.kind': kind }, patch: { kind }, write: attemptFact });
  }

  /**
   * The recovery proof (§14.3) on a FRESH raw read of the VM: the kind to run, or a refusal that names its condition. A VM
   * that cannot be read back (gone) keeps today's "not found" answer. Reads only — a refusal here has written nothing.
   */
  private async proveRecovery(run: Run, ambiguity: RecoveryAmbiguity): Promise<RecoveryKind> {
    const row = run.row;
    if (!row) throw new Error('recovery needs the box record of a re-adopt');
    const live = await this.compute.getVmIdentityTags(run.ref, run.rg, run.name);
    if (!live) throw new NotFoundException('not an unmanaged VM in this subscription (already managed by another org, or gone)');
    const verdict = recoveryProof(
      { quarantined: !!row.quarantinedAt || run.unfinished, accountId: row.accountId, azureId: row.azureId, vmId: row.vmId, priority: row.priority },
      { azureId: live.azureId, name: live.name, instanceId: live.instanceId, priority: live.priority, tags: live.tags },
      {
        requestAccountId: run.accountId, accountId: run.acc._id, subscriptionId: run.acc.subscriptionId, requestAzureId: run.azureId,
        scopeRg: run.acc.scopeRg, namePrefix: process.env.MANAGED_NAME_PREFIX ?? '', nonce: run.acc.spOrgNonce,
      },
      ambiguity,
    );
    if (!verdict.ok) throw new ReadoptRefusedError(verdict);
    return verdict.kind;
  }

  /**
   * `resolving → claim-issued` for a recovery (§14.4): the tag write through the ledger. A resumed attempt reads the LEDGER
   * first, exactly as the claim does (§13.6.6): a verified write is not repeated, a landed one is verified by a fresh read,
   * and only a missing, refused, unsent or settled-"unmanaged" write is issued — with a new intent each time (a throttled
   * answer is retried, three tries in all). The second check of the proof runs INSIDE the compute service, under the
   * per-VM mutex, immediately before the send; its refusal is the same `ReadoptRefusedError` the first check throws.
   */
  private async phaseRecover(h: OperationHandle, run: Run, kind: RecoveryKind): Promise<void> {
    const row = run.row;
    if (!row) throw new Error('recovery needs the box record of a re-adopt');
    if (await this.landedTagWriteIsOurs(h, run)) { await this.ops.advance(h, 'claim-issued'); return; }
    // the machine this operation was accepted for: the instance id recorded on the registry document at acceptance (a
    // successor attempt must not follow a replacement the worker mirrored meanwhile — condition 2 is about THE machine)
    const instanceId = (await this.ops.repo.get(run.azureId))?.azure.instanceId ?? row.vmId;
    if (typeof instanceId !== 'string' || instanceId.trim() === '') throw new ReadoptRefusedError({ condition: 2, reason: 'no-instance-id' });
    const expect = { kind, nonce: run.acc.spOrgNonce, instanceId, mirroredPriority: h.op.target.mirroredPriority, scopeRg: run.acc.scopeRg };
    try {
      await this.ops.withThrottleRetry(() => this.compute.recoverOwnershipTags(run.ref, run.rg, run.name, recoveryPatch(kind, run.acc.spOrgNonce), h.token, expect));
    } catch (err) {
      if (err instanceof RecoveryRefusedBeforeWriteError) throw new ReadoptRefusedError(err.refusal); // the same answer as the first check
      throw err;
    }
    await this.ops.advance(h, 'claim-issued');
  }

  /**
   * §13.6.6 for the VM tag merge of this operation: true when the ledger says it is VERIFIED, or LANDED / settled to "ours"
   * and a fresh read confirms it (the entry is then recorded verified). False = nothing to resume, issue the write.
   */
  private async landedTagWriteIsOurs(h: OperationHandle, run: Run): Promise<boolean> {
    const op = await this.ops.refresh(h);
    const last = op.writes.filter((w) => w.kind === 'vm-tags-merge').at(-1); // the VM tag merge is the only one of an adopt or a recovery
    if (!last) return false;
    if (last.state === 'verified') {
      // Historical verification cannot override drift observed before this takeover.
      // Refuse instead of returning false: that would issue a second claim/recovery write.
      if (h.resumed && h.resumeObservation?.observed !== 'ours') {
        throw new ConflictException('current ownership of this VM could not be confirmed — the verified claim was not repeated');
      }
      return true;
    }
    const settledOurs = last.state === 'resolved-settled' && (last.evidence as { observed?: string } | undefined)?.observed === 'ours';
    if (last.state !== 'landed' && !settledOurs) return false;
    const fresh = await observeVm(this.compute, run.ref, run.rg, run.name, run.acc.spOrgNonce);
    if (fresh.observed !== 'ours') return false;
    if (last.state === 'landed') await ticketFromEntry(this.ops.repo, h.session, last, this.ops.clocks).recordVerified({ rule: 'claimedByOrg', claimedByUs: true, tagNames: fresh.tagNames });
    return true;
  }

  /**
   * `admitted → claim-issued`: the conditional claim through the ledger. A resumed attempt reads the LEDGER first (§13.6.6):
   * a verified claim is not repeated; a landed one (or one settled to "ours") is verified by a fresh read; only a missing,
   * refused, unsent or settled-"unmanaged" claim is issued — with a new intent each time (a throttled answer is retried,
   * three tries in all).
   */
  private async phaseClaim(h: OperationHandle, run: Run): Promise<void> {
    if (await this.landedTagWriteIsOurs(h, run)) { await this.ops.advance(h, 'claim-issued'); return; }
    // CONDITIONAL claim: claimUnmanagedVm re-checks still-unmanaged + spot under the per-VM mutex and verifies OUR spotOrg
    // post-write (Azure-side belt-and-braces over the registry document above).
    await this.ops.withThrottleRetry(() => this.compute.claimUnmanagedVm(run.ref, run.rg, run.name, run.claimTags, h.token));
    await this.ops.advance(h, 'claim-issued');
  }

  /**
   * `children`: propagate the org claim to the VM's PRE-EXISTING billable children (disks + public IP) so the
   * spotOrg-filtered billed actuals capture them too (codex completeness), then the success fact and the phase `recorded`
   * in ONE fenced step. Best-effort per child, and a REACHABLE repair route: a child-tag refusal does not fail the adopt
   * (it is named in the audit row) and re-adopting repairs it; a child write with NO ANSWER stops the attempt (§13.4) and
   * the adopt stays at `children` until a takeover resolves it. The whole phase is idempotent, so a resumed attempt runs it again.
   */
  private async phaseChildren(h: OperationHandle, run: Run): Promise<void> {
    const missed = await this.propagateClaimToChildren(run, h);
    const kind = h.op.kind ?? 'adopt';
    if (h.request === 'readopt' && run.row) {
      const row = run.row;
      const episode = h.op.target.quarantineEpisode ?? 0; // fixed at acceptance, never re-read (§13.6.4)
      const children = missed.length ? `; NOT on ${missed.join(', ')}` : '';
      // a recovery wrote the missing ownership tag(s) back (§14.4): say which, so the box timeline shows what the app changed
      const names = namesFor(run.acc.spOrgNonce);
      const restored = kind === 'recover-a' ? ` — the missing ${names.owner} tag was written back` : kind === 'recover-b' ? ` — the missing managedBy and ${names.owner} tags were written back` : '';
      await this.ops.advance(h, 'recorded', {
        write: async (session) => {
          // ONE step (OP-21): the clear and the audit row commit together or not at all; the row is read in the same snapshot
          const cleared = await this.vms.clearQuarantineIfUnchanged(run.ctx, row.azureId, episode, session);
          const now = cleared ? null : await this.vms.getInSession(run.ctx, row._id, session);
          const result = cleared
            ? 'back into management'
            : !now
              ? 'back in Azure, but the box record is gone — nothing else was changed'
              : now.quarantinedAt
                ? 'in Azure, but it left management again before the request finished — the newer quarantine is kept'
                : 'back into management (the worker had already seen it return)';
          await this.audit.append(run.ctx, {
            actorUserId: run.actor, action: 're-adopt', vmAzureId: run.azureId, providerEventId: `op:${h.opId}:recorded`,
            detail: `re-adopted ${row.name} ${result}${restored} (it had left: ${quarantineReasonWords(row.quarantineReason)})${children}`,
          }, session);
        },
      });
      return;
    }
    const detail = kind === 'adopt'
      ? `adopted ${run.target?.name ?? run.name}${run.target?.size ? ` (${run.target.size})` : ''} — managedBy + ${namesFor(run.acc.spOrgNonce).owner} stamped on ${missed.length ? `the VM; NOT on ${missed.join(', ')}` : 'the VM and its children'}`
      : missed.length ? `re-propagated the org claim to ${run.name}'s children; NOT on ${missed.join(', ')}` : `re-propagated the org claim to ${run.name}'s children`;
    await this.ops.advance(h, 'recorded', {
      write: this.ops.auditWrite(h, { actorUserId: run.actor, action: kind === 'adopt' ? 'adopt' : 'adopt-repair', detail, vmAzureId: run.azureId, providerEventId: `op:${h.opId}:recorded` }),
    });
  }

  /**
   * §13.9: does another organization also record this machine? `found` when yes, `unknown` when the scan could not finish
   * (fail closed — refused like yes). Also `found` when the registry document names another organization as the previous
   * holder of an observation fence (`unclaimed` — its worker mirrors the machine). Reads only; discloses one internal
   * yes/no/unknown and the caller turns anything but `none` into the one generic answer.
   */
  private async ambiguity(h: OperationHandle, run: Run): Promise<RecoveryAmbiguity> {
    const prior = h.op.prior;
    if (prior.state === 'unclaimed' && prior.orgId !== run.ctx.orgId) return 'found';
    const r = await this.stores.scanMirrorsFor(run.azureId, run.row?.vmId, run.ctx.orgId, (after, limit, maxTimeMS) => this.orgs.listOrgIdsPage(after, limit, maxTimeMS));
    if (r.failure) this.log.warn(`re-adopt ambiguity scan of ${run.name} could not finish (${r.orgsScanned} organizations read): ${r.failure}`);
    if (r.result !== 'none') this.log.warn(`re-adopt of ${run.name} refused: ownership is ambiguous (${r.result}${r.instanceIdKnown ? '' : ', matched on the resource id only'})`);
    return r.result;
  }

  /** Stamp spotOrg on an adopted VM's existing disks + public IP, through the ledger. Returns what could NOT be stamped
   *  (safe text), so the audit row says so instead of claiming the children were done (codex 2026-10-21 F3 — a child
   *  another owner holds is now refused, not overwritten). A write with no answer is NOT "missed": it stops the attempt. */
  private async propagateClaimToChildren(run: Run, h: OperationHandle): Promise<string[]> {
    const missed: string[] = [];
    const mustStop = (err: unknown): boolean => isUnconfirmedWriteError(err) || err instanceof LedgerSendRefusedError || err instanceof OperationLostError;
    try {
      await this.ops.withThrottleRetry(() => this.disk.stampOrgOnVmDisks(run.ref, run.rg, run.name, run.acc.spOrgNonce, run.scope, h.token));
    } catch (err) {
      if (mustStop(err)) throw err;
      this.log.warn(`adopt: disk claim-propagation failed for ${run.name}: ${safeAzureMessage(err)}`);
      missed.push(`disks (${safeAzureMessage(err)})`);
    }
    try {
      const nicId = await this.compute.getPrimaryNicId(run.ref, run.rg, run.name);
      if (nicId) await this.ops.withThrottleRetry(() => this.network.stampOrgOnPublicIp(run.ref, nicId, run.acc.spOrgNonce, run.scope, h.token));
    } catch (err) {
      if (mustStop(err)) throw err;
      this.log.warn(`adopt: public-IP claim-propagation failed for ${run.name}: ${safeAzureMessage(err)}`);
      missed.push(`public IP (${safeAzureMessage(err)})`);
    }
    return missed;
  }
}

/** Everything one run of the operation needs besides the handle. */
interface Run {
  ctx: OrgContext;
  acc: Awaited<ReturnType<MongoAccountsRepo['list']>>[number];
  /** The account id the request named (the preflight made it equal to `acc._id`). */
  accountId: string;
  ref: AccountRef;
  rg: string;
  name: string;
  azureId: string;
  claimTags: Record<string, string>;
  actor: string;
  scope: GrantScope;
  /** Re-adopt only: the caller's mirror row as read at acceptance. */
  row?: VmDoc;
  /** Re-adopt only: an unfinished `readopt` operation of this organization already exists for the row (a resumed request). */
  unfinished: boolean;
  /** Set by the fresh read of an attempt that resolved the kind (absent on a resumed attempt). */
  target?: Awaited<ReturnType<AzureComputeService['listUnmanagedVms']>>[number];
}

/** §13.9: the generic answer. It names no organization, no count and no account — one existence bit at most. */
export class AmbiguousOwnershipError extends ConflictException {
  constructor() {
    super({ statusCode: 409, message: 'the app cannot decide who owns this machine — contact support', code: 'ownership-ambiguous' });
  }
}

/**
 * The refusal of the tag-drift recovery proof (design §14.3/§14.5) as the caller sees it: HTTP 409 with `code:
 * 'readopt-refused'`, the admin's words, and the machine-readable `reason` (a `ReadoptRefusalBodyV1`). It names no
 * organization, count, account or tag value.
 */
export class ReadoptRefusedError extends ConflictException {
  constructor(readonly refusal: RecoveryRefusal) {
    super({ statusCode: 409, message: REFUSAL_WORDS[refusal.reason], code: 'readopt-refused', reason: refusal.reason });
  }
}

const isRecoveryKind = (k: OpKind | undefined): k is RecoveryKind => !!k && (RECOVERY_KINDS as readonly string[]).includes(k);

/** The recovery refusal an error stands for (both checks, and the ambiguity check), or null for any other failure. */
function refusalOf(err: unknown): RecoveryRefusal | null {
  if (err instanceof ReadoptRefusedError || err instanceof RecoveryRefusedBeforeWriteError) return err.refusal;
  if (err instanceof AmbiguousOwnershipError) return { condition: 3, reason: 'ambiguous' };
  return null;
}
