import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import type { BoxOperationStateV1, BoxOperationStepKindV1, BoxOperationV1 } from '@idlezero/contracts';
import type { AccountRef } from '../../azure/azure-credential';
import {
  AzureDeleteOps, isTemporaryRefusal, rgAndName, ScopeMismatchError, type DeletableKind, type DeletePhase, type NicInventory, type VmInventory,
} from '../../azure/azure-delete-ops.service';
import { AzureOperationError } from '../../azure/azure-error';
import { NAME_GENERATIONS, OWNERSHIP_NAMES } from '../../azure/ownership-names';
import { markedCreateId } from '../../azure/spot-org-gate';
import { provenCreatedByApp, isAppDataDisk, NOT_CREATED_BY_APP } from '../../azure/creation-provenance';
import type { OrgContext } from '../org.service';
import { MongoAuditRepo } from '../repos/audit.repo';
import { OwnershipRepo } from '../ownership/ownership.repo';
import { applyIdentityBoundChoice } from '../mt-box-templates/template-receipt';
import { isOpen, MongoBoxOperationsRepo, StaleAttemptError, type BoxOpDoc, type BoxOpMaterial, type BoxOpStepDoc } from '../repos/box-operations.repo';
import { BOX_ADDRESS_PORT, releaseDeletedBoxAddresses, type BoxAddressPort } from '../mt-domains/box-address.port';

/**
 * THE JOURNALED DELETE OF A REAL BOX (LIFE-1 Part 2, design/BOX-LIFECYCLE-PLAN.md; owner-approved 2026-10-07).
 *
 * Owner rules it encodes: nothing the app did not create is deleted (creation markers and instance identity, re-checked
 * right before every delete); data disks follow the owner's choice; the VM goes first and nothing else is touched until
 * Azure confirms it is gone; every step is journaled BEFORE it is sent, so a lost response or a restart never loses what
 * happened, and an uncertain delete keeps the box fenced until an observation resolves it.
 *
 * The caller has accepted or claimed the operation and holds the in-process registry for the box for the whole run.
 * A DELETE Azure accepted is journaled with the SDK's serialized poller, so a later attempt resumes waiting for THAT
 * operation without re-sending (B4 "unknown | stored poller state"); without one, the step is resolved by observing
 * the resource by its exact id (the B4 rows "unknown | GET …").
 *
 * BOUNDARY, stated (review W4A-A2): every check — instance id, creation markers, Azure auto-delete settings — is made
 * on a fresh read IMMEDIATELY before each DELETE, but Azure's delete calls take no condition (no If-Match on any of
 * the five SDK deletes), so a resource replaced in the owner's subscription between that read and the DELETE could
 * still receive it. The window runs from the fresh read to the DELETE: one journal write, and for the VM also the reads
 * of its network cards' settings (review W4A-R2). The plan's Risks section accepts that edits made in the portal
 * during an operation are not serialized by the app.
 */

const VM_STEP = 0;
/** B3: after the VM, in this order. */
const CHILD_ORDER: BoxOperationStepKindV1[] = ['nic', 'public-ip', 'nsg', 'os-disk', 'data-disk'];
const DELETABLE: Partial<Record<BoxOperationStepKindV1, DeletableKind>> = {
  vm: 'vm', nic: 'nic', 'public-ip': 'public-ip', nsg: 'nsg', 'os-disk': 'disk', 'data-disk': 'disk',
};
const UNRESOLVED = new Set<string>(['planned', 'sending', 'sent', 'unknown']);
const PERMANENT_STATUSES = new Set([400, 401, 403, 409]);

export interface RunInput {
  /** The org nonce every creation marker is checked against. */
  orgNonce: string;
}

interface Observation {
  instanceId: string | null;
  tags: Record<string, string>;
  deleting: boolean;
  /** The same snapshot, for the auto-delete check — never a second read of the target (W4A-R5-A1). */
  vm?: VmInventory;
  nic?: NicInventory;
}

/**
 * INVARIANT (reviews W4A-R3/R4, named so every transition can be checked against it). While an earlier DELETE of a
 * step may still land (`uncertainSince` set), the step settles ONLY on one of these proofs:
 *  (a) a 404 for its exact id;
 *  (b) a DIFFERENT, non-empty instance id at that address (the original is gone);
 *  (c) Azure reporting that a DELETE of it COMPLETED — every DELETE here is sent right after a fresh read matched the
 *      recorded instance, so its success is Azure's own word that the original was deleted;
 *  (d) Azure reporting that the ONLY DELETE ever sent for it ENDED unsuccessfully (no earlier one outstanding).
 * Nothing else — a changed marker, an unreadable instance id, a refused re-send, a re-send that ended badly while an
 * earlier one is outstanding — may record failed or skipped: on the VM step either closes the operation and releases
 * the box's fence. A step is UNCERTAIN only once a DELETE may have gone out (W4A-R4-A3): a read that failed before
 * anything was sent leaves it `unknown` without `uncertainSince`, and a later definitive refusal is then a failure.
 */
type InstanceCheck = 'same' | 'replaced' | 'unreadable';
function instanceCheck(seen: { instanceId: string | null }, s: BoxOpStepDoc): InstanceCheck {
  if (!seen.instanceId || !s.identity?.instanceId) return 'unreadable';
  return seen.instanceId === s.identity.instanceId ? 'same' : 'replaced';
}

