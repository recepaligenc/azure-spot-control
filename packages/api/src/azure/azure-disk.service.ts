import { createResourceId, journalCreateWrite, type CreateWriteJournal } from './azure-create-operation';
import { Injectable, Logger } from '@nestjs/common';
import { randomBytes } from 'crypto';
import { ComputeManagementClient } from '@azure/arm-compute';
import type { VmDisk, VmSnapshot } from '@spot/contracts';
import { assertInGrantScope, type GrantScope } from '../org/capabilities/grant-scope';
import { AccountRef, credentialFor } from './azure-credential';
import { azureOperationError, safeAzureMessage, SafeAzureError } from './azure-error';
import { creationMarkerTags, isAppDataDisk, NOT_CREATED_BY_APP, provenCreatedByApp } from './creation-provenance';
import { assertLiveTagWriteAllowed } from './live-tag-write-gate';
import {
  LedgerSendRefusedError, classifyThrownError, tagIntent,
  type LedgerToken, type WriteAnswer,
} from '../org/ownership/ownership-ledger';
import { OwnershipWriteAnswerError, assertLedgerToken } from './ownership-write-token';
import { MANAGED_BY_VALUE, TAG, resourceGroupFromId } from './vm-tags';
import { carriesOrgClaim, foreignOwnershipTag, managedByApp, tagHoldsExactly, withOrgClaim } from './spot-org-gate';

/** /subscriptions/…/resourceGroups/{rg}/…/{name} → { rg, name }. */
function splitId(id: string): { rg: string; name: string } {
  return { rg: resourceGroupFromId(id), name: id.split('/').pop() ?? '' };
}

/** The lowest LUN not already in use by the VM's data disks. */
/** A GET that answers null for 404 and rethrows anything else (a refusal or a fault is never "absent"). */
async function getOrNull<T>(p: Promise<T>): Promise<T | null> {
  try {
    return await p;
  } catch (err) {
    if ((err as { statusCode?: number }).statusCode === 404) return null;
    throw err;
  }
}

function nextFreeLun(dataDisks: ReadonlyArray<{ lun?: number }>): number {
  const used = new Set(dataDisks.map((d) => d.lun));
  let lun = 0;
  while (used.has(lun)) lun++;
  return lun;
}

/** Map Azure's disk encryption type to the contract enum. Undefined ⇒ platform-managed (Azure's always-on
 *  default — a managed disk is never unencrypted at rest). Pure + exported for unit testing. */
export function mapDiskEncryption(type: string | undefined): VmDisk['encryption'] {
  switch (type) {
    case 'EncryptionAtRestWithCustomerKey':
      return 'customer';
    case 'EncryptionAtRestWithPlatformAndCustomerKeys':
      return 'double';
    case 'EncryptionAtRestWithPlatformKey':
    case undefined:
      return 'platform';
    default:
      return 'unknown';
  }
}

/**
 * Per-account Azure DISK + SNAPSHOT operations (S3 stateful). Wired to @azure/arm-compute; the ARM calls
 * run against real subscriptions at runtime, but every unit/e2e test injects a mocked client (no live hit).
 * Every error is sanitized via safeAzureMessage (§5.3). All mutations are ⛔ owner-gated at the call site.
 *
 * Cost is NOT computed here — vms.service enriches monthlyCost via the existing RetailPrices service
 * (R1.5), so this stays a pure Azure-IO boundary.
 */
/** The disk tag update's initial request is aborted after 30 s (§13.4 step 2: the connection closes). */
const DISK_TAG_REQUEST_ABORT_MS = 30_000;
/** One attempt polls an accepted tag update for at most this long; a longer operation continues through a successor. */
const DISK_TAG_POLL_MAX_MS = 120_000;

/** Polling an ACCEPTED disk tag update was interrupted; the entry stays `accepted` with its stored poller (§13.4). */
export class DiskTagPollPendingError extends SafeAzureError {
  constructor(public readonly diskName: string) {
    super(`tag update on disk ${diskName} was accepted but polling was interrupted — it is still running; a successor resumes it`);
    this.name = 'DiskTagPollPendingError';
  }
}

@Injectable()
export class AzureDiskService {
  private readonly logger = new Logger(AzureDiskService.name);

  /**
   * `noRetry` builds the client for a LEDGERED write: the SDK pipeline retries a 5xx / 408 / 429 on its own, and a retry
   * is a SECOND send made after the ledger's `issueBy` check (design §13.4 step 2) that no entry records. A ledgered write
   * is sent once; a failed send is an answer the ledger classifies, and the operation's own retry rule decides what next.
   */
  private clientFor(account: AccountRef, opts?: { noRetry?: boolean }): ComputeManagementClient {
    return new ComputeManagementClient(credentialFor(account), account.subscriptionId, opts?.noRetry ? { retryOptions: { maxRetries: 0 } } : undefined);
  }

