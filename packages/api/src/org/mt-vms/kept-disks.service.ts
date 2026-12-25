import { randomUUID } from 'node:crypto';
import { AzureDiskService } from '../../azure/azure-disk.service';
import { BadRequestException, ConflictException, Inject, Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import type { ConfirmKeptDiskDeleteGoneResultV1, DeleteKeptDiskResultV1, KeptDiskStatusV1, KeptDiskV1, KeptDisksViewV1, ReleaseKeptDiskHoldResultV1 } from '@idlezero/contracts';
import type { AccountRef } from '../../azure/azure-credential';
import { AzureDeleteOps, type DeletePhase, type ResourceInventory } from '../../azure/azure-delete-ops.service';
import { AzureOperationError, safeAzureMessage } from '../../azure/azure-error';
import { NOT_CREATED_BY_APP, provenCreatedByApp } from '../../azure/creation-provenance';
import { RetailPricesService } from '../../pricing/retail-prices.service';
import { MtAzureCredentialFactory } from '../mt-reconcile/mt-azure-credential.factory';
import type { OrgContext } from '../org.service';
import { MongoAccountsRepo, type AccountDoc } from '../repos/accounts.repo';
import { MongoAuditRepo } from '../repos/audit.repo';
import { MongoBoxOperationsRepo } from '../repos/box-operations.repo';
import { trustedScopeFromContext } from '../trusted-org-scope';
import { placementFits } from './kept-disk-placement';
import { BoxTemplatesRepo } from '../mt-box-templates/box-templates.repo';
import { KeptDiskReservation, OPERATOR_RELEASE_RESIDUAL, operatorReleaseOffer, type DiskReading } from '../mt-box-templates/kept-disk-reservation.service';
import type { KeptDiskHoldDoc } from '../mt-box-templates/box-template.types';

/**
 * KEPT DISKS (LIFE-1 Part D2/D3/D5, owner decisions DISKS=CHOOSE, REUSE=ATTACH).
 *
 * A kept disk is a data disk THE APP CREATED (Part P creation marker) lying UNATTACHED in an account's resource group —
 * usually left by a Delete that kept it. The list is read live from Azure per account; the delete re-reads the disk and
 * refuses unless it is still the app's, still unattached and still the instance the person named. Nothing here deletes
 * or touches a disk the app did not create.
 */
const ID_SHAPE = /^\/subscriptions\/([^/]+)\/resourceGroups\/([^/]+)\/providers\/Microsoft\.Compute\/disks\/([^/]+)$/i;

/** Azure reports the resource `Deleting` (its provisioning state) — a delete is in progress. */
export function isDeleting(d: ResourceInventory): boolean {
  return (d.provisioningState ?? '').toLowerCase() === 'deleting';
}

export function isKept(d: ResourceInventory, orgNonce: string): boolean {
  return !d.attachedTo && (d.diskState ?? '').toLowerCase() === 'unattached' && provenCreatedByApp(d.tags, orgNonce).createdByApp;
}

/**
 * Which operator way out the Kept disks card may OFFER for a held disk (design §3.2 (e)) — computed from the hold and the disk
 * the list ALREADY read, with no extra Azure read, by the SAME rule the release route applies (`operatorReleaseOffer`). It means
 * "offered", never "will succeed": the fresh read at the press still decides.
 *  - `release`: an `unconfirmed` attach hold (create or standalone) whose abort window has passed, on a disk that reads unattached;
 *  - `confirm-gone`: a delete hold whose acceptance was not recorded (do-not-reuse), the one case a person is told to act on;
 *  - null otherwise (an ordinary in-flight hold clears itself).
 */
export function operatorActionOffered(
  hold: Pick<KeptDiskHoldDoc, 'purpose' | 'submittedAt' | 'operations' | 'doNotReuse'>, d: ResourceInventory, now: Date,
): 'release' | 'confirm-gone' | null {
  if (hold.purpose === 'delete') return hold.doNotReuse ? 'confirm-gone' : null;
  const offer = operatorReleaseOffer(hold, now, { state: 'present', deleting: isDeleting(d), provisioningState: d.provisioningState ?? null, attachedTo: d.attachedTo ?? null });
  return offer.offered ? 'release' : null;
}

@Injectable()
export class KeptDisksService {
  private readonly log = new Logger(KeptDisksService.name);

  constructor(
    private readonly accounts: MongoAccountsRepo,
    private readonly creds: MtAzureCredentialFactory,
    private readonly azure: AzureDeleteOps,
    private readonly ops: MongoBoxOperationsRepo,
    private readonly rates: RetailPricesService,
    private readonly audit: MongoAuditRepo,
    private readonly disks: AzureDiskService,
    // REQ-BOX-TEMPLATE (design §3.2 "Kept-disk reservation"): one holder per disk instance across a template start, an attach and a
    // delete. @Optional and LAST (the hand-built unit tests construct this positionally) with an explicit `@Inject`; production DI
    // always supplies it and test/box-templates-wired-adversarial.e2e-spec.ts pins it — an absent one would let every attach and
    // delete run un-held, which reads exactly like today's behaviour and so would never be noticed.
    @Optional() @Inject(KeptDiskReservation) private readonly reservation?: KeptDiskReservation,
    // REQ-BOX-TEMPLATE T8 (design §3.1, R06): the writer of a template reference's `gone` state — called only once the app's own
    // delete path has confirmed the disk gone. @Optional and last, like the reservation above (hand-built unit tests omit it).
    @Optional() @Inject(BoxTemplatesRepo) private readonly templates?: BoxTemplatesRepo,
  ) {}

  /** The ARM id of the disk's hold, or null: acquired AFTER ownership/identity checks and BEFORE any Azure write. 409 DISK_HELD otherwise. */
  private async holdFor(ctx: OrgContext, purpose: 'attach' | 'delete', acct: AccountDoc, disk: { id: string; instanceId: string | null }, holder: string, targetVm: string | null): Promise<KeptDiskHoldDoc | null> {
    if (!this.reservation) return null;
    if (!disk.instanceId) throw new ConflictException('Azure did not report this disk\'s instance id, so it cannot be held safely — try again');
    return this.reservation.acquire(ctx, { diskId: disk.id, instanceId: disk.instanceId, accountId: acct._id, holder, purpose, targetVm });
  }

  /** The release that follows a SETTLED outcome. A failure to release is logged — the sweeper settles an unreleased hold by a read. */
  private async releaseHold(ctx: OrgContext, hold: KeptDiskHoldDoc | null): Promise<void> {
    if (!hold || !this.reservation) return;
    await this.reservation.release(ctx, hold._id).catch((err: unknown) => {
      this.log.error(`kept-disk hold ${hold._id} could not be released (${(err as Error).message}) — the sweeper settles it by a read`);
    });
  }

  /**
   * The templates that pointed at this disk instance now read `gone`. The disk is ALREADY gone, so a failure here must not turn a
   * finished delete into an error: it is logged (loudly) and the template stays `available` — harmless, because Start again reads
   * the disk live and answers "gone" itself; this write only makes that answer durable.
   */
  private async markTemplatesGone(ctx: OrgContext, diskId: string, instanceId: string): Promise<void> {
    if (!this.templates) return;
    try {
      await this.templates.markReferencesGoneForDisk(ctx, diskId.toLowerCase(), instanceId);
    } catch (err) {
      this.log.error(`kept disk ${diskId} (${instanceId}) is gone but its templates could not be marked gone (${(err as Error).message}) — Start again still reads the disk live`);
    }
  }

  /** Every account's kept disks; an account that cannot be read is listed as unavailable, never silently dropped. */
  async list(ctx: OrgContext): Promise<KeptDisksViewV1> {
    const view: KeptDisksViewV1 = { disks: [], unavailable: [] };
    for (const acct of await this.accounts.list(ctx)) {
      if (!acct.scopeRg) {
        // boxes are only ever created in a granted resource group; one that is no longer set must not hide disks a
        // Delete kept for it (review W5-E2) — say so instead of showing nothing
        if (await this.ops.accountKeptDisks(ctx, acct._id)) {
          view.unavailable.push({ accountId: acct._id, accountName: acct.name, reason: 'this account has no resource group set, so the disks kept for it cannot be listed' });
        }
        continue;
      }
      try {
        const account = await this.refFor(ctx, acct);
        const kept = (await this.azure.listDisksInGroup(account, acct.scopeRg)).filter((d) => isKept(d, acct.spOrgNonce));
        const origins = await this.ops.keptFrom(ctx, kept.map((d) => ({ id: d.id, instanceId: d.instanceId })));
        for (const d of kept) {
          const row = await this.toView(acct, d, origins.get(d.id.toLowerCase()) ?? null);
          // REQ-BOX-TEMPLATE: "held by <purpose> since <t>" — the hold on THIS instance of the disk (a template start re-attaching
          // it, an attach, a delete; a delete whose acceptance was not recorded stays held until Azure reads the disk gone)
          const held = (await this.reservation?.heldBy(ctx, d.id))?.find((h) => h.instanceId === d.instanceId);
          if (held) row.heldBy = { purpose: held.purpose, since: held.since.toISOString(), operatorAction: operatorActionOffered(held, d, new Date()) };
          view.disks.push(row);
        }
      } catch (err) {
        this.log.warn(`kept disks: account ${acct._id} could not be read: ${safeAzureMessage(err)}`);
        view.unavailable.push({ accountId: acct._id, accountName: acct.name, reason: safeAzureMessage(err) });
      }
    }
    return view;
  }

  /**
   * Delete one kept disk (Part D3). The id must lie in one of this org's accounts' resource group; the person's typed
   * name must match; and a FRESH read must show it still the app's, still unattached. The delete itself follows the
   * box delete's rules: Azure's confirmation is `deleted`; an accepted but unconfirmed delete is `accepted`, never a
   * claimed success; a refusal is an error with its reason.
   */
  async delete(ctx: OrgContext, diskId: string, confirmName: string, instanceId: string): Promise<DeleteKeptDiskResultV1> {
    const { acct, account } = await this.accountForDisk(ctx, diskId);
    const disk = await this.azure.readResource(account, 'disk', diskId);
    if (!disk) throw new NotFoundException('no such disk');
    if (confirmName !== disk.name) throw new BadRequestException('the typed name does not match the disk — nothing was deleted');
    if (!disk.instanceId || disk.instanceId !== instanceId) {
      throw new ConflictException('this is not the disk you looked at (it was replaced by another of the same name) — nothing was deleted');
    }
    if (!provenCreatedByApp(disk.tags, acct.spOrgNonce).createdByApp) throw new ConflictException(NOT_CREATED_BY_APP);
    if (disk.attachedTo || (disk.diskState ?? '').toLowerCase() !== 'unattached') {
      throw new ConflictException('this disk is attached to a box (or being attached) — it was not deleted');
    }
    // REQ-BOX-TEMPLATE: one holder per disk instance — a template start or an attach that holds this disk makes the delete 409
    // DISK_HELD before anything is sent; and while this delete is open, nothing else may take the disk.
    const hold = await this.holdFor(ctx, 'delete', acct, { id: diskId, instanceId: disk.instanceId }, `disk-delete:${randomUUID()}`, null);
    let result: DeleteKeptDiskResultV1;
    try {
      // `submitted` is set durably BEFORE the call (a crash right after leaves a hold the sweeper settles by READING the disk)
      const fenced = hold && this.reservation
        ? <T>(write: () => Promise<T>) => this.reservation!.runFencedWrite(ctx, hold, write)
        : <T>(write: () => Promise<T>) => write();
      await fenced(() => this.azure.deleteResource(account, 'disk', diskId, async () => undefined));
      result = { state: 'deleted', note: 'Azure confirmed the disk is deleted; it no longer bills.' };
      await this.releaseHold(ctx, hold); // Azure's own terminal success: the outcome is settled, nothing is left to read back
      await this.markTemplatesGone(ctx, diskId, instanceId); // AFTER Azure confirmed this instance deleted — never on an unconfirmed `accepted`
    } catch (err) {
      const e = err as AzureOperationError & { phase?: DeletePhase };
      if (!(err instanceof AzureOperationError) || e.phase !== 'poll') {
        // A refusal Azure ANSWERED (an HTTP status on the initial request, or an operation it ran to a failed end) proves the
        // delete did not take effect, so the hold goes. A broken connection proves nothing — the request may have arrived — so
        // the hold stays and the sweeper settles it by reading the disk (a delete whose acceptance was not recorded is never
        // released for reuse until the disk reads gone, R8-01).
        const answered = err instanceof AzureOperationError && ((e.phase === 'send' && typeof e.status === 'number') || e.phase === 'terminal');
        if (answered) await this.releaseHold(ctx, hold);
        throw err;
      }
      // Azure took the delete but the wait broke off: say exactly that, never "deleted". The hold STAYS until the disk reads gone.
      result = { state: 'accepted', note: 'Azure accepted the delete but has not confirmed it yet — refresh in a minute to check.' };
    }
    await this.audit.append(ctx, { actorUserId: ctx.userId, action: 'kept-disk-deleted', detail: `${disk.name} (${result.state})`, vmAzureId: diskId });
    return result;
  }

  /**
   * LIFE-1 W6: what Azure says about THE disk instance a person deleted — the evidence the Kept disks card uses after an
   * `accepted` delete, instead of the kept list (which a disk also leaves when attached or unmarked). Read-only; scoped
   * exactly like the delete (this org's accounts' subscription AND resource group). A read that fails is an error, and
   * so is a disk without an instance id: neither "same" nor "different" can be shown then. A disk this org did not create
   * is not described at all.
   */
  async status(ctx: OrgContext, diskId: string, instanceId: string): Promise<KeptDiskStatusV1> {
    const { acct, account } = await this.accountForDisk(ctx, diskId);
    const disk = await this.azure.readResource(account, 'disk', diskId);
    if (!disk) return { state: 'gone', attachedTo: null }; // an exact 404 (readResource throws on anything else)
    // only a disk THIS org created is described (review W6-G1): two orgs may reach the same resource group. For any
    // other disk the answer is limited to what the requested instance's absence proves — the same "gone" an empty
    // address gives — so its existence, identity and attachment are never revealed.
    if (!provenCreatedByApp(disk.tags, acct.spOrgNonce).createdByApp) {
      if (disk.instanceId && disk.instanceId !== instanceId) return { state: 'gone', attachedTo: null };
      throw new NotFoundException('no such kept disk in this organization');
    }
    if (!disk.instanceId) throw new ConflictException('Azure did not report this disk\'s identity, so whether it was deleted cannot be told yet');
    if (disk.instanceId !== instanceId) return { state: 'gone', attachedTo: null }; // a new disk now holds the id
    if (isDeleting(disk)) return { state: 'deleting', attachedTo: null };
    return { state: 'present', attachedTo: disk.attachedTo ?? null };
  }

  // ── the two ways out of a stuck hold (design §3.2 (e); REQ-BOX-TEMPLATE T6) ──────────────────────────────────────────────────────
  /**
   * The hold on THIS disk instance and a FRESH, identity-bound read of the disk — the evidence both operator actions decide on.
   * Tenant scope first (the id must lie in one of this org's accounts' resource group: 400 malformed / 404 elsewhere), then the
   * hold (404 when this org holds nothing on that instance), then Azure. A read that fails, or that cannot say which instance it
   * saw, is `unreadable` — logged, and never treated as "gone" or "unattached". A different instance at the address is "gone"
   * for the instance the hold names (the same identity rule as `status`); a disk this org did not create is not described.
   */
  private async holdAndFreshDisk(ctx: OrgContext, diskId: string, instanceId: string): Promise<{ hold: KeptDiskHoldDoc; reading: DiskReading }> {
    const { acct, account } = await this.accountForDisk(ctx, diskId);
    const hold = (await this.reservation?.heldBy(ctx, diskId))?.find((h) => h.instanceId === instanceId);
    if (!hold) throw new NotFoundException('no such hold on that disk');
    let disk: ResourceInventory | null;
    try {
      disk = await this.azure.readResource(account, 'disk', diskId);
    } catch (err) {
      this.log.warn(`kept-disk hold ${hold._id}: the fresh disk read failed: ${safeAzureMessage(err)}`);
      return { hold, reading: { state: 'unreadable' } };
    }
    if (!disk) return { hold, reading: { state: 'gone' } };
    if (!disk.instanceId) return { hold, reading: { state: 'unreadable' } }; // identity unknown: neither "same" nor "different" can be shown
    if (disk.instanceId !== instanceId) return { hold, reading: { state: 'gone' } }; // a new disk now holds the address
    if (!provenCreatedByApp(disk.tags, acct.spOrgNonce).createdByApp) throw new NotFoundException('no such hold on that disk');
    const diskState = (disk.diskState ?? '').toLowerCase();
    if (!diskState) return { hold, reading: { state: 'unreadable' } }; // attached or not cannot be told
    return {
      hold,
      reading: { state: 'present', deleting: isDeleting(disk), provisioningState: disk.provisioningState ?? null, attachedTo: disk.attachedTo ?? (diskState === 'unattached' ? null : `(disk state: ${disk.diskState})`) },
    };
  }

  /**
   * "Release this hold": the audited OPERATOR RELEASE of an `unconfirmed` attach hold. `KeptDiskReservation.operatorRelease` decides
   * (the abort window since `submitted`, the disk unattached and not Deleting, never a delete hold) and writes the audit row that
   * names the residual; a refusal is a 409 with its reason and changes nothing.
   */
  async releaseHoldByOperator(ctx: OrgContext, diskId: string, instanceId: string): Promise<ReleaseKeptDiskHoldResultV1> {
    const { hold, reading } = await this.holdAndFreshDisk(ctx, diskId, instanceId);
    await this.reservation!.operatorRelease(ctx, hold._id, reading);
    return { released: true, residual: OPERATOR_RELEASE_RESIDUAL };
  }

  /** "I deleted it in Azure": clears a DELETE hold, only when the fresh read shows that instance gone. Audited by the reservation. */
  async confirmDeleteGone(ctx: OrgContext, diskId: string, instanceId: string): Promise<ConfirmKeptDiskDeleteGoneResultV1> {
    const { hold, reading } = await this.holdAndFreshDisk(ctx, diskId, instanceId);
    await this.reservation!.confirmDeleteGone(ctx, hold._id, reading); // accepted only when the fresh identity-bound read showed the disk gone
    await this.markTemplatesGone(ctx, diskId, hold.instanceId);
    return { cleared: true };
  }

  /**
   * Part D4: attach a kept disk to an EXISTING box. The caller (a box action) already passed the box's org/ownership
   * re-gate and holds its registration, so no delete of the box can start meanwhile. The disk must lie in this
   * account's subscription and resource group, still be a kept disk the app created, and fit the box's placement.
   */
  async attachToBox(ctx: OrgContext, acct: AccountDoc, account: AccountRef, box: { azureId: string; name: string; resourceGroup: string }, diskId: string): Promise<void> {
    const where = ID_SHAPE.exec(diskId);
    if (!where) throw new BadRequestException('diskId must be a disk resource id');
    const rg = acct.scopeRg ?? box.resourceGroup;
    if (where[1].toLowerCase() !== acct.subscriptionId.toLowerCase() || where[2].toLowerCase() !== rg.toLowerCase()) {
      throw new NotFoundException('no such disk in this account\'s resource group');
    }
    const vm = await this.azure.readVm(account, box.azureId);
    if (!vm) throw new NotFoundException('the box\'s VM is not in Azure — refresh the box list');
    const disk = await this.azure.readResource(account, 'disk', diskId);
    if (!disk) throw new NotFoundException('no such disk');
    if (!isKept(disk, acct.spOrgNonce)) throw new ConflictException('that disk is not a kept disk the app created, or it is attached');
    const fit = placementFits(disk, { location: vm.location, zones: vm.zones });
    if (!fit.ok) throw new ConflictException(`that disk cannot be attached to this box: ${fit.reason}`);
    // REQ-BOX-TEMPLATE: held from here until the attach is read back as landed (or proven not to have) — a template start or a delete
    // of the same disk gets 409 DISK_HELD instead of racing this write
    const hold = await this.holdFor(ctx, 'attach', acct, { id: diskId, instanceId: disk.instanceId }, `disk-attach:${randomUUID()}`, box.azureId);
    try {
      const send = () => this.disks.attachExistingDisk(account, box.resourceGroup, box.name, diskId);
      if (hold && this.reservation) await this.reservation.runFencedWrite(ctx, hold, send);
      else await send();
      await this.releaseHold(ctx, hold); // attachExistingDisk returns only after it read the disk in the VM's disk list
    } catch (err) {
      if (!hold) throw err;
      // An error does not say whether the PATCH landed. Read the VM back: the disk in its list means the attach DID land, so the
      // outcome is settled and the hold goes; anything else leaves the hold in place (the request may still complete late — the
      // sweeper settles it by a read, and an attach with no recorded acceptance is released only by an audited operator action).
      const landed = await this.azure.readVm(account, box.azureId).then((v) => !!v && v.dataDisks.some((d) => d.id.toLowerCase() === diskId.toLowerCase()), () => false);
      if (!landed) throw err;
      this.log.warn(`kept disk ${disk.name}: the attach reported an error but the VM's disk list shows the disk attached — settled by read-back`);
      await this.releaseHold(ctx, hold);
    }
    await this.audit.append(ctx, { actorUserId: ctx.userId, action: 'disk-attached-existing', detail: `kept disk ${disk.name}`, vmAzureId: box.azureId });
  }

  /**
   * Part D5: can a NEW box (regional, in `region`) be created with this kept disk? Checked before any billable step;
   * a refusal names the reason. Returns the disk's instance id, which the create re-checks just before attaching.
   */
  async assertUsableForNewBox(ctx: OrgContext, acct: AccountDoc, diskId: string, region: string): Promise<{ instanceId: string }> {
    const where = ID_SHAPE.exec(diskId);
    if (!where) throw new BadRequestException('existingDataDiskId must be a disk resource id');
    if (where[1].toLowerCase() !== acct.subscriptionId.toLowerCase() || !acct.scopeRg || where[2].toLowerCase() !== acct.scopeRg.toLowerCase()) {
      throw new BadRequestException('that disk is not in this account\'s resource group');
    }
    const disk = await this.azure.readResource(await this.refFor(ctx, acct), 'disk', diskId);
    if (!disk) throw new BadRequestException('that disk no longer exists');
    if (!isKept(disk, acct.spOrgNonce)) throw new BadRequestException('that disk is not a kept disk the app created, or it is attached');
    const fit = placementFits(disk, { location: region, zones: [] }); // a new box is created regional
    if (!fit.ok) throw new BadRequestException(`that disk cannot be attached to the new box: ${fit.reason}`);
    if (!disk.instanceId) throw new BadRequestException('Azure did not report this disk\'s instance id — try again');
    // the create re-checks THIS instance right before attaching it (review W5-F1): minutes pass in between
    return { instanceId: disk.instanceId };
  }

  private async toView(acct: AccountDoc, d: ResourceInventory, origin: { boxName: string; operationId: string; at: Date } | null): Promise<KeptDiskV1> {
    let monthlyCost: number | null = null;
    let currency: string | null = null;
    if (d.sku && d.sizeGiB && d.location) {
      try {
        const rate = await this.rates.getDiskMonthly(d.sku, d.sizeGiB, d.location);
        if (rate) { monthlyCost = rate.rate; currency = rate.currency; }
      } catch (err) {
        this.log.warn(`kept disks: no price for ${d.sku}/${d.sizeGiB}GiB in ${d.location}: ${safeAzureMessage(err)}`); // unknown, never $0
      }
    }
    return {
      id: d.id, name: d.name, instanceId: d.instanceId, accountId: acct._id, accountName: acct.name, sizeGiB: d.sizeGiB, sku: d.sku,
      region: d.location, zones: d.zones, monthlyCost, currency,
      fromBox: origin ? { name: origin.boxName, operationId: origin.operationId } : null,
      keptSince: origin ? origin.at.toISOString() : null,
      deleting: isDeleting(d),
    };
  }

  /** The org account whose subscription AND resource group hold this disk id; anything else is "not here" (404). */
  private async accountForDisk(ctx: OrgContext, diskId: string): Promise<{ acct: AccountDoc; account: AccountRef }> {
    const where = ID_SHAPE.exec(diskId);
    if (!where) throw new BadRequestException('the disk id must be a disk resource id');
    const acct = (await this.accounts.list(ctx)).find((a) =>
      a.subscriptionId.toLowerCase() === where[1].toLowerCase() && !!a.scopeRg && a.scopeRg.toLowerCase() === where[2].toLowerCase());
    if (!acct) throw new NotFoundException('no such disk');
    return { acct, account: await this.refFor(ctx, acct) };
  }

  private refFor(ctx: OrgContext, acct: AccountDoc): Promise<AccountRef> {
    return this.creds.toAccountRef(trustedScopeFromContext(ctx), acct);
  }
}