/** The creation markers: if any differs from what the inventory recorded, the resource changed (B4 "changed marker"). */
const MARKERS = [...new Set(NAME_GENERATIONS.flatMap((g) => {
  const n = OWNERSHIP_NAMES[g];
  return [n.managedBy, n.owner, n.createdBy, n.createId];
}))];
const isDeleteOption = (o: string | null | undefined) => (o ?? '').toLowerCase() === 'delete';

function newStep(kind: BoxOperationStepKindV1, name: string, resourceId: string | null, decision: BoxOpStepDoc['decision'],
  extra: Partial<BoxOpStepDoc> = {}): BoxOpStepDoc {
  const status: BoxOpStepDoc['status'] =
    decision === 'delete' || decision === 'store' ? 'planned' : decision === 'keep-by-choice' ? 'kept' : 'skipped';
  return {
    kind, name, resourceId, decision, status, identity: null, reason: null, category: null, lastMaterial: null,
    uncertainSince: null, notBefore: null, monthlyCost: null, dependsOn: null, pollerState: null, ...extra,
  };
}

/** The aggregate, in this order (Part 2 B4). */
export function aggregate(steps: BoxOpStepDoc[]): BoxOperationStateV1 {
  const vm = steps[VM_STEP];
  if (!vm || vm.status === 'failed' || vm.status === 'skipped') return 'failed';
  if (steps.some((s) => UNRESOLVED.has(s.status))) return 'unknown';
  if (steps.some((s) => s.status === 'failed' || s.status === 'not-run')) return 'partial-failed';
  return 'completed';
}

function inScope(op: BoxOpDoc, id: string): boolean {
  const m = /^\/subscriptions\/([^/]+)\/resourceGroups\/([^/]+)\//i.exec(id);
  return !!m && m[1].toLowerCase() === op.subscriptionId.toLowerCase() && m[2].toLowerCase() === op.scopeRg.toLowerCase();
}