  /**
   * The VM's disks (OS + data), read from its storage profile. monthlyCost left null (enriched by the caller).
   * With `proof`, each DATA disk also says whether the app created it (`isAppDataDisk`, the rule a Delete applies).
   */
  async listDisks(account: AccountRef, rg: string, vmName: string,
    proof?: { orgNonce: string | undefined; scope: { subscriptionId: string; rg: string } }): Promise<VmDisk[]> {
    try {
      const client = this.clientFor(account);
      const vm = await client.virtualMachines.get(rg, vmName);
      const out: VmDisk[] = [];
      const osDisk = vm.storageProfile?.osDisk;
      const osId = osDisk?.managedDisk?.id;
      if (osId) {
        const ref = splitId(osId);
        const d = await client.disks.get(ref.rg, ref.name);
        out.push({ id: osId, name: ref.name, role: 'os', sizeGiB: d.diskSizeGB ?? 0, sku: d.sku?.name ?? 'unknown', lun: null, monthlyCost: null, currency: 'USD', encryption: mapDiskEncryption(d.encryption?.type), ephemeral: false, zones: d.zones ?? [] });
      } else if (osDisk?.diffDiskSettings?.option === 'Local') {
        // EPHEMERAL OS disk: a LOCAL SSD (not a managed disk → no id), so it never appeared above. It's free,
        // but its contents are WIPED whenever the VM deallocates — a critical footgun for scale-to-zero. Surface
        // it explicitly (monthlyCost 0 = genuinely free local storage, not the "deallocated VM is free" fallacy).
        out.push({ id: `${vmName}-osdisk-ephemeral`, name: `${osDisk.name ?? `${vmName}-osdisk`} (ephemeral)`, role: 'os', sizeGiB: osDisk.diskSizeGB ?? 0, sku: 'Ephemeral (local SSD)', lun: null, monthlyCost: 0, currency: 'USD', encryption: 'platform', ephemeral: true });
      }
      for (const dd of vm.storageProfile?.dataDisks ?? []) {
        const id = dd.managedDisk?.id;
        if (!id) continue;
        const ref = splitId(id);
        const d = await client.disks.get(ref.rg, ref.name);
        out.push({
          id, name: ref.name, role: 'data', sizeGiB: d.diskSizeGB ?? dd.diskSizeGB ?? 0, sku: d.sku?.name ?? 'unknown', lun: dd.lun ?? null,
          monthlyCost: null, currency: 'USD', encryption: mapDiskEncryption(d.encryption?.type), ephemeral: false, zones: d.zones ?? [],
          ...(proof ? { createdByApp: isAppDataDisk(d.tags ?? {}, id, proof.orgNonce, proof.scope) } : {}),
          // REQ-BOX-TEMPLATE F1-01: Azure's per-instance id of THIS disk, so the delete dialog's choice binds to the disk it SAW.
          // Taken from the read above (no extra call); absent when Azure did not report it — the web then treats the disk as not chosen.
          ...(d.uniqueId ? { instanceId: d.uniqueId } : {}),
        });
      }
      return out;
    } catch (err) {
      throw azureOperationError('list disks', err); // typed: a refused read is named (W23R2-01)
    }
  }

  /** Grow a disk (grow-only; caller validates newSizeGiB > current). LRO. ⛔ gated. */
  async growDisk(account: AccountRef, diskRg: string, diskName: string, newSizeGiB: number): Promise<void> {
    try {
      const client = this.clientFor(account);
      const disk = await client.disks.get(diskRg, diskName);
      if ((disk.diskSizeGB ?? 0) >= newSizeGiB) throw new Error('disk can only grow (Azure rejects shrink)');
      await client.disks.beginUpdateAndWait(diskRg, diskName, { diskSizeGB: newSizeGiB });
    } catch (err) {
      throw azureOperationError('grow disk', err); // typed: the route names the step and cause (W23-02)
    }
  }

  /** Create a new managed data disk + attach it at the next free LUN. The disk inherits the managedBy tag. LRO. ⛔ gated.
   *  Concurrency (codex): the disk is created ONCE (unique name), then attached via a refetch→PATCH→verify retry so a
   *  concurrent attach can't silently drop our entry / collide on a LUN; if we ultimately cannot commit the attach,
   *  the freshly-created disk is DELETED so it never orphans and bills silently.
   *  DOCUMENTED LIMITATION (codex, accepted): this is NOT a linearizable/distributed guarantee — a stale concurrent VM
   *  PATCH could still land just after our verify and remove this disk from dataDisks, and the cleanup is best-effort.
   *  A strict guarantee needs a per-VM lock or an ETag/conditional update. Accepted because this op is owner-gated
   *  (GATE-D) and effectively single-operator/low-concurrency; the retry+verify+cleanup removes the silent-orphan and
   *  lost-attach failure modes, which were the real risks. */
  async attachDisk(account: AccountRef, rg: string, vmName: string, sizeGiB: number, sku: string, orgNonce?: string, extraTags?: Record<string, string>, journal?: CreateWriteJournal, intend?: (name: string, id: string) => Promise<void>): Promise<void> {
    const client = this.clientFor(account);
    let diskName: string | null = null;
    let createdId: string | undefined;
    try {
      const seed = await client.virtualMachines.get(rg, vmName);
      // UNIQUE disk name (codex): a deterministic `${vmName}-data-${lun}` would UPSERT over an orphan disk left by a
      // prior detach(deleteDisk=false) when the same LUN is reused — silently clobbering its data. The random suffix
      // guarantees a fresh disk; the name is bounded to Azure's 80-char limit by truncating the VM-name prefix.
      const tail = `-data-${nextFreeLun(seed.storageProfile?.dataDisks ?? [])}-${randomBytes(4).toString('hex')}`;
      diskName = `${vmName.slice(0, Math.max(1, 80 - tail.length))}${tail}`;
      // An upsert by name would ADOPT an existing disk and stamp it as ours; a collision is refused, never overwritten
      // (owner rule: nothing the app did not create may be deleted — LIFE-1 Part P). diskName stays set only for a
      // disk this call created, so the cleanup below can never reach a pre-existing one.
      if (await getOrNull(client.disks.get(rg, diskName))) {
        const taken = diskName;
        diskName = null;
        throw new SafeAzureError(`a disk named "${taken}" already exists in ${rg} — never overwritten`);
      }
      await intend?.(diskName, createResourceId(account, rg, 'Microsoft.Compute', 'disks', diskName));
      if (journal) await journalCreateWrite(account, createResourceId(account, rg, 'Microsoft.Compute', 'disks', diskName!), 'create', journal, () => client.disks.beginCreateOrUpdate(rg, diskName!, {
        location: seed.location ?? '',
        sku: { name: sku as never },
        diskSizeGB: sizeGiB,
        creationData: { createOption: 'Empty' },
        // stamp spotOrg (when multi-tenant) so this disk's COST is attributed to the org in a shared subscription
        // (the billed-actuals query filters by spotOrg) — not just managedBy (codex billed-isolation completeness).
        // extraTags FIRST so the isolation claims always win (create-box passes spotCreateId provenance — R3-M4)
        tags: { ...extraTags, [TAG.managedBy]: MANAGED_BY_VALUE, ...(orgNonce ? { [TAG.spotOrg]: orgNonce } : {}), ...creationMarkerTags(orgNonce) },
      }));
      else await client.disks.beginCreateOrUpdateAndWait(rg, diskName, {
        location: seed.location ?? '',
        sku: { name: sku as never },
        diskSizeGB: sizeGiB,
        creationData: { createOption: 'Empty' },
        // stamp spotOrg (when multi-tenant) so this disk's COST is attributed to the org in a shared subscription
        // (the billed-actuals query filters by spotOrg) — not just managedBy (codex billed-isolation completeness).
        // extraTags FIRST so the isolation claims always win (create-box passes spotCreateId provenance — R3-M4)
        tags: { ...extraTags, [TAG.managedBy]: MANAGED_BY_VALUE, ...(orgNonce ? { [TAG.spotOrg]: orgNonce } : {}), ...creationMarkerTags(orgNonce) },
      });
      createdId = (await client.disks.get(rg, diskName)).id;

      // attach with optimistic-concurrency retry: read fresh state, recompute a free LUN, narrow-PATCH, then VERIFY
      // our disk landed. A concurrent attach that clobbered our PATCH is caught by the verify and retried.
      for (let attempt = 0; attempt < 4; attempt++) {
        const fresh = await client.virtualMachines.get(rg, vmName);
        const existing = fresh.storageProfile?.dataDisks ?? [];
        if (existing.some((d) => d.managedDisk?.id === createdId)) return; // already attached (a prior attempt won)
        const dataDisks = [...existing, { lun: nextFreeLun(existing), createOption: 'Attach' as const, managedDisk: { id: createdId } }];
        if (journal) await journalCreateWrite(account, createResourceId(account, rg, 'Microsoft.Compute', 'virtualMachines', vmName), 'create', journal, () => client.virtualMachines.beginUpdate(rg, vmName, { storageProfile: { dataDisks } }));
        else await client.virtualMachines.beginUpdateAndWait(rg, vmName, { storageProfile: { dataDisks } }); // narrow PATCH
        const after = await client.virtualMachines.get(rg, vmName);
        if ((after.storageProfile?.dataDisks ?? []).some((d) => d.managedDisk?.id === createdId)) return; // committed
      }
      throw new Error('could not attach the disk after repeated concurrent retries');
    } catch (err) {
      // cleanup: never leave a created-but-unattached disk orphaned (it would bill silently)
      if (diskName && createdId) {
        try {
          const stillUnattached = !(await client.virtualMachines.get(rg, vmName)).storageProfile?.dataDisks?.some((d) => d.managedDisk?.id === createdId);
          if (stillUnattached) {
            if (journal) await journalCreateWrite(account, createResourceId(account, rg, 'Microsoft.Compute', 'disks', diskName!), 'delete', journal, () => client.disks.beginDelete(rg, diskName!));
            else await client.disks.beginDeleteAndWait(rg, diskName);
          }
        } catch {
          /* best-effort cleanup — the original error is what we surface */
        }
      }
      if (err instanceof SafeAzureError) throw err; // an already-safe refusal (name collision) surfaces verbatim
      throw azureOperationError('attach disk', err); // typed for the create route (test-box readiness F3)
    }
  }