@Injectable()
export class BoxDeleteExecutor {
  private readonly log = new Logger(BoxDeleteExecutor.name);
  /** How long one attempt watches a resource Azure reports as `Deleting` before leaving it `unknown`. */
  watch = { tries: 18, intervalMs: 10_000, sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)) };

  constructor(
    private readonly ops: MongoBoxOperationsRepo,
    private readonly azure: AzureDeleteOps,
    private readonly audit: MongoAuditRepo,
    /** The ONE registry repository (OwnershipModule): the box row's removal is followed by its `vm_claims` document (§13.3). */
    private readonly registry: OwnershipRepo,
    /**
     * UI-F-011: the box's wake addresses go once its record is gone (`BOX_ADDRESS_PORT`, the @Global MtBoxAddressModule —
     * BoxOperationsModule never imports MtDomainsModule). @Optional and LAST, so the hand-built tests keep compiling; without it
     * the delete still completes and says so in a warning.
     */
    @Optional() @Inject(BOX_ADDRESS_PORT) private readonly boxAddress?: BoxAddressPort,
  ) {}

  /**
   * Inventory once (read-only), then run every unresolved step. Returns the final document. When a newer attempt took
   * the operation over (StaleAttemptError), this attempt stops without writing and returns what it had.
   */
  async run(ctx: OrgContext, op: BoxOpDoc, account: AccountRef, input: RunInput): Promise<BoxOpDoc> {
    if (op.state === 'failed' || op.state === 'completed') return op;
    // the SDK client is bound to the account's subscription: any other subscription would be read in the wrong place,
    // and a 404 there would read as "deleted" (review W4A-A4) — refused before anything is read or written
    if (account.subscriptionId.toLowerCase() !== op.subscriptionId.toLowerCase()) throw new ScopeMismatchError();
    try {
      if (!op.inventoried && !(await this.tryInventory(ctx, op, account, input))) return await this.finish(ctx, op);
      if (aggregate(op.steps) !== 'failed') {
        await this.runStep(ctx, op, VM_STEP, account, input);
        const vm = op.steps[VM_STEP];
        if (vm.status === 'removed') {
          await this.runChildren(ctx, op, account, input);
          await this.runStores(ctx, op);
        }
      }
      if (aggregate(op.steps) === 'failed') {
        // VM-terminal precedence: nothing after a failed or skipped VM step runs
        for (let i = 1; i < op.steps.length; i++) {
          if (UNRESOLVED.has(op.steps[i].status)) await this.save(ctx, op, i, { status: 'not-run' });
        }
      }
      return await this.finish(ctx, op);
    } catch (err) {
      if (err instanceof StaleAttemptError) {
        this.log.warn(`${err.message} — this attempt stops`);
        return op;
      }
      throw err;
    }
  }

  // ── inventory (Part 2 B2, Part D1) ─────────────────────────────────────────────────────────────────────────────

  /**
   * An inventory that cannot read Azure is not a VM failure: nothing was sent, so the operation stays `unknown` with a
   * placeholder VM step (Resume inventories again; Cancel stays allowed because nothing is uncertain).
   */
  private async tryInventory(ctx: OrgContext, op: BoxOpDoc, account: AccountRef, input: RunInput): Promise<boolean> {
    try {
      await this.inventory(ctx, op, account, input);
      return true;
    } catch (err) {
      if (!(err instanceof AzureOperationError)) throw err; // only an Azure answer is an observation
      const e = err;
      const vmStep = newStep('vm', rgAndName(op.vmAzureId).name, op.vmAzureId, 'delete', {
        status: 'unknown', category: e.category ?? 'unknown', notBefore: this.after(e),
        reason: 'Azure could not be read to list this box\'s parts, so nothing was deleted yet — Resume tries again',
      });
      await this.ops.write(ctx, op._id, op.owner.attempt, { steps: [vmStep] });
      op.steps = [vmStep];
      return false;
    }
  }

  private async inventory(ctx: OrgContext, op: BoxOpDoc, account: AccountRef, input: RunInput): Promise<void> {
    const { name } = rgAndName(op.vmAzureId);
    const vm = await this.azure.readVm(account, op.vmAzureId);
    const stores = () => [newStep('store-row', 'box record', null, 'store'), newStep('store-audit', 'activity log', null, 'store')];
    const vmStep = newStep('vm', name, op.vmAzureId, 'delete');
    if (!vm) {
      // gone before it could be listed: its parts cannot be discovered from it, so nothing else is deleted
      vmStep.status = 'removed';
      vmStep.reason = 'the VM was already gone, so its disks, IP and network parts could not be listed — check the resource group in Azure';
      return this.saveInventory(ctx, op, [vmStep, ...stores()]);
    }
    vmStep.identity = { instanceId: vm.vmId, tags: vm.tags };
    const refuse = (reason: string) => {
      vmStep.decision = 'skip-for-safety';
      vmStep.status = 'skipped';
      vmStep.reason = reason;
      return this.saveInventory(ctx, op, [vmStep]);
    };
    if (!vm.vmId || vm.vmId !== op.vmId) return refuse('the VM at this address was replaced since the delete started — nothing was deleted');
    if (!this.madeWithThisBox(op, vm.tags, input.orgNonce) || !inScope(op, vm.id || op.vmAzureId)) {
      return refuse('this VM no longer carries the app\'s creation marker for this box — nothing was deleted');
    }

    const steps: BoxOpStepDoc[] = [vmStep];
    let cascade = [vm.osDisk?.deleteOption, ...vm.dataDisks.map((d) => d.deleteOption), ...vm.nics.map((n) => n.deleteOption)]
      .some(isDeleteOption);
    // NIC and NSG: created WITH this box — its create id exactly (B2), not merely any app marker (review W4A-A3)
    const madeWithBox = (tags: Record<string, string>, id: string) =>
      this.madeWithThisBox(op, tags, input.orgNonce) && inScope(op, id);
    // public IP: created with the box, or later by the app for a box (`spotCreatedBy`), never for ANOTHER box
    const ownedWithBox = (tags: Record<string, string>, id: string) =>
      provenCreatedByApp(tags, input.orgNonce, op.createId ?? undefined).createdByApp && inScope(op, id);

    const seenNsg = new Set<string>();
    for (const ref of vm.nics) {
      const nic = await this.azure.readNic(account, ref.id);
      if (!nic) continue;
      const nicOk = madeWithBox(nic.tags, nic.id);
      steps.push(newStep('nic', nic.name, nic.id, nicOk ? 'delete' : 'skip-for-safety', {
        identity: { instanceId: nic.instanceId, tags: nic.tags }, reason: nicOk ? null : NOT_CREATED_BY_APP,
      }));
      for (const cfg of nic.ipConfigs) {
        if (isDeleteOption(cfg.publicIpDeleteOption)) cascade = true;
        if (!cfg.publicIpId) continue;
        const ip = await this.azure.readResource(account, 'public-ip', cfg.publicIpId);
        if (!ip) continue;
        // created with the box, or later by the app for a box ("add public IP" writes spotCreatedBy)
        const ipOk = ownedWithBox(ip.tags, ip.id);
        steps.push(newStep('public-ip', ip.name, ip.id, ipOk ? 'delete' : 'skip-for-safety', {
          identity: { instanceId: ip.instanceId, tags: ip.tags }, dependsOn: nic.id, reason: ipOk ? null : NOT_CREATED_BY_APP,
        }));
      }
      // the NIC-level NSG only — never a subnet NSG, the vnet or the subnet
      if (nic.nsgId && !seenNsg.has(nic.nsgId.toLowerCase())) {
        seenNsg.add(nic.nsgId.toLowerCase());
        const nsg = await this.azure.readResource(account, 'nsg', nic.nsgId);
        if (nsg) {
          const nsgOk = madeWithBox(nsg.tags, nsg.id);
          steps.push(newStep('nsg', nsg.name, nsg.id, nsgOk ? 'delete' : 'skip-for-safety', {
            identity: { instanceId: nsg.instanceId, tags: nsg.tags }, dependsOn: nic.id, reason: nsgOk ? null : NOT_CREATED_BY_APP,
          }));
        }
      }
    }
    if (vm.osDisk) {
      const os = await this.azure.readResource(account, 'disk', vm.osDisk.id);
      if (os) {
        // a missing id never compares equal
        const proven = !!op.createdOsDiskId && !!os.instanceId && os.instanceId === op.createdOsDiskId && inScope(op, os.id);
        steps.push(newStep('os-disk', os.name, os.id, proven ? 'delete' : 'skip-for-safety', {
          identity: { instanceId: os.instanceId, tags: os.tags },
          reason: proven ? null : 'the app has no record of creating this system disk, so it is kept — it bills until you delete it in Azure',
        }));
      }
    }
    for (const ref of vm.dataDisks) {
      const d = await this.azure.readResource(account, 'disk', ref.id);
      if (!d) continue;
      // the same rule the delete dialog shows the person before they choose (isAppDataDisk)
      const ours = isAppDataDisk(d.tags, d.id, input.orgNonce, { subscriptionId: op.subscriptionId, rg: op.scopeRg });
      const choice = op.choices.dataDisks;
      // REQ-BOX-TEMPLATE F1-01 (identity-bound choice): when the operation was accepted WITH the disks the dialog showed, the
      // choice covers exactly those identities (id + Azure instance id). A data disk present now but not in that list — one that
      // attached after the person confirmed, or a different disk at a listed address — is KEPT, never deleted, and says so. An
      // operation accepted without a list (only `keep` can be) acts as it always did.
      const listed = op.choices.dataDiskIds ?? null;
      const unlisted = ours && listed !== null && applyIdentityBoundChoice(choice === 'delete' ? 'delete' : 'keep', listed, [d])[0].decision === 'keep-unlisted';
      const decision = !ours ? 'skip-for-safety' : unlisted ? 'keep-by-choice' : choice === 'delete' ? 'delete' : 'keep-by-choice';
      steps.push(newStep('data-disk', d.name, d.id, decision, {
        identity: { instanceId: d.instanceId, tags: d.tags },
        reason: !ours ? NOT_CREATED_BY_APP
          : unlisted ? 'kept: this disk was not among the disks you were shown when you confirmed (it appeared after you confirmed), so nothing was deleted — it bills until you delete it'
          : decision === 'delete' ? null
            : choice === 'keep' ? 'kept as you chose — it bills until you delete it'
              : 'kept: this disk appeared after the delete started, so no choice covered it — it bills until you delete it',
      }));
    }
    steps.push(...stores());
    if (cascade) {
      // AC3: Azure would delete parts on its own when the VM goes, bypassing every check above
      steps[VM_STEP].status = 'failed';
      steps[VM_STEP].reason = 'this box has Azure auto-delete settings on its disks or network parts, which the app does not handle — nothing was deleted';
    }
    return this.saveInventory(ctx, op, steps);
  }

  /** Carries this box's create-box marker (Part P: `spotCreateId` = the row's `createId`, same org): the VM, NIC, NSG. */
  private madeWithThisBox(op: BoxOpDoc, tags: Record<string, string>, orgNonce: string): boolean {
    return !!op.createId && markedCreateId(tags) === op.createId && provenCreatedByApp(tags, orgNonce, op.createId).createdByApp;
  }

  private async saveInventory(ctx: OrgContext, op: BoxOpDoc, steps: BoxOpStepDoc[]): Promise<void> {
    await this.ops.write(ctx, op._id, op.owner.attempt, { steps, inventoried: true });
    op.steps = steps;
    op.inventoried = true;
  }

  // ── children, in order, each only after what it hangs off is gone (B3) ─────────────────────────────────────────

  private async runChildren(ctx: OrgContext, op: BoxOpDoc, account: AccountRef, input: RunInput): Promise<void> {
    for (const kind of CHILD_ORDER) {
      for (let i = 1; i < op.steps.length; i++) {
        const s = op.steps[i];
        if (s.kind !== kind || s.decision !== 'delete') continue;
        const parent = s.dependsOn ? op.steps.find((p) => p.kind === 'nic' && p.resourceId === s.dependsOn) : undefined;
        if (parent && parent.status !== 'removed') {
          if (parent.decision !== 'delete') {
            // the app keeps the card, so what is attached to it stays attached and cannot be deleted
            await this.save(ctx, op, i, { status: 'skipped', reason: 'it is attached to a network card the app keeps' });
          } else if (parent.status === 'failed' || parent.status === 'skipped') {
            await this.save(ctx, op, i, { status: 'failed', reason: 'not tried: the network card it is attached to was not removed' });
          }
          continue; // a parent still unresolved leaves this step planned (aggregate: unknown)
        }
        await this.runStep(ctx, op, i, account, input);
      }
    }
  }

  // ── one step through the transition table (B4) ──────────────────────────────────────────────────────────────

  private async runStep(ctx: OrgContext, op: BoxOpDoc, i: number, account: AccountRef, input: RunInput): Promise<void> {
    if (op.steps[i].decision !== 'delete' || !op.steps[i].resourceId) return;
    for (let guard = 0; guard < 6; guard++) {
      const s = op.steps[i];
      const now = new Date();
      switch (s.status) {
        case 'removed': case 'skipped': case 'kept': case 'not-run': case 'done':
          return;
        case 'failed':
          if (i === VM_STEP) return; // terminal: a retry of a failed VM delete is a NEW Delete
          // nothing is in flight for a failed step, so no earlier DELETE is uncertain any more (review W4A-N1): a
          // definitive refusal of the retry must read as a failure, not as "it may still land"
          await this.save(ctx, op, i, { status: 'planned', reason: null, pollerState: null, uncertainSince: null });
          continue;
        case 'sending': case 'sent':
          // found on resume: the process stopped before Azure's answer was recorded
          await this.save(ctx, op, i, { status: 'unknown', uncertainSince: s.uncertainSince ?? now });
          continue;
        case 'unknown':
          if (s.notBefore && s.notBefore > now) return;
          if (s.pollerState) {
            // B4 "unknown | stored poller state → resume polling": wait for THAT operation, sending nothing new
            if (await this.resumePolling(ctx, op, i, account)) return;
            continue; // the poller could not be resumed: resolve by observation instead
          }
          break;
        default: // planned
      }
      let seen: Observation | null;
      try {
        seen = await this.observe(account, s);
      } catch (err) {
        if (!(err instanceof AzureOperationError)) throw err;
        // observation unavailable: unknown, `lastMaterial` unchanged
        await this.save(ctx, op, i, { status: 'unknown', category: err.category ?? 'unknown', notBefore: this.after(err) });
        return;
      }
      if (!seen) { await this.save(ctx, op, i, { status: 'removed', reason: null, category: null, notBefore: null, pollerState: null }); return; }
      const same = instanceCheck(seen, s);
      if (same === 'replaced') {
        // the original is gone — whatever happened to it, nothing more is sent here
        await this.save(ctx, op, i, { status: 'skipped', reason: 'it was replaced by another resource of the same name since the delete started — not deleted', pollerState: null });
        return;
      }
      if (same === 'unreadable' || !this.stillProven(op, s, seen.tags, input.orgNonce)) {
        const reason = same === 'unreadable'
          ? 'Azure did not report which resource this is, so it was not deleted'
          : 'its creation marker changed since the delete started — not deleted';
        // never sent past it; but an earlier DELETE that may still land keeps the step open (the invariant above)
        await this.save(ctx, op, i, s.uncertainSince ? { status: 'unknown', reason } : { status: 'skipped', reason });
        return;
      }
      if (seen.deleting) { await this.watchDeleting(ctx, op, i, account); return; }
      let cascade: boolean;
      try {
        cascade = await this.cascadeBlocks(account, seen);
      } catch (err) {
        if (!(err instanceof AzureOperationError)) throw err;
        // the settings could not be read: nothing is sent without them
        await this.save(ctx, op, i, { status: 'unknown', category: err.category ?? 'unknown', notBefore: this.after(err) });
        return;
      }
      if (cascade) {
        // an Azure auto-delete setting appeared since the inventory (review W4A-A1): deleting this would take
        // something else with it, past every check. Never sent; an earlier uncertain DELETE is not called a failure.
        const reason = 'Azure auto-delete settings were added to this resource after the delete started, so it was not deleted';
        await this.save(ctx, op, i, s.uncertainSince ? { status: 'unknown', reason } : { status: 'failed', reason, category: 'unsupported' });
        return;
      }
      await this.send(ctx, op, i, account);
      return;
    }
  }

  /**
   * Re-check, on the fresh read, exactly what the inventory decided on (review W4A-A3): every creation marker must
   * equal the recorded one, and the kind's own proof must still hold. The OS disk is proven by identity alone.
   */
  private stillProven(op: BoxOpDoc, s: BoxOpStepDoc, tags: Record<string, string>, orgNonce: string): boolean {
    if (s.kind === 'os-disk') return true;
    const before = s.identity?.tags ?? {};
    if (MARKERS.some((m) => (tags[m] ?? null) !== (before[m] ?? null))) return false;
    if (s.kind === 'vm' || s.kind === 'nic' || s.kind === 'nsg') return this.madeWithThisBox(op, tags, orgNonce);
    if (s.kind === 'data-disk') return isAppDataDisk(tags, s.resourceId ?? '', orgNonce, { subscriptionId: op.subscriptionId, rg: op.scopeRg });
    return provenCreatedByApp(tags, orgNonce, op.createId ?? undefined).createdByApp;
  }

  private async send(ctx: OrgContext, op: BoxOpDoc, i: number, account: AccountRef): Promise<void> {
    const s = op.steps[i];
    // was an earlier DELETE of this resource already uncertain when this one goes out? (review W4A-R3-A2)
    const prior = s.uncertainSince;
    await this.save(ctx, op, i, { status: 'sending', notBefore: null, pollerState: null });
    try {
      await this.azure.deleteResource(account, DELETABLE[s.kind]!, s.resourceId!, (pollerState) =>
        this.save(ctx, op, i, { status: 'sent', uncertainSince: prior ?? new Date(), pollerState, priorUncertain: !!prior }));
    } catch (err) {
      // only an Azure answer is classified; a journal or programming error ends this attempt with the journal still
      // saying `sending`/`sent`, which the next attempt resolves by observation (review W4A-A6)
      if (!(err instanceof AzureOperationError)) throw err;
      await this.recordDeleteError(ctx, op, i, err as AzureOperationError & { phase?: DeletePhase }, !!prior);
      return;
    }
    await this.save(ctx, op, i, { status: 'removed', reason: null, category: null, pollerState: null });
  }

  /** Resume a stored poller. true = the step reached a recorded outcome; false = no usable poller, observe instead. */
  private async resumePolling(ctx: OrgContext, op: BoxOpDoc, i: number, account: AccountRef): Promise<boolean> {
    const s = op.steps[i];
    await this.save(ctx, op, i, { status: 'sent' });
    try {
      await this.azure.resumeDelete(account, DELETABLE[s.kind]!, s.resourceId!, s.pollerState!);
    } catch (err) {
      if (!(err instanceof AzureOperationError)) throw err;
      const e = err as AzureOperationError & { phase?: DeletePhase };
      if (e.phase === 'terminal') {
        await this.recordDeleteError(ctx, op, i, e, !!s.priorUncertain);
        return true;
      }
      if (isTemporaryRefusal(e)) {
        // throttled or unreachable for now (review W4A-R2): the operation can still be followed — keep the poller and
        // honour Azure's Retry-After, never re-sending a DELETE that is merely slow to report. A READ-ONLY look at
        // the resource still settles it when it is provably gone, so repeated refusals cannot hold it open (W4A-R3-A1).
        let seen: Observation | null | undefined;
        try {
          seen = await this.observe(account, s);
        } catch (err2) {
          if (!(err2 instanceof AzureOperationError)) throw err2;
        }
        if (seen === null) {
          await this.save(ctx, op, i, { status: 'removed', reason: null, category: null, pollerState: null, notBefore: null });
        } else if (seen && instanceCheck(seen, s) === 'replaced') {
          await this.save(ctx, op, i, { status: 'skipped', reason: 'it was replaced by another resource of the same name since the delete started — not deleted', pollerState: null });
        } else {
          await this.save(ctx, op, i, { status: 'unknown', category: e.category ?? 'unknown', notBefore: this.after(e) });
        }
        return true;
      }
      // the stored operation can no longer be followed (its status address expired or is refused): observe instead
      await this.save(ctx, op, i, { status: 'unknown', pollerState: null, category: e.category ?? 'unknown' });
      return false;
    }
    await this.save(ctx, op, i, { status: 'removed', reason: null, category: null, pollerState: null });
    return true;
  }

  /**
   * The B4 rows for a DELETE that did not end in success. `priorUncertain`: an EARLIER DELETE of this resource was
   * already uncertain when the failed one went out — its outcome is not settled by this one's.
   */
  private async recordDeleteError(ctx: OrgContext, op: BoxOpDoc, i: number, e: AzureOperationError & { phase?: DeletePhase },
    priorUncertain: boolean): Promise<void> {
    const material: BoxOpMaterial = { category: e.category ?? 'unknown', status: e.status ?? null, code: e.azureCode ?? null, at: new Date() };
    const uncertain = op.steps[i].uncertainSince;
    if (e.phase === 'terminal' && priorUncertain) {
      // a RE-send that ended unsuccessfully says nothing about the earlier DELETE, which may still land (W4A-R3-A2)
      await this.save(ctx, op, i, { status: 'unknown', lastMaterial: material, category: material.category, pollerState: null, notBefore: this.after(e) });
    } else if (e.phase === 'terminal') {
      // B4 "sent | LRO terminal failure → failed": the only DELETE ran and ended — nothing is uncertain any more
      await this.save(ctx, op, i, { status: 'failed', lastMaterial: material, category: material.category, reason: e.message, pollerState: null, uncertainSince: null });
    } else if (e.phase === 'poll') {
      // B4 "sent | polling lost": Azure accepted the DELETE; a broken wait proves nothing (review W4A-A5)
      await this.save(ctx, op, i, { status: 'unknown', uncertainSince: uncertain ?? new Date(), category: material.category, notBefore: this.after(e) });
    } else if (isTemporaryRefusal(e)) {
      await this.save(ctx, op, i, { status: 'unknown', uncertainSince: uncertain ?? new Date(), category: material.category, notBefore: this.after(e) });
    } else if (priorUncertain) {
      // a rejected RE-send never turns an earlier, uncertain DELETE into a failure: it may still land. "Re-send" means
      // an earlier DELETE may have gone out — not merely that an earlier READ failed (W4A-R4-A3)
      await this.save(ctx, op, i, { status: 'unknown', lastMaterial: material, category: material.category, notBefore: this.after(e) });
    } else {
      await this.save(ctx, op, i, { status: 'failed', lastMaterial: material, category: material.category, reason: e.message ?? 'the delete failed' });
    }
  }

  /** Azure reports the resource as `Deleting`: watch it for a bounded time (B4 "unknown | … Deleting → sent"). */
  private async watchDeleting(ctx: OrgContext, op: BoxOpDoc, i: number, account: AccountRef): Promise<void> {
    await this.save(ctx, op, i, { status: 'sent', uncertainSince: op.steps[i].uncertainSince ?? new Date() });
    for (let t = 0; t < this.watch.tries; t++) {
      await this.watch.sleep(this.watch.intervalMs);
      let seen: Observation | null;
      try {
        seen = await this.observe(account, op.steps[i]);
      } catch (err) {
        if (!(err instanceof AzureOperationError)) throw err;
        continue;
      }
      if (!seen) { await this.save(ctx, op, i, { status: 'removed', reason: null, category: null, pollerState: null }); return; }
      if (instanceCheck(seen, op.steps[i]) === 'replaced') {
        await this.save(ctx, op, i, { status: 'skipped', reason: 'it was replaced by another resource of the same name since the delete started — not deleted', pollerState: null });
        return;
      }
      if (!seen.deleting) break;
    }
    await this.save(ctx, op, i, { status: 'unknown' });
  }

  /**
   * A fresh read of one step's resource: identity, markers and whether Azure is deleting it. Nothing else is read
   * here, so a failing read of some OTHER resource can never hide that this one is gone or replaced (W4A-R4-A2).
   */
  private async observe(account: AccountRef, s: BoxOpStepDoc): Promise<Observation | null> {
    const deleting = (p: string | null) => (p ?? '').toLowerCase() === 'deleting';
    if (s.kind === 'vm') {
      const vm = await this.azure.readVm(account, s.resourceId!);
      return vm ? { instanceId: vm.vmId, tags: vm.tags, deleting: deleting(vm.provisioningState), vm } : null;
    }
    if (s.kind === 'nic') {
      const nic = await this.azure.readNic(account, s.resourceId!);
      return nic ? { instanceId: nic.instanceId, tags: nic.tags, deleting: deleting(nic.provisioningState), nic } : null;
    }
    const r = await this.azure.readResource(account, s.kind === 'public-ip' ? 'public-ip' : s.kind === 'nsg' ? 'nsg' : 'disk', s.resourceId!);
    return r ? { instanceId: r.instanceId, tags: r.tags, deleting: deleting(r.provisioningState) } : null;
  }

  /**
   * Would deleting this step's resource make Azure delete something else too (an auto-delete setting, AC3)? Judged on
   * the SAME snapshot whose identity and markers just passed (W4A-R5-A1) — the target is never read a second time, so
   * a replacement cannot slip in between the identity check and this one. The only extra reads are the VM's network
   * cards, which are other resources: for the VM, its disks' and NIC references' settings plus each NIC's public-IP
   * setting; for a NIC, its own public-IP setting.
   */
  private async cascadeBlocks(account: AccountRef, seen: Observation): Promise<boolean> {
    if (seen.vm) {
      const vm = seen.vm;
      if ([vm.osDisk?.deleteOption, ...vm.dataDisks.map((d) => d.deleteOption), ...vm.nics.map((n) => n.deleteOption)].some(isDeleteOption)) return true;
      for (const ref of vm.nics) {
        const nic = await this.azure.readNic(account, ref.id);
        if (nic?.ipConfigs.some((c) => isDeleteOption(c.publicIpDeleteOption))) return true;
      }
      return false;
    }
    if (seen.nic) return seen.nic.ipConfigs.some((c) => isDeleteOption(c.publicIpDeleteOption));
    return false;
  }

  private after(e: AzureOperationError | null | undefined): Date | null {
    return e?.retryAfterMs ? new Date(Date.now() + e.retryAfterMs) : null;
  }

  // ── our own records, only after the VM is confirmed gone (B5) ───────────────────────────────────────────────

  private async runStores(ctx: OrgContext, op: BoxOpDoc): Promise<void> {
    for (let i = 0; i < op.steps.length; i++) {
      const s = op.steps[i];
      if (s.decision !== 'store' || s.status === 'done' || s.status === 'skipped') continue;
      try {
        if (s.kind === 'store-row') {
          const r = await this.ops.removeRowAndIdle(ctx, op.boxId, op._id, op.vmId);
          // UI-F-011: the row's transaction has committed; its wake addresses go with it, with the caller's ctx (the same one this
          // step audits with). `gone` too: a Resume after a removal whose step was not saved still releases them (idempotent).
          // Never for `replaced`: the address then belongs to the replacement VM. Never throws, so the step's outcome is unchanged.
          if (r !== 'replaced') await releaseDeletedBoxAddresses(this.boxAddress, ctx, op.vmAzureId, `box operation ${op._id}`, this.log);
          // §13.3 / §13.11 (OP-26): the delete ends with the removal of the VM's registry document, in this same
          // bookkeeping step, so a later adopt of the address (by any organization) meets an absent document and not a
          // dead box's record. Idempotent — a Resume re-running the step is harmless; a throw lands in the catch below
          // ("Resume finishes it"). A replacement VM's row means the record belongs to the replacement: nothing is removed.
          if (r !== 'replaced') {
            const vmStep = op.steps[VM_STEP];
            const registryResult = await this.registry.removeOnBoxDelete(ctx, op.vmAzureId.toLowerCase(), vmStep?.identity?.instanceId ?? (op.vmId || null));
            if (registryResult === 'kept-op') this.log.warn(`box operation ${op._id}: the registry document of ${op.vmAzureId} was left in place — an ownership operation is unfinished on it`);
            else this.log.debug(`box operation ${op._id}: registry record ${registryResult}`);
          }
          await this.save(ctx, op, i, r === 'replaced'
            ? { status: 'skipped', reason: 'the box record now belongs to a replacement VM, so it and its idle settings were kept' }
            : { status: 'done', reason: null, category: null });
        } else {
          await this.audit.append(ctx, {
            actorUserId: op.actorUserId, action: 'delete',
            detail: `delete result: ${describeSteps(op)}`,
            vmAzureId: op.vmAzureId, providerEventId: `box-op:${op._id}:result`,
          });
          await this.save(ctx, op, i, { status: 'done', reason: null, category: null });
        }
      } catch (err) {
        if (err instanceof StaleAttemptError) throw err;
        this.log.error(`box operation ${op._id}: ${s.kind} failed: ${(err as Error).message}`);
        await this.save(ctx, op, i, { status: 'failed', category: 'database', reason: 'the app could not update its own records; Resume finishes it' });
      }
    }
  }

  private async finish(ctx: OrgContext, op: BoxOpDoc): Promise<BoxOpDoc> {
    const state = aggregate(op.steps);
    const open = isOpen(state, op.acknowledged);
    // a failed operation and the release of its fence land together (review W4A-A7), or neither does
    if (state === 'failed') await this.ops.closeFailed(ctx, op, op.owner.attempt, {});
    else await this.ops.write(ctx, op._id, op.owner.attempt, { state, open });
    op.state = state;
    op.open = open;
    return op;
  }

  private async save(ctx: OrgContext, op: BoxOpDoc, i: number, patch: Partial<BoxOpStepDoc>): Promise<void> {
    const next = { ...op.steps[i], ...patch };
    await this.ops.write(ctx, op._id, op.owner.attempt, { [`steps.${i}`]: next });
    op.steps[i] = next;
  }
}