  /**
   * LIFE-1 Part D4/D5: attach an EXISTING disk (a kept disk the caller already validated) to a VM, at the next free LUN,
   * by a narrow VM update with the same optimistic-concurrency verify as `attachDisk`. Creates nothing (no spend). The
   * attachment is `deleteOption: Detach`, so deleting that VM later never takes the disk with it — and a failed create
   * that attached it only detaches it again when its compensation deletes the VM. Azure refusing (the disk was attached
   * elsewhere meanwhile) surfaces as a typed error.
   */
  async attachExistingDisk(account: AccountRef, rg: string, vmName: string, diskId: string, journal?: CreateWriteJournal): Promise<void> {
    const client = this.clientFor(account);
    try {
      for (let attempt = 0; attempt < 4; attempt++) {
        const fresh = await client.virtualMachines.get(rg, vmName);
        const existing = fresh.storageProfile?.dataDisks ?? [];
        if (existing.some((d) => (d.managedDisk?.id ?? '').toLowerCase() === diskId.toLowerCase())) return;
        const dataDisks = [...existing, { lun: nextFreeLun(existing), createOption: 'Attach' as const, managedDisk: { id: diskId }, deleteOption: 'Detach' as const }];
        if (journal) await journalCreateWrite(account, createResourceId(account, rg, 'Microsoft.Compute', 'virtualMachines', vmName), 'create', journal, () => client.virtualMachines.beginUpdate(rg, vmName, { storageProfile: { dataDisks } }));
        else await client.virtualMachines.beginUpdateAndWait(rg, vmName, { storageProfile: { dataDisks } }); // narrow PATCH
        const after = await client.virtualMachines.get(rg, vmName);
        if ((after.storageProfile?.dataDisks ?? []).some((d) => (d.managedDisk?.id ?? '').toLowerCase() === diskId.toLowerCase())) return;
      }
      throw new Error('could not attach the disk after repeated concurrent retries');
    } catch (err) {
      throw azureOperationError('attach the kept disk', err);
    }
  }

  /** Stamp the per-org spotOrg tag on a VM's MANAGED disks (adoption: so their COST is attributed to the org —
   *  the billed-actuals query filters by spotOrg). Best-effort merge per disk; ephemeral OS disks (no managed disk)
   *  are skipped (they don't bill). Idempotent: a disk already carrying this nonce is left untouched. ⛔ LIVE. */
  /**
   * `scope` is REQUIRED, not optional (codex 2026-07-27). A managed disk may live in a DIFFERENT resource group
   * from its VM — `dRg` below is read from the disk's own id — so a VM-scoped adopt could stamp a disk in a group
   * the operator never granted, using a credential (a subscription-scoped SP) that really was allowed to do it.
   * Every individual call was authorised; the ESCAPE was in what we chose to call. Making the parameter optional
   * would leave the same hole one forgetful caller away.
   *
   * OWNERSHIP LEDGER (design §13.4, AC1): the stamp is an ownership write, so it REQUIRES a ledger token and refuses
   * without one before reading anything. Each disk that is written gets its own ledger entry (`disk-tags`): intent →
   * deadline check → `beginUpdate` → the serialized poller stored as `accepted` → polled to a terminal status → a fresh
   * read verifies the claim. The update is a read-modify-write of the disk's WHOLE tag map (`withOrgClaim(existing)`),
   * so a tag another actor adds between our read and our write is dropped — a stated residual (design §11), bounded for
   * our own writers by the per-VM mutex and not removable here (the disk Update API has no tags-only merge).
   */
  async stampOrgOnVmDisks(account: AccountRef, rg: string, vmName: string, orgNonce: string, scope: GrantScope, token: LedgerToken): Promise<void> {
    assertLedgerToken(token, 'stampOrgOnVmDisks');
    const client = this.clientFor(account, { noRetry: true }); // reads AND the ledgered write: see clientFor
    const disks = await this.listDisks(account, rg, vmName);
    const refused: string[] = []; // children another owner holds — left exactly as they are, reported after the loop
    for (const d of disks) {
      if (d.ephemeral || !d.id.includes('/disks/')) continue; // ephemeral/local OS disk → no managed disk to tag
      // Refuse the whole operation rather than skipping: a silently skipped child leaves a half-stamped VM that
      // reads as adopted, and the operator is never told which resource sat outside their scope.
      assertInGrantScope(d.id, scope);
      const dRg = resourceGroupFromId(d.id);
      const dName = d.id.split('/').pop() ?? d.name;
      const existing = (await client.disks.get(dRg, dName)).tags ?? {};
      // skip only when BOTH tags are already correct — the billed filter ANDs managedBy + spotOrg, so a disk with the
      // nonce but a missing/wrong managedBy would still be excluded (codex). Re-stamp both otherwise.
      if (carriesOrgClaim(existing, orgNonce)) continue;
      // codex 2026-10-21 F3: attachment and grant scope do not make a disk this org's — one carrying another org's
      // nonce or another tool's marker keeps its tags (the ownership-tag invariant); the others are still stamped.
      if (foreignOwnershipTag(existing, orgNonce)) { refused.push(dName); continue; }
      // ⛔ GATE-D — a LIVE disk TAG mutation (re-stamp managedBy/spotOrg on an existing managed disk). Default-OFF
      // ALLOW_LIVE_TAG_WRITES → throws here, ZERO SDK tag write fires (the no-azure-vm-mutations rule covers disk tags too).
      assertLiveTagWriteAllowed('stampOrgOnDisks');
      await this.writeDiskTags(client, dRg, dName, d.id, withOrgClaim(existing, orgNonce), orgNonce, token);
    }
    if (refused.length) {
      throw new SafeAzureError(`not re-tagged — another owner's tag is on disk ${refused.join(', ')}; its cost stays with that owner`);
    }
  }

  /**
   * One ledgered disk tag write (§13.4): intent → `mayIssue` → `beginUpdate` (NOT `beginUpdateAndWait`) → `accepted` with
   * `poller.toString()` as soon as Azure accepts the request → poll to terminal → verify by a fresh read.
   *   · `beginUpdate` throws before acceptance: the answer is classified from the error (a status → `rejected`/`unknown`
   *     by `classifyThrownError`; no status → `unknown`). A crash AFTER acceptance and BEFORE the poller is stored leaves
   *     the entry `issuing` — read later as `unknown` (OP-17).
   *   · the poller is already done when `beginUpdate` returns (a synchronous 200): there is nothing to resume, so the
   *     entry goes `issuing → landed` without an `accepted` step.
   *   · polling is interrupted (abort, network): the entry stays `accepted` with its stored poller; the attempt stops
   *     (`DiskTagPollPendingError`) and a successor resumes it with `resumeDiskTagPoller`.
   *   · the operation reaches a terminal `failed`/`canceled` status: `rejected` (the tags update did not apply).
   */
  private async writeDiskTags(client: ComputeManagementClient, dRg: string, dName: string, diskId: string, tags: Record<string, string>, orgNonce: string, token: LedgerToken): Promise<void> {
    const ticket = await token.recordIntent({ kind: 'disk-tags', resourceId: diskId.toLowerCase(), intent: tagIntent('Update', tags) });
    if (!ticket.mayIssue()) {
      await ticket.recordUnsent();
      throw new LedgerSendRefusedError(ticket);
    }
    ticket.handOff();
    let poller: Awaited<ReturnType<ComputeManagementClient['disks']['beginUpdate']>>;
    try {
      poller = await client.disks.beginUpdate(dRg, dName, { tags }, { abortSignal: AbortSignal.timeout(DISK_TAG_REQUEST_ABORT_MS) });
    } catch (err) {
      const answer = classifyThrownError(err);
      this.logger.warn(`disk tag update on ${dName}: ${answer.state === 'unknown' ? `no answer (${answer.reason})` : `answered ${answer.state}`}: ${safeAzureMessage(err)}`);
      await ticket.recordAnswer(answer);
      throw new OwnershipWriteAnswerError(`tag update on disk ${dName} ${answer.state === 'unknown' ? 'got no usable answer' : 'was refused'} — ${answer.state === 'unknown' ? 'its outcome is unknown' : 'nothing was applied'}`, answer, ticket.seq);
    }
    if (poller.isDone()) {
      await ticket.recordAnswer({ state: 'landed' });
    } else {
      await ticket.recordAccepted(poller.toString());
      const outcome = await this.pollDiskTagUpdate(poller, dName);
      await ticket.recordAnswer(outcome);
      if (outcome.state !== 'landed') {
        throw new OwnershipWriteAnswerError(`tag update on disk ${dName} ended without applying (${outcome.state === 'rejected' ? 'the operation failed' : 'unknown'})`, outcome, ticket.seq);
      }
    }
    await ticket.issuedAtRecorded();
    // STEP 4 (§13.4): a fresh read confirms the claim by the shared ownership read rule
    const after = (await client.disks.get(dRg, dName)).tags ?? {};
    if (!carriesOrgClaim(after, orgNonce)) throw new SafeAzureError(`tag update on disk ${dName} landed but the claim could not be confirmed on a fresh read`);
    await ticket.recordVerified({ rule: 'carriesOrgClaim', claimedByUs: true, tagNames: Object.keys(tags) });
  }