function describeSteps(op: BoxOpDoc): string {
  return op.steps
    .filter((s) => s.decision !== 'store')
    .map((s) => `${s.kind} ${s.name}: ${s.status}`)
    .join('; ');
}

/** Is a step's last failure one only a person can fix (Part R stops on it)? */
export function isPermanentFailure(m: BoxOpMaterial | null): boolean {
  if (!m) return false;
  return (m.status !== null && PERMANENT_STATUSES.has(m.status)) || m.code === 'AuthorizationFailed' || m.code === 'ScopeLocked';
}

/** The API/UI view of an operation, with exactly the owner actions allowed right now. */
export function toBoxOperationV1(op: BoxOpDoc, registered: boolean): BoxOperationV1 {
  const vm = op.steps[VM_STEP];
  const parts = op.steps.filter((s) => s.decision !== 'store');
  const storesSettled = op.steps.filter((s) => s.decision === 'store').every((s) => s.status === 'done' || s.status === 'skipped');
  const cancellable = !!vm && (vm.status === 'planned' || (vm.status === 'unknown' && !vm.uncertainSince));
  const failedParts = parts.filter((s) => s.status === 'failed' || s.status === 'not-run').length;
  const storeFailed = op.steps.some((s) => s.decision === 'store' && s.status === 'failed');
  const left = parts.filter((s) => s.status === 'kept' || s.status === 'skipped').length;
  const leftNote = left ? ` ${left} part(s) were kept and may still bill — see the list.` : '';
  const allowed = {
    resume: op.open && op.state !== 'failed' && !registered,
    cancel: op.open && !registered && cancellable,
    acknowledge: op.state === 'partial-failed' && !op.acknowledged && !registered && storesSettled,
  };
  // the "what next" sentence is DERIVED from `allowed`, so the text never points at a button that is not there
  // (W6 review B7-N1: an acknowledged result still said "Resume tries again")
  const next = (resumeText: string): string =>
    registered ? ' A try is running now.'
      : allowed.resume ? ` ${resumeText}`
      : op.acknowledged ? ' You accepted these leftovers; they keep billing until you delete them in Azure.'
      : '';
  let summary: string;
  if (op.state === 'completed') summary = `Deleted ${op.boxName}.${leftNote}${vm?.reason ? ` Note: ${vm.reason}.` : ''}`;
  else if (op.state === 'partial-failed') {
    summary = `${op.boxName}'s VM is deleted, but ${failedParts ? `${failedParts} part(s) could not be removed and may still bill` : 'the app could not update its own records'}.${next('Resume tries again.')}${leftNote}`;
    if (failedParts && storeFailed) summary += ' The app also could not update its own records.';
  } else if (op.state === 'unknown') summary = `Deleting ${op.boxName} is not finished: Azure has not confirmed every step yet.${next('Resume checks again.')}`;
  else if (op.state === 'failed') summary = `${op.boxName} was not deleted. ${vm?.reason ?? ''}`.trim();
  else summary = `Deleting ${op.boxName} in Azure…`;
  return {
    id: op._id, kind: 'delete', boxId: op.boxId, boxName: op.boxName, state: op.state,
    choices: { dataDisks: op.choices.dataDisks ?? null },
    steps: op.steps.map((s) => ({ kind: s.kind, name: s.name, decision: s.decision, status: s.status, reason: s.reason, category: s.category, monthlyCost: s.monthlyCost })),
    createdAt: op.createdAt.toISOString(), updatedAt: op.updatedAt.toISOString(),
    acknowledged: op.acknowledged, seenAt: op.seenAt ? op.seenAt.toISOString() : null,
    autoRetry: { count: op.autoRetry.count, nextAt: op.autoRetry.nextAt ? op.autoRetry.nextAt.toISOString() : null, stoppedReason: op.autoRetry.stoppedReason },
    allowed,
    summary,
  };
}