  /**
   * Poll an accepted tag update to its terminal status. A terminal `failed` / `canceled` operation is `rejected` (it did
   * not apply); an interruption (our own abort, a network error while polling) is NOT an answer — the operation is still
   * running at Azure, so the entry stays `accepted` and `DiskTagPollPendingError` stops this attempt.
   */
  private async pollDiskTagUpdate(poller: { pollUntilDone(o?: { abortSignal?: AbortSignal }): Promise<unknown>; getOperationState(): { status: string } }, dName: string): Promise<WriteAnswer> {
    try {
      await poller.pollUntilDone({ abortSignal: AbortSignal.timeout(DISK_TAG_POLL_MAX_MS) });
      return { state: 'landed' };
    } catch (err) {
      const status = poller.getOperationState().status;
      if (status === 'failed' || status === 'canceled') return { state: 'rejected', reason: 'lro-failed' };
      this.logger.warn(`disk tag update on ${dName}: polling interrupted (${status}): ${safeAzureMessage(err)}`);
      throw new DiskTagPollPendingError(dName);
    }
  }

  /**
   * RESUME a stored disk-tag poller (`op.writes[].poller`, written by `recordAccepted`) to its terminal status (§13.4,
   * §13.6.6). Sends no write: `resumeFrom` restores the stored state and the SDK only polls the operation's status URL —
   * which is why it needs no ledger token and no GATE-D check. The caller records the returned answer with
   * `ticketFromEntry(...).recordAnswer(...)`. Interrupted polling throws `DiskTagPollPendingError` (the entry stays
   * `accepted`). The disk's name and group are the entry's `resourceId`, not the poller's.
   */
  async resumeDiskTagPoller(account: AccountRef, dRg: string, dName: string, serializedPoller: string): Promise<WriteAnswer> {
    if (typeof serializedPoller !== 'string' || serializedPoller.length === 0) throw new Error('resumeDiskTagPoller: a stored poller state is required');
    const client = this.clientFor(account);
    const poller = await client.disks.beginUpdate(dRg, dName, {}, { resumeFrom: serializedPoller, abortSignal: AbortSignal.timeout(DISK_TAG_REQUEST_ABORT_MS) });
    if (poller.isDone()) return poller.getOperationState().status === 'succeeded' ? { state: 'landed' } : { state: 'rejected', reason: 'lro-failed' };
    return this.pollDiskTagUpdate(poller, dName);
  }

  /**
   * Detach a data disk from the VM; optionally delete it (else it orphans + bills). Never the OS disk. LRO. ⛔ gated.
   * The delete happens ONLY for a disk that carries the app's creation marker (BOX-PROV-01, LIFE-1 Part P): a disk of an
   * adopted box, or one attached from outside the app, is detached as asked and KEPT, and the result says why.
   */
  async detachDisk(account: AccountRef, rg: string, vmName: string, diskId: string, deleteDisk: boolean, orgNonce?: string): Promise<{ deleted: boolean; reason?: string }> {
    try {
      const client = this.clientFor(account);
      const vm = await client.virtualMachines.get(rg, vmName);
      const before = vm.storageProfile?.dataDisks ?? [];
      const kept = before.filter((d) => d.managedDisk?.id !== diskId);
      if (kept.length === before.length) throw new Error('disk is not an attached data disk of this VM');
      await client.virtualMachines.beginUpdateAndWait(rg, vmName, { storageProfile: { dataDisks: kept } }); // narrow PATCH
      if (!deleteDisk) return { deleted: false };
      const ref = splitId(diskId);
      const disk = await client.disks.get(ref.rg, ref.name); // re-read: the marker decides, never the attachment
      const proof = provenCreatedByApp(disk.tags as Record<string, string> | undefined, orgNonce);
      if (!proof.createdByApp) return { deleted: false, reason: NOT_CREATED_BY_APP };
      await client.disks.beginDeleteAndWait(ref.rg, ref.name);
      return { deleted: true };
    } catch (err) {
      throw azureOperationError('detach disk', err); // typed (W23-02)
    }
  }

  /** Snapshots of this VM's disks that we manage (tagged managedBy + vm). monthlyCost left null (enriched by caller).
   *  When `orgNonce` is given (multi-tenant), the list ALSO FAILS CLOSED on the per-org `spotOrg` tag (codex): a
   *  same-RG/same-name snapshot from another org (or an unclaimed one) sharing the subscription is excluded — so
   *  the caller's restore/delete membership check can never reach a foreign snapshot.
   *
   *  WHERE IT LOOKS (GRANT-1, 2026-10-08). An express account bound to one resource group holds the snapshot read in
   *  THAT group only, so it is asked about that group (`listByResourceGroup`); a subscription-wide list would be a
   *  read its role does not include. The filters below are unchanged and still decide membership — a foreign
   *  snapshot inside the bound group is dropped exactly as before. Name-clash safety never depended on this list:
   *  create and restore GET their exact destination first, and snapshot names are unique per group. Disclosed
   *  consequence: a snapshot someone moves to another group drops out of this box's list for such an account. Every
   *  other account keeps the subscription-wide list. */
  async listSnapshots(account: AccountRef, rg: string, vmName: string, orgNonce?: string): Promise<VmSnapshot[]> {
    try {
      const client = this.clientFor(account);
      const out: VmSnapshot[] = [];
      const bound = account.listingPolicy;
      const snapshots = bound ? client.snapshots.listByResourceGroup(bound.resourceGroup) : client.snapshots.list();
      for await (const s of snapshots) {
        const tags = (s.tags ?? {}) as Record<string, string>;
        // isolation: ours (managedBy) AND this VM (name + rg disambiguate same-name VMs across RGs — codex)
        if (!managedByApp(tags) || tags['spot-vm'] !== vmName || tags['spot-rg'] !== rg) continue;
        // per-org isolation (multi-tenant): a snapshot must carry THIS org's nonce — fail closed if requested
        if (orgNonce !== undefined && !tagHoldsExactly(tags, TAG.spotOrg, orgNonce)) continue;
        out.push({
          id: s.id ?? s.name ?? '',
          name: s.name ?? '',
          createdAt: s.timeCreated?.toISOString() ?? '',
          sizeGiB: s.diskSizeGB ?? 0,
          source: tags['spot-disk'] === 'data' ? 'data' : 'os',
          billingModel: s.incremental ? 'incremental' : 'full',
          monthlyCost: null,
          currency: 'USD',
          state: s.provisioningState === 'Succeeded' ? 'ready' : 'creating',
          consistency: 'crash',
        });
      }
      return out;
    } catch (err) {
      throw azureOperationError('list snapshots', err); // typed: a refused read is named (W23R2-01)
    }
  }

  /** Incremental, crash-consistent snapshot of the VM's OS or a data disk. Inherits managedBy + vm tags. LRO. ⛔ gated.
   *  When `orgNonce` is given (multi-tenant), the snapshot is STAMPED with the per-org `spotOrg` tag so a later
   *  org-scoped listSnapshots can isolate it from other orgs sharing the subscription (codex). */
  async createSnapshot(account: AccountRef, rg: string, vmName: string, source: 'os' | 'data', name: string, orgNonce?: string): Promise<void> {
    try {
      const client = this.clientFor(account);
      const vm = await client.virtualMachines.get(rg, vmName);
      const diskId = source === 'os' ? vm.storageProfile?.osDisk?.managedDisk?.id : vm.storageProfile?.dataDisks?.[0]?.managedDisk?.id;
      if (!diskId) throw new Error(`no ${source} disk to snapshot`);
      if (await getOrNull(client.snapshots.get(rg, name))) {
        throw new SafeAzureError(`a snapshot named "${name}" already exists in ${rg} — never overwritten`); // LIFE-1 Part P
      }
      await client.snapshots.beginCreateOrUpdateAndWait(rg, name, {
        location: vm.location ?? '',
        creationData: { createOption: 'Copy', sourceResourceId: diskId },
        incremental: true,
        tags: { [TAG.managedBy]: MANAGED_BY_VALUE, 'spot-vm': vmName, 'spot-rg': rg, 'spot-disk': source, ...(orgNonce ? { [TAG.spotOrg]: orgNonce } : {}), ...creationMarkerTags(orgNonce) },
      });
    } catch (err) {
      if (err instanceof SafeAzureError) throw err;
      throw azureOperationError('create snapshot', err); // typed (W23-02)
    }
  }

  /** Restore: create a NEW managed disk from a snapshot (never in-place). 'swap-os' (disk swap) is NOT done here —
   *  it needs the VM deallocated + a safety snapshot first; this returns the new disk id for the caller to attach/swap. LRO. ⛔ gated. */
  async restoreSnapshot(account: AccountRef, rg: string, location: string, snapshotId: string, newDiskName: string, orgNonce?: string): Promise<string> {
    try {
      const client = this.clientFor(account);
      if (await getOrNull(client.disks.get(rg, newDiskName))) {
        throw new SafeAzureError(`a disk named "${newDiskName}" already exists in ${rg} — never overwritten`); // LIFE-1 Part P
      }
      await client.disks.beginCreateOrUpdateAndWait(rg, newDiskName, {
        location,
        creationData: { createOption: 'Copy', sourceResourceId: snapshotId },
        // stamp spotOrg (multi-tenant) so the restored disk's COST is attributed to the org (billed filters by spotOrg)
        tags: { [TAG.managedBy]: MANAGED_BY_VALUE, ...(orgNonce ? { [TAG.spotOrg]: orgNonce } : {}), ...creationMarkerTags(orgNonce) },
      });
      const d = await client.disks.get(rg, newDiskName);
      return d.id ?? '';
    } catch (err) {
      if (err instanceof SafeAzureError) throw err;
      throw azureOperationError('restore snapshot', err); // typed (W23-02)
    }
  }

  /** Create a managed disk from a snapshot (clone-from-snapshot). Returns the new disk id. ⛔ LIVE. */
  async createDiskFromSnapshot(account: AccountRef, rg: string, name: string, snapshotId: string, region: string, orgNonce?: string): Promise<string> {
    try {
      const client = this.clientFor(account);
      if (await getOrNull(client.disks.get(rg, name))) {
        throw new SafeAzureError(`a disk named "${name}" already exists in ${rg} — never overwritten`); // LIFE-1 Part P
      }
      const disk = await client.disks.beginCreateOrUpdateAndWait(rg, name, {
        location: region,
        creationData: { createOption: 'Copy', sourceResourceId: snapshotId },
        tags: { [TAG.managedBy]: MANAGED_BY_VALUE, ...(orgNonce ? { [TAG.spotOrg]: orgNonce } : {}), ...creationMarkerTags(orgNonce) },
      });
      return disk.id ?? '';
    } catch (err) {
      if (err instanceof SafeAzureError) throw err;
      throw azureOperationError('create disk from snapshot', err); // typed (W23-02)
    }
  }

  /** Change a managed disk's SKU tier (Premium ↔ StandardSSD ↔ Standard). Azure limits tier changes to
   *  2×/day per disk (the caller surfaces that). LRO. ⛔ gated. */
  async changeDiskTier(account: AccountRef, rg: string, diskName: string, sku: string): Promise<void> {
    try {
      await this.clientFor(account).disks.beginUpdateAndWait(rg, diskName, { sku: { name: sku as never } });
    } catch (err) {
      throw new Error(`change disk tier failed: ${safeAzureMessage(err)}`);
    }
  }

  /** Delete a managed disk (orphan cleanup on VM delete). LRO. ⛔ gated. */
  async deleteDisk(account: AccountRef, rg: string, diskName: string, journal?: CreateWriteJournal): Promise<void> {
    try {
      if (journal) await journalCreateWrite(account, createResourceId(account, rg, 'Microsoft.Compute', 'disks', diskName), 'delete', journal, () => this.clientFor(account).disks.beginDelete(rg, diskName));
      else {
        await this.clientFor(account).disks.beginDeleteAndWait(rg, diskName);
      }
    } catch (err) {
      throw new Error(`delete disk failed: ${safeAzureMessage(err)}`);
    }
  }

  /** Delete a snapshot — only one the app created (creation marker, LIFE-1 Part P); otherwise refused. LRO. ⛔ gated. */
  async deleteSnapshot(account: AccountRef, snapRg: string, snapName: string, orgNonce?: string): Promise<void> {
    try {
      const client = this.clientFor(account);
      const snap = await client.snapshots.get(snapRg, snapName);
      const proof = provenCreatedByApp(snap.tags as Record<string, string> | undefined, orgNonce);
      if (!proof.createdByApp) throw new SafeAzureError(`snapshot "${snapName}" ${NOT_CREATED_BY_APP}`);
      await client.snapshots.beginDeleteAndWait(snapRg, snapName);
    } catch (err) {
      if (err instanceof SafeAzureError) throw err;
      throw azureOperationError('delete snapshot', err); // typed (W23-02)
    }
  }
}
