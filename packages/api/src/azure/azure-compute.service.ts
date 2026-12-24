import { createResourceId, journalCreateWrite, prepareCreateWrite, type CreateWriteJournal } from './azure-create-operation';
import { Injectable, Logger } from '@nestjs/common';
import { armFetch } from './arm-fetch';
import { randomUUID } from 'node:crypto';
import { ComputeManagementClient } from '@azure/arm-compute';
import {
  ManagedVm,
  MANAGED_BY_VALUE,
  TAG,
  normalizePowerState,
  priorityFromVm,
  type ObservedPriority,
  resourceGroupFromId,
  exceedsTagLimit,
} from './vm-tags';
import { azureOperationError, ClaimRefusedBeforeWriteError, safeAzureMessage, SafeAzureError } from './azure-error';
import { claimedByOrg, foreignOwnershipTag, isOwnershipTagName, managedByApp, tagValues } from './spot-org-gate';
import { assertLiveVmCreateAllowed } from './live-vm-create-gate';
import { RecoveryRefusedBeforeWriteError, recheckBeforeWrite, type RecoveryExpect } from '../org/ownership/recovery-proof';
import { assertLiveTagWriteAllowed } from './live-tag-write-gate';
import { KeyedMutex } from './keyed-mutex';
import { AccountRef, ARM_SCOPE, credentialFor } from './azure-credential';
import {
  LedgerSendRefusedError, classifyHttpStatus, classifyThrownError, tagIntent,
  type IntentTicket, type LedgerToken, type WriteAnswer,
} from '../org/ownership/ownership-ledger';
import { OwnershipWriteAnswerError, assertLedgerToken, touchesOwnershipKey } from './ownership-write-token';

// Re-exported for back-compat: existing call sites import AccountRef from this module.
export type { AccountRef } from './azure-credential';

/**
 * Per-account Azure compute operations. Credentials come from the account's OWN stored service principal
 * (client secret / certificate) or a secretless WIF identity — NEVER a host `az login` (the `cli` mode was
 * removed: a shared host identity would let one customer's ops run against another's Azure, §5.3).
 *
 * NOTE: the ARM calls here require live Azure access; they are exercised against
 * real subscriptions at runtime, not in unit tests. The pure mapping helpers in
 * vm-tags.ts are what carry the unit-test coverage.
 */
/** The generic intent seams (mergeTags · casOverrideTag) never carry ownership tags: those are written only by the
 *  conditional adoption claim (codex 2026-10-21 R2-3), so the ownership-tag invariant holds by construction rather than
 *  by every caller remembering it. No caller passes them today; this makes a future one fail loudly. */
function assertNoOwnershipKeys(patch: Record<string, string>, op: string): void {
  if (Object.keys(patch).some(isOwnershipTagName)) { // any casing — Azure tag names are case-insensitive (R3-1)
    throw new Error(`${op} may not write ownership tags (managedBy/spotOrg) — only the adoption claim does`);
  }
}

/** The Tags-API request abort (§13.4 step 2): closes the connection, so a request ARM had not received cannot arrive later. */
const TAG_WRITE_ABORT_MS = 30_000;
/** The bearer-token fetch is prepared BEFORE the intent is recorded and carries its own abort (§13.4 step 0, OP-12). */
const BEARER_TOKEN_ABORT_MS = 15_000;

/** What a tag write did: its classified answer and, for a ledgered write, the ticket (so the caller can record the verification). */
interface TagWriteReceipt { answer: WriteAnswer; ticket?: IntentTicket }

@Injectable()
export class AzureComputeService {
  private readonly logger = new Logger(AzureComputeService.name);
  // Serializes tag read-modify-write per VM across the worker and user actions.
  private readonly tagMutex = new KeyedMutex();

  private clientFor(account: AccountRef): ComputeManagementClient {
    return new ComputeManagementClient(credentialFor(account), account.subscriptionId);
  }

  /**
   * ⛔ GATE-D — the SINGLE low-level boundary EVERY live TAG write goes through (codex BLOCKER). It checks the
   * default-off `ALLOW_LIVE_TAG_WRITES` flag IMMEDIATELY before the SDK call, so NO tag-write path can mutate live
   * Azure tags without the owner's explicit flag (the no-azure-vm-mutations rule): `mergeTags` (the legacy schedule
   * PUT + override), `casOverrideTag`, `mergeScheduleTags`, `claimUnmanagedVm`, and `removeTags` ALL funnel here.
   * Adding a new tag writer that bypasses this is the regression; routing it here keeps the gate total. The tag PATCH
   * REPLACES only the tags collection (never touches hardware/storage/osProfile — a PUT would risk wiping unspecified
   * VM properties). 2026-07-23: writes go through the Azure TAGS API (Merge/Delete) — see applyTagPatch.
   */
  private async applyTagPatch(
    account: AccountRef,
    rg: string,
    name: string,
    op: string,
    operation: 'Merge' | 'Delete',
    tags: Record<string, string>,
    ledger?: LedgerToken,
  ): Promise<TagWriteReceipt> {
    assertLiveTagWriteAllowed(op); // OFF by default → throws here, so ZERO tag write can fire on any path.
    // Azure TAGS API (2026-07-23 migration, rbac-model-power-tags-action): tag mutations authorize as
    // `Microsoft.Resources/tags/write` — the narrow grant the permission model and the tier ladder promise —
    // instead of `virtualMachines/write` (which is a CREATE-bundle action and may never enter the ladder).
    // PATCH Merge touches ONLY the provided keys (unrelated-key lost updates are gone by construction);
    // PATCH Delete removes only the provided keys. The API exposes no If-Match — the cross-replica races the
    // old VM-update ETag guarded are closed per-flow (post-write verify / the DB claim arbiter), see callers.
    const scope = `/subscriptions/${account.subscriptionId}/resourceGroups/${encodeURIComponent(rg)}/providers/Microsoft.Compute/virtualMachines/${encodeURIComponent(name)}`;
    // STEP 0 (§13.4): everything the send needs is prepared BEFORE the intent is recorded, so no slow call sits between
    // the intent and the send. The bearer fetch carries a 15 s abort; its failure is a failure BEFORE any ledger entry.
    const bearer = await this.getManagementToken(account, AbortSignal.timeout(BEARER_TOKEN_ABORT_MS));
    // STEPS 1-2: the intent (with its server-computed deadline), then the local deadline check on two clocks.
    const ticket = ledger
      ? await ledger.recordIntent({ kind: operation === 'Merge' ? 'vm-tags-merge' : 'vm-tags-delete', resourceId: scope.toLowerCase(), intent: tagIntent(operation, tags) })
      : undefined;
    if (ticket && !ticket.mayIssue()) {
      await ticket.recordUnsent();
      throw new LedgerSendRefusedError(ticket);
    }
    ticket?.handOff(); // issuedAt is recorded as the request is handed to the transport (not awaited before the send)
    let res: Response;
    try {
      res = await armFetch(`https://management.azure.com${scope}/providers/Microsoft.Resources/tags/default?api-version=2021-04-01`, bearer, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ operation, properties: { tags } }),
        signal: AbortSignal.timeout(TAG_WRITE_ABORT_MS),
      });
    } catch (err) {
      if (!ticket) throw err;
      // no answer: a timeout, an abort or a network failure is `unknown` (never swallowed — recorded, then thrown)
      const answer = classifyThrownError(err);
      this.logger.warn(`tag ${operation} on ${name}: no answer (${answer.state === 'unknown' ? answer.reason : answer.state}): ${safeAzureMessage(err)}`);
      await ticket.recordAnswer(answer);
      throw new OwnershipWriteAnswerError(`tag ${operation} on ${name} got no answer (${answer.state === 'unknown' ? answer.reason : answer.state}) — its outcome is unknown`, answer, ticket.seq);
    }
    if (!ticket) {
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        throw new SafeAzureError(`tag ${operation} on ${name} failed (HTTP ${res.status}): ${safeAzureMessage(body || 'no response body')}`);
      }
      return { answer: { state: 'landed', status: res.status } };
    }
    // STEP 3: the answer, classified by what it proves.
    const answer = classifyHttpStatus(res.status);
    const body = answer.state === 'landed' ? '' : await res.text().catch(() => '');
    await ticket.recordAnswer(answer);
    await ticket.issuedAtRecorded();
    if (answer.state !== 'landed') {
      throw new OwnershipWriteAnswerError(`tag ${operation} on ${name} failed (HTTP ${res.status}): ${safeAzureMessage(body || 'no response body')}`, answer, ticket.seq);
    }
    return { answer, ticket };
  }

  /** ARM bearer token for the account (used by the Cost Management REST call). */
  async getManagementToken(account: AccountRef, abortSignal?: AbortSignal): Promise<string> {
    const token = await credentialFor(account).getToken(ARM_SCOPE, { abortSignal });
    if (!token?.token) throw new Error('Could not acquire a management token');
    return token.token;
  }

  /**
   * True if a management token can be obtained (i.e. the session is valid).
   * Returns a SAFE error category — never the raw SDK/MSAL message (which can
   * echo credential material). The full error is logged server-side only.
   */
  async checkSession(account: AccountRef): Promise<{ ok: boolean; error?: string }> {
    try {
      await credentialFor(account).getToken(ARM_SCOPE);
      return { ok: true };
    } catch (err) {
      // sanitize — a raw SP-credential / MSAL error can echo credential material (§5.3); never log it raw.
      this.logger.warn(`Session check failed for sub ${account.subscriptionId}: ${safeAzureMessage(err)}`);
      return { ok: false, error: safeAzureMessage(err) };
    }
  }

  /**
   * The VM enumeration iterator, scoped by the account's STORED RBAC scope (wizard-v2 Round-3, codex round-2):
   * `scopeRg` present → `list(rg)` (an RG-scoped role may not authorize a subscription-wide listAll); absent →
   * subscription-wide `listAll()`. ONE seam so every list consumer (worker, verify probe, RG picker) agrees.
   */
  private vmIterFor(account: AccountRef) {
    const client = this.clientFor(account);
    return account.scopeRg ? client.virtualMachines.list(account.scopeRg) : client.virtualMachines.listAll();
  }

  /** Lightweight enumeration of managed VMs (id/name/rg) — no instance view. */
  async listManagedVmRefs(
    account: AccountRef,
  ): Promise<Array<{ azureId: string; name: string; resourceGroup: string }>> {
    const refs: Array<{ azureId: string; name: string; resourceGroup: string }> = [];
    for await (const vm of this.vmIterFor(account)) {
      const tags = (vm.tags ?? {}) as Record<string, string>;
      if (!managedByApp(tags) || !vm.id || !vm.name) continue;
      refs.push({ azureId: vm.id, name: vm.name, resourceGroup: resourceGroupFromId(vm.id) });
    }
    return refs;
  }

  /**
   * Like listManagedVmRefs, but ALSO returns each VM's tags — so the MULTI-TENANT worker can apply the per-org
   * isolation gate (spotOrg nonce, see spot-org-gate.ts) at the LIST level and avoid a fresh per-VM read for VMs
   * that belong to ANOTHER org sharing the subscription. The tags here are from the cheap listAll() snapshot; the
   * worker still does a fresh getManagedVm + re-gate before acting (never reconcile a stale tag snapshot).
   */
  async listManagedVmRefsWithTags(
    account: AccountRef,
  ): Promise<Array<{ azureId: string; name: string; resourceGroup: string; tags: Record<string, string> }>> {
    const refs: Array<{ azureId: string; name: string; resourceGroup: string; tags: Record<string, string> }> = [];
    for await (const vm of this.vmIterFor(account)) {
      const tags = (vm.tags ?? {}) as Record<string, string>;
      if (!managedByApp(tags) || !vm.id || !vm.name) continue;
      refs.push({ azureId: vm.id, name: vm.name, resourceGroup: resourceGroupFromId(vm.id), tags });
    }
    return refs;
  }

  /**
   * FRESH read of a single VM's tags + power state, taken immediately before the
   * worker acts on it (so it never reconciles against a stale batch snapshot).
   * Returns null if the VM vanished or is no longer managed.
   */
  /** RAW live identity + tags read (no managed filter) — the release-retry recovery gate (codex 2026-07-23 R3):
   *  after a crashed release removed managedBy, getManagedVm returns null by design, so finishing the cleanup
   *  needs this unfiltered read to re-verify the live identity + spotOrg before touching the mirror. 404 → null. */
  async getVmIdentityTags(account: AccountRef, rg: string, name: string): Promise<{ azureId: string; name: string; tags: Record<string, string>; instanceId?: string; priority: ObservedPriority } | null> {
    try {
      const vm = await this.clientFor(account).virtualMachines.get(rg, name);
      if (!vm.id) return null;
      // `instanceId` (Azure's `vmId`) is what tells a replaced machine from the one this operation started on (§13.6.3).
      // `priority` is the VM's kind as the inventory reads it (Azure omits the field for a Regular VM) — tag-drift recovery
      // compares it with the record's kind (design §14.3 condition 6); `unknown` stays unknown.
      return { azureId: vm.id, name: vm.name ?? name, tags: (vm.tags ?? {}) as Record<string, string>, priority: priorityFromVm(vm.priority), ...(vm.vmId ? { instanceId: vm.vmId } : {}) };
    } catch (err) {
      if ((err as { statusCode?: number }).statusCode === 404) return null;
      throw err;
    }
  }

  async getManagedVm(account: AccountRef, rg: string, name: string): Promise<ManagedVm | null> {
    const client = this.clientFor(account);
    const vm = await client.virtualMachines.get(rg, name, { expand: 'instanceView' });
    const tags = (vm.tags ?? {}) as Record<string, string>;
    if (!managedByApp(tags) || !vm.id || !vm.name) return null;

    const powerCode = (vm.instanceView?.statuses ?? []).find((s) =>
      s.code?.startsWith('PowerState/'),
    )?.code;

    return {
      azureId: vm.id,
      name: vm.name,
      resourceGroup: rg,
      region: vm.location ?? '',
      size: vm.hardwareProfile?.vmSize ?? '',
      priority: priorityFromVm(vm.priority),
      powerState: normalizePowerState(powerCode),
      maxPrice: vm.billingProfile?.maxPrice ?? undefined,
      evictionPolicy: vm.evictionPolicy ?? undefined,
      tags,
      vmId: vm.vmId ?? null,
      zones: vm.zones ?? [],
      ...(vm.timeCreated instanceof Date && Number.isFinite(vm.timeCreated.getTime()) ? { createdAt: vm.timeCreated.toISOString() } : {}),
    };
  }

  /**
   * Existing VMs NOT managed by spot-gatekeeper (no managedBy tag) — the adoption candidates (S6).
   * isSpot is from the VM priority; only spot VMs are adoptable (spot-only by design).
   */
  async listUnmanagedVms(
    account: AccountRef,
  ): Promise<Array<{ azureId: string; name: string; resourceGroup: string; region: string; size: string; priority: string; isSpot: boolean; powerState: string }>> {
    const out: Array<{ azureId: string; name: string; resourceGroup: string; region: string; size: string; priority: string; isSpot: boolean; powerState: string }> = [];
    // Scoped via vmIterFor (GAP-CONN A2): an RG-scoped role may not authorize a subscription-wide listAll —
    // discovery obeys the account's stored scope exactly like the managed list (one seam, §1.4).
    for await (const vm of this.vmIterFor(account)) {
      const tags = (vm.tags ?? {}) as Record<string, string>;
      // adoptable = NO managedBy tag at all, in any casing (Azure tag names are case-insensitive — R3-1). A VM tagged
      // by ANY owner (us or another tool) is skipped, so adopt can never overwrite someone else's managedBy value.
      if (tagValues(tags, TAG.managedBy).length > 0 || !vm.id || !vm.name) continue; // any key, even blank — as the claim refuses
      const isSpot = priorityFromVm(vm.priority) === 'spot';
      out.push({
        azureId: vm.id,
        name: vm.name,
        resourceGroup: resourceGroupFromId(vm.id),
        region: vm.location ?? '',
        size: vm.hardwareProfile?.vmSize ?? '',
        priority: isSpot ? 'Spot' : 'Regular',
        isSpot,
        powerState: 'unknown', // no instanceView in the cheap list call
      });
    }
    return out;
  }

  /**
   * The VM's PRIMARY NIC resource id (the entry point for network resolution). A VM may have
   * several NICs; Azure marks one `primary: true` — fall back to the first if none is flagged.
   * Returns null if the VM has no NIC reference.
   */
  async getPrimaryNicId(account: AccountRef, rg: string, name: string): Promise<string | null> {
    const client = this.clientFor(account);
    const vm = await client.virtualMachines.get(rg, name);
    const nics = vm.networkProfile?.networkInterfaces ?? [];
    if (nics.length === 0) return null;
    return (nics.find((n) => n.primary)?.id ?? nics[0]?.id) ?? null;
  }

  /**
   * Regional vCPU usage/limit per quota family (read-only — drives the quota surface on a quota-blocked VM).
   * Azure exposes "Total Regional Spot vCPUs" as one of the families; the caller picks the relevant one.
   */
  async getVcpuUsage(account: AccountRef, region: string): Promise<Array<{ family: string; key: string; used: number; limit: number }>> {
    const client = this.clientFor(account);
    const out: Array<{ family: string; key: string; used: number; limit: number }> = [];
    for await (const u of client.usageOperations.list(region)) {
      // keep BOTH the stable key (name.value) and the display (localizedValue) — match on either (codex:
      // localizedValue wording changes; older rows say "Low-priority vCPUs")
      out.push({ family: u.name?.localizedValue || u.name?.value || '', key: u.name?.value || '', used: u.currentValue ?? 0, limit: u.limit ?? 0 });
    }
    return out;
  }

  /** ALL of the VM's NIC ids (orphan-IP cleanup must cover every NIC, not just the primary — codex). */
  async getAllNicIds(account: AccountRef, rg: string, name: string): Promise<string[]> {
    const client = this.clientFor(account);
    const vm = await client.virtualMachines.get(rg, name);
    return (vm.networkProfile?.networkInterfaces ?? []).map((n) => n.id).filter((id): id is string => !!id);
  }

  async start(account: AccountRef, rg: string, name: string, wait = false): Promise<void> {
    const client = this.clientFor(account);
    const poller = await client.virtualMachines.beginStart(rg, name);
    if (wait) await poller.pollUntilDone();
  }

  async deallocate(account: AccountRef, rg: string, name: string, wait = false): Promise<void> {
    const client = this.clientFor(account);
    const poller = await client.virtualMachines.beginDeallocate(rg, name);
    if (wait) await poller.pollUntilDone();
  }

  /** Redeploy: move the VM to a NEW host node + restart (recover a stuck VM). Reversible-ish — no data loss. */
  async redeploy(account: AccountRef, rg: string, name: string, wait = false): Promise<void> {
    const client = this.clientFor(account);
    const poller = await client.virtualMachines.beginRedeploy(rg, name);
    if (wait) await poller.pollUntilDone();
  }

  /** Reimage: reset the OS disk to its original image (recover a corrupted box). Data disks are PRESERVED. */
  async reimage(account: AccountRef, rg: string, name: string, wait = false): Promise<void> {
    const client = this.clientFor(account);
    const poller = await client.virtualMachines.beginReimage(rg, name, { parameters: { tempDisk: false } });
    if (wait) await poller.pollUntilDone();
  }

  /** Resize to a new SKU. A running resize RESTARTS the VM; a cross-family change deallocates it. */
  async resize(account: AccountRef, rg: string, name: string, size: string, wait = false): Promise<void> {
    try {
      const client = this.clientFor(account);
      const poller = await client.virtualMachines.beginUpdate(rg, name, { hardwareProfile: { vmSize: size } });
      if (wait) await poller.pollUntilDone();
    } catch (err) {
      throw azureOperationError('resize', err); // typed: the route names the step and cause (W23-02)
    }
  }

  /** Update a SPOT VM's max-price bid (billingProfile.maxPrice). -1 = up to on-demand. ⛔ LIVE; tests mock it.
   *  Azure only accepts a max-price change on a DEALLOCATED spot VM — the caller deallocates first. */
  async updateMaxPrice(account: AccountRef, rg: string, name: string, maxPrice: number): Promise<void> {
    try {
      await this.clientFor(account).virtualMachines.beginUpdateAndWait(rg, name, { billingProfile: { maxPrice } });
    } catch (err) {
      throw new Error(`update max-price failed: ${safeAzureMessage(err)}`);
    }
  }

  /**
   * Boot diagnostics (console screenshot + serial log SAS URLs) for debugging a stuck/unreachable VM without
   * SSH. A read. Degrades: 'not_enabled' when boot diagnostics aren't configured, 'forbidden' on 403, else
   * 'unavailable'. SAS URLs expire in ~10 min. (DOMAIN §3.7 diagnosability.)
   */
  async getBootDiagnostics(
    account: AccountRef,
    rg: string,
    name: string,
  ): Promise<{ reason: 'ok' | 'not_enabled' | 'forbidden' | 'unavailable'; consoleScreenshotUrl: string | null; serialLogUrl: string | null }> {
    try {
      const data = await this.clientFor(account).virtualMachines.retrieveBootDiagnosticsData(rg, name, { sasUriExpirationTimeInMinutes: 10 });
      const consoleScreenshotUrl = data.consoleScreenshotBlobUri ?? null;
      const serialLogUrl = data.serialConsoleLogBlobUri ?? null;
      if (!consoleScreenshotUrl && !serialLogUrl) return { reason: 'not_enabled', consoleScreenshotUrl: null, serialLogUrl: null };
      return { reason: 'ok', consoleScreenshotUrl, serialLogUrl };
    } catch (err) {
      const status = (err as { statusCode?: number })?.statusCode;
      if (status === 403) return { reason: 'forbidden', consoleScreenshotUrl: null, serialLogUrl: null };
      // a VM without boot diagnostics enabled returns a specific failure → surface 'not_enabled', not a generic error
      if (/boot.?diagnostic/i.test(String((err as Error)?.message))) return { reason: 'not_enabled', consoleScreenshotUrl: null, serialLogUrl: null };
      this.logger.warn(`boot diagnostics for ${name} failed: ${safeAzureMessage(err)}`);
      return { reason: 'unavailable', consoleScreenshotUrl: null, serialLogUrl: null };
    }
  }

  /** Best-effort tail of a serial-log SAS blob (bounded), so the UI shows recent boot output inline. */
  async fetchSerialLogTail(serialLogUrl: string, maxBytes = 16_384): Promise<string | null> {
    // Defense-in-depth (codex): the URL comes from the Azure SDK, but only ever fetch an https Azure-blob host
    // — never an arbitrary scheme/host (SSRF guard), even though the input is not user-supplied.
    // Same class as the ARM sink (round 15): `new URL(obj)` runs the object's own `toString`, which can redefine
    // the configurable `href` accessor and steer the value we then use. Refuse the non-primitive up front.
    if (typeof serialLogUrl !== 'string') return null;
    let target: string;
    try {
      const u = new URL(serialLogUrl);
      if (u.protocol !== 'https:' || !/\.blob\.core\.windows\.net$/i.test(u.hostname)) return null;
      /**
       * FETCH THE VALIDATED VALUE, not the argument (swept 2026-08-29 with the same finding in `armFetch`).
       *
       * Checking a parse of the input and then fetching the INPUT is a check that can be stepped around: a value
       * whose `toString` answers differently on successive reads passes the blob-host guard and is coerced again
       * by fetch into somewhere else. No bearer token rides this request, so the exposure here is SSRF rather
       * than credential leak — but it is the same defect shape, and a finding is a shape, not one line.
       */
      target = u.href;
    } catch {
      return null;
    }
    try {
      // Ask for only the trailing bytes (Azure blobs honor Range) so we don't download the whole log to slice it.
      const res = await fetch(target, { headers: { Range: `bytes=-${maxBytes}` }, signal: AbortSignal.timeout(8_000) });
      if (!res.ok && res.status !== 206) return null;
      const text = await res.text();
      return text.length > maxBytes ? text.slice(-maxBytes) : text; // slice remains a hard cap if Range was ignored
    } catch {
      return null; // log fetch is best-effort — never fail the whole read on it
    }
  }

  /** The OS type of a VM (for a clone's disk-attach osType) — read live, never assumed (review). */
  async getOsType(account: AccountRef, rg: string, name: string): Promise<'Linux' | 'Windows'> {
    try {
      const vm = await this.clientFor(account).virtualMachines.get(rg, name);
      return vm.storageProfile?.osDisk?.osType === 'Windows' ? 'Windows' : 'Linux';
    } catch (err) {
      throw new Error(`read VM OS type failed: ${safeAzureMessage(err)}`);
    }
  }

  /** RAW existence check for a VM name in an RG (managed OR not) — so create never UPSERT-overwrites an
   *  existing box (review). Returns true if a VM with that name exists; false on 404. */
  async vmExists(account: AccountRef, rg: string, name: string): Promise<boolean> {
    try {
      await this.clientFor(account).virtualMachines.get(rg, name);
      return true;
    } catch (err) {
      if ((err as { statusCode?: number })?.statusCode === 404) return false;
      // a non-404 (auth/transient) is NOT "doesn't exist" — surface it rather than risk an overwrite
      throw azureOperationError('check VM existence', err); // typed: the create route names the cause (F3)
    }
  }

  /**
   * Create a SPOT VM (lifecycle=FULL, §9). Spot-only is enforced HERE at the SDK boundary — priority 'Spot',
   * eviction 'Deallocate', billingProfile.maxPrice — so a created VM can NEVER be on-demand (the settled
   * design rule). managedBy is stamped so the worker adopts it. ⛔ LIVE/billable — owner-gated; tests mock it.
   */
  async createSpotVm(
    account: AccountRef,
    p: { rg: string; name: string; region: string; size: string; image: { publisher: string; offer: string; sku: string; version: string }; nicId: string; adminUsername: string; sshPublicKey: string; maxPrice: number; tags: Record<string, string>; osDiskGb?: number; customData?: string },
    journal?: CreateWriteJournal,
  ): Promise<{ id: string; vmId: string | null; osDiskId: string | null }> {
    // THE MONEY GATE, immediately before the billable call (R5/R6). Everything above — plan, validation, cap and
    // quota checks, the NIC — has already run and stays testable; only the metered act is gated. Placed here rather
    // than at the route so EVERY caller is covered, including a future one nobody has written yet.
    assertLiveVmCreateAllowed('createSpotVm');
    try {
      const client = this.clientFor(account);
      const complete = journal ? await prepareCreateWrite(account, createResourceId(account, p.rg, 'Microsoft.Compute', 'virtualMachines', p.name), 'create', journal) : null;
      assertLiveVmCreateAllowed('createSpotVm'); // Recheck after the journal await, immediately before the billable send.
      const poller = await client.virtualMachines.beginCreateOrUpdate(p.rg, p.name, {
        location: p.region,
        priority: 'Spot', // SPOT-ONLY — never Regular (settled design)
        evictionPolicy: 'Deallocate',
        billingProfile: { maxPrice: p.maxPrice },
        hardwareProfile: { vmSize: p.size },
        storageProfile: {
          imageReference: p.image,
          // Deterministic OS-disk NAME so a failed create's compensation can delete it explicitly (Azure VM delete
          // does NOT delete managed disks — codex create-box R1-B3). osDiskGb absent → image default (never 0).
          osDisk: { name: `${p.name}-osdisk`, createOption: 'FromImage', managedDisk: { storageAccountType: 'Premium_LRS' }, ...(p.osDiskGb ? { diskSizeGB: p.osDiskGb } : {}) },
        },
        osProfile: {
          computerName: p.name,
          adminUsername: p.adminUsername,
          // base64 cloud-init (data-disk mount, compose autostart, the spot-eviction watcher) — rendered by the
          // provisioner from the same template create-vm.sh uses; absent only for callers that deliberately omit it
          ...(p.customData ? { customData: p.customData } : {}),
          linuxConfiguration: {
            disablePasswordAuthentication: true,
            ssh: { publicKeys: [{ path: `/home/${p.adminUsername}/.ssh/authorized_keys`, keyData: p.sshPublicKey }] },
          },
        },
        networkProfile: { networkInterfaces: [{ id: p.nicId, primary: true }] },
        // managedBy LAST so a caller tag can NEVER override the isolation gate (defense-in-depth, review)
        tags: { ...p.tags, [TAG.managedBy]: MANAGED_BY_VALUE },
      });
      const vm = complete ? await complete(poller) : await poller.pollUntilDone();
      // the CREATE's own answer names the instance it made (LIFE-1 P1): a later read of the address is only trusted
      // when it shows this same instance
      return { id: vm.id ?? '', vmId: vm.vmId ?? null, osDiskId: vm.storageProfile?.osDisk?.managedDisk?.id ?? null };
    } catch (err) {
      throw azureOperationError('create VM', err); // typed: capacity / quota / price / permission stay distinct (F3)
    }
  }

  /**
   * Run a shell script on the VM via the guest agent (RunShellScript). PRIVILEGED — runs as root.
   * Always waits (the caller needs the output). Returns combined stdout/stderr.
   */
  async runCommand(account: AccountRef, rg: string, name: string, script: string): Promise<{ output: string; exitCode: number | null }> {
    const client = this.clientFor(account);
    try {
      // Bound the ENTIRE wait — the initial LRO submit (beginRunCommand) AND the poll. A hang in EITHER must not
      // tie the HTTP request (and the caller's per-VM lock) open past the bound (codex: the timeout previously
      // wrapped only pollUntilDone, so a hung beginRunCommand could block indefinitely).
      const timeout = new Promise<never>((_, rej) => setTimeout(() => rej(new Error('run-command timed out (120s)')), 120_000));
      const run = client.virtualMachines
        .beginRunCommand(rg, name, { commandId: 'RunShellScript', script: [script] })
        .then((poller) => poller.pollUntilDone());
      const result = await Promise.race([run, timeout]);
      const output = (result.value ?? [])
        .map((s) => s.message ?? '')
        .join('\n')
        .trim();
      return { output, exitCode: null }; // Azure RunCommand surfaces output as status messages, not an exit code
    } catch (err) {
      // NEVER let a raw error (it can echo the script or guest output) reach the global log — sanitize.
      throw new Error(`run-command failed: ${safeAzureMessage(err)}`);
    }
  }

  /**
   * Delete/retire the VM. NOTE: Azure's VM delete does NOT cascade to disks or the public IP — those
   * orphan and keep billing. Cleaning them up needs the storage/network resource ids (the owner-verify
   * sync) + `@azure/arm-network` for the IP, both deferred → here we delete the VM and LOG the requested
   * orphan cleanup as a follow-up. (`deleteDisks`/`deletePublicIp` are honored once those land.)
   */
  async deleteVm(
    account: AccountRef,
    rg: string,
    name: string,
    opts: { deleteDisks: boolean; deletePublicIp: boolean },
    wait = false,
    journal?: CreateWriteJournal,
  ): Promise<void> {
    const client = this.clientFor(account);
    if (journal) await journalCreateWrite(account, createResourceId(account, rg, 'Microsoft.Compute', 'virtualMachines', name), 'delete', journal, () => client.virtualMachines.beginDelete(rg, name));
    else {
      const poller = await client.virtualMachines.beginDelete(rg, name);
      if (wait) await poller.pollUntilDone();
    }
    if (opts.deleteDisks || opts.deletePublicIp) {
      this.logger.warn(
        `${name}: orphan cleanup requested (disks=${opts.deleteDisks}, ip=${opts.deletePublicIp}) — pending storage/network sync + @azure/arm-network (owner-verify).`,
      );
    }
  }

  /**
   * Merge a tag patch into the VM's existing tags (read-modify-write PATCH).
   * Serialized per VM so concurrent writers (worker + user action) can't clobber
   * each other's tag delta (lost-update protection).
   */
  async mergeTags(
    account: AccountRef,
    rg: string,
    name: string,
    patch: Record<string, string>,
  ): Promise<void> {
    assertNoOwnershipKeys(patch, 'mergeTags');
    const key = `${account.subscriptionId}/${rg}/${name}`;
    await this.tagMutex.run(key, async () => {
      const client = this.clientFor(account);
      const vm = await client.virtualMachines.get(rg, name);
      const existing = (vm.tags ?? {}) as Record<string, string>;
      // Azure caps a resource at 50 tags — fail with a CLEAR message (not a cryptic SDK error) when a tag
      // write (e.g. adopting a fully-tagged VM) would exceed it (§3.6 pure check).
      if (exceedsTagLimit(existing, patch)) {
        throw new Error(`tag write would exceed Azure's 50-tag limit on ${name} (has ${Object.keys(existing).length}) — remove a tag first`);
      }
      await this.applyTagPatch(account, rg, name, 'mergeTags', 'Merge', patch); // Merge: only OUR keys change
    });
  }

  /**
   * Compare-and-set an override tag (M6 §2.1) — the SINGLE seam ALL THREE override-tag writers go through
   * (manual applyOverride, wake ingress, WakeExpiryService). Runs inside the SAME per-VM `tagMutex` key
   * (subscriptionId/rg/name) that mergeTags + the managed-claim path already serialize on, with an IN-MUTEX
   * re-read of the live tags, so a stale-meta clear can never interleave with a fresh write in-process; the
   * Tags-API write is post-write-verified (the API exposes no If-Match).
   *
   * The write proceeds ONLY when the live `manualOverrideMeta.actionId` still equals `expectActionId` (the
   * staleness gate). Pass `expectActionId=null` for an UNCONDITIONAL write (a fresh manual/wake action that
   * stamps a brand-new actionId — it is not gated on a prior value). Returns whether the write happened; a
   * false return is the §2.1 `cas_conflict` (a fresher actionId won — the caller's clear/write is a no-op).
   *
   * ⛔ The LIVE tag write is owner-gated (GATE-D); the SEAM + CAS logic are built + tested with the SDK mocked.
   */
  async casOverrideTag(
    account: AccountRef,
    rg: string,
    name: string,
    expectActionId: string | null,
    patch: Record<string, string>,
  ): Promise<{ written: boolean }> {
    assertNoOwnershipKeys(patch, 'casOverrideTag');
    const key = `${account.subscriptionId}/${rg}/${name}`;
    return this.tagMutex.run(key, async () => {
      const client = this.clientFor(account);
      const vm = await client.virtualMachines.get(rg, name);
      const existing = (vm.tags ?? {}) as Record<string, string>;
      // staleness gate: a conditional write only proceeds if the live actionId is the one we were scheduled against.
      if (expectActionId !== null) {
        const liveMeta = this.parseOverrideMetaActionId(existing[TAG.manualOverrideMeta]);
        if (liveMeta !== expectActionId) return { written: false }; // a newer wake / manual action re-stamped → no-op
      }
      if (exceedsTagLimit(existing, patch)) {
        throw new Error(`tag write would exceed Azure's 50-tag limit on ${name} (has ${Object.keys(existing).length}) — remove a tag first`);
      }
      // TOMBSTONE meta for clears (codex 2026-07-23 HIGH-2): a clear that carried an EMPTY meta could never be
      // post-write-verified, so a stale clear could silently destroy a newer action and still report written:true.
      // The service stamps every clear with its own tombstone actionId, making EVERY write verifiable below.
      const effectivePatch = { ...patch };
      if (TAG.manualOverrideMeta in effectivePatch && this.parseOverrideMetaActionId(effectivePatch[TAG.manualOverrideMeta]) === null) {
        effectivePatch[TAG.manualOverrideMeta] = JSON.stringify({ actionId: `clear-${randomUUID()}`, clearedFrom: expectActionId });
      }
      await this.applyTagPatch(account, rg, name, 'casOverrideTag', 'Merge', effectivePatch);
      // POST-WRITE VERIFY (replaces the old If-Match CAS — the Tags API has no ETag): re-read and confirm OUR
      // meta actionId is the live one. A concurrent writer whose Merge landed after ours makes the verify fail →
      // written:false (correct CAS semantics: the newer action won), and CALLERS honor it (no power op runs).
      // Residual honesty note (multi-replica ONLY — the in-process per-VM mutex removes it entirely for the
      // single-instance deployment): a write landing in the gate→write window is overwritten undetectably; a
      // DB-arbitrated intent CAS is the recorded follow-up if the deployment ever goes multi-replica.
      const writtenActionId = this.parseOverrideMetaActionId(effectivePatch[TAG.manualOverrideMeta]);
      if (writtenActionId !== null) {
        const after = await client.virtualMachines.get(rg, name);
        const liveAfter = this.parseOverrideMetaActionId(((after.tags ?? {}) as Record<string, string>)[TAG.manualOverrideMeta]);
        if (liveAfter !== writtenActionId) return { written: false }; // a fresher writer overwrote us mid-flight
      }
      return { written: true };
    });
  }

  /**
   * SAFE-MERGE the SCHEDULE intent tags (Wave 3, design Decision B) — the schedule analog of `casOverrideTag`, the
   * SINGLE place the schedule write happens. Runs inside the SAME per-VM `tagMutex` key (subscriptionId/rg/name) the
   * other tag writers serialize on, with an IN-MUTEX RE-READ of the live tags, then merges ONLY the four
   * `TAG.schedule*` keys (`scheduleEnabled`/`openUk`/`closeUk`/`days`) over the live tags — so a CONCURRENT
   * override/wake/managedBy/spotOrg tag is NEVER dropped (the merge touches only the schedule keys). Enforces
   * Azure's 50-tag limit. The Tags API Merge touches only the keys sent, so a concurrent write to OTHER keys is never
   * lost; on its OWN four keys the schedule write is last-writer-wins (there is no If-Match on the Tags API and no
   * staleness token for a schedule, unlike the override CAS, which post-write-verifies and fails closed).
   *
   * ⛔ GATE-D: the LIVE Tags-API write sits behind `assertLiveTagWriteAllowed` (the default-off
   * `ALLOW_LIVE_TAG_WRITES` flag). With the gate OFF, the live read + merge + 50-tag check still run but the SDK
   * WRITE throws `LiveTagWriteGatedError` — ZERO SDK tag write fires (the mocked-build invariant). The owner flips
   * the flag out-of-band for a real run.
   */
  async mergeScheduleTags(account: AccountRef, rg: string, name: string, schedulePatch: Record<string, string>): Promise<void> {
    // Only the four schedule keys may be written by this method (defense-in-depth: a caller cannot smuggle an
    // override/managedBy/spotOrg key in through the schedule path — those have their own dedicated writers).
    const allowed = new Set<string>([TAG.scheduleEnabled, TAG.openUk, TAG.closeUk, TAG.days]);
    const patch: Record<string, string> = {};
    for (const [k, v] of Object.entries(schedulePatch)) {
      if (allowed.has(k)) patch[k] = v;
    }
    const key = `${account.subscriptionId}/${rg}/${name}`;
    await this.tagMutex.run(key, async () => {
      const client = this.clientFor(account);
      const vm = await client.virtualMachines.get(rg, name);
      const existing = (vm.tags ?? {}) as Record<string, string>;
      if (exceedsTagLimit(existing, patch)) {
        throw new Error(`schedule tag write would exceed Azure's 50-tag limit on ${name} (has ${Object.keys(existing).length}) — remove a tag first`);
      }
      // Tags-API Merge (2026-07-23): last-writer-wins on OUR four schedule keys is exactly the intended
      // semantic, and unrelated override/spotOrg/managedBy keys are untouchable by construction — the old
      // ETag 412-retry machinery existed only because the VM-update PATCH replaced the WHOLE tag map.
      // ⛔ GATE-D is enforced inside applyTagPatch (the shared boundary) — OFF by default → ZERO write fires.
      await this.applyTagPatch(account, rg, name, 'mergeScheduleTags', 'Merge', patch);
    });
  }

  /** Parse the actionId out of a `manualOverrideMeta` JSON tag value (null on absent/malformed — fail closed). */
  private parseOverrideMetaActionId(metaTag: string | undefined): string | null {
    if (!metaTag) return null;
    try {
      const meta = JSON.parse(metaTag) as { actionId?: unknown };
      return typeof meta.actionId === 'string' ? meta.actionId : null;
    } catch {
      return null;
    }
  }

  /**
   * ADOPT an unmanaged VM by stamping the claim tags — a CONDITIONAL claim, NOT a blind merge (codex: a generic
   * mergeTags lets two orgs in a shared subscription both claim an unmanaged VM, last-write-wins flipping ownership).
   * Under the per-VM mutex it re-reads and refuses unless the VM is STILL unmanaged (no managedBy, no other org's
   * spotOrg — names matched in any casing) AND spot, then merges the claim tags. The Tags API has no If-Match, so a
   * claim from ANOTHER replica is not stopped by Azure: the cross-instance arbiter is the DB `vm_claims` registry the
   * caller holds, and a post-write re-read refuses when another spotOrg won. These checks see conflicts present at
   * read time; they do not exclude an outside writer between the read and the write. SPOT-ONLY. ⛔ LIVE owner-gated.
   *
   * OWNERSHIP LEDGER (design §13.4, AC1): the claim is an ownership write, so it REQUIRES a ledger token and refuses
   * without one — before it reads or writes anything. The fresh read below is step 0 (it fixes the exact keys); the
   * intent, the deadline check, the classified answer and the post-write verification are recorded through the token.
   * A write the ledger classified `rejected` / `unknown` surfaces as `OwnershipWriteAnswerError` carrying the answer.
   */
  async claimUnmanagedVm(account: AccountRef, rg: string, name: string, claimTags: Record<string, string>, token: LedgerToken): Promise<void> {
    assertLedgerToken(token, 'claimUnmanagedVm');
    const key = `${account.subscriptionId}/${rg}/${name}`;
    await this.tagMutex.run(key, async () => {
      const client = this.clientFor(account);
      const vm = await client.virtualMachines.get(rg, name);
      const existing = (vm.tags ?? {}) as Record<string, string>;
      // re-check the ownership invariant IMMEDIATELY before the write (closes the list→write TOCTOU in-process). The
      // managedBy key is matched in ANY casing (R3-1). Ours → a concurrent claim already landed; any other value, even
      // blank → another tool's marker, never overwritten (codex 2026-07-23 HIGH-3) — discovery defines "unmanaged" as
      // NO managedBy tag at all, and this mirrors it exactly.
      const managedBy = tagValues(existing, TAG.managedBy);
      if (managedBy.includes(MANAGED_BY_VALUE)) throw new ClaimRefusedBeforeWriteError('VM is already managed — adoption refused (it was claimed concurrently)');
      if (managedBy.length) throw new ClaimRefusedBeforeWriteError('VM carries another tool\'s managedBy tag — adoption refused (not unmanaged)');
      // codex 2026-10-21 F1: another org's spotOrg survives the removal of managedBy — an unmanaged VM still carrying
      // a foreign nonce is that org's, and the claim must not overwrite it (the ownership-tag invariant).
      if (foreignOwnershipTag(existing, claimTags[TAG.spotOrg] ?? '') === 'spotOrg') {
        throw new ClaimRefusedBeforeWriteError('VM carries another organization\'s ownership tag (spotOrg) — adoption refused');
      }
      // An ownership tag already present under a NON-canonical spelling (e.g. `SpotOrg`, even blank or holding our own
      // nonce) would capture this Merge: Azure keeps the casing a tag name was first written with, so our nonce would land
      // under that spelling, while every ownership read requires the canonical one (spot-org-gate `tagHoldsExactly`) —
      // the box would read as unclaimed and quarantine on the next pass. Refuse before writing; the admin removes the
      // stray spelling in Azure (code pre-review 2026-10-23 P-4). Key NAMES only in the message, never values.
      const stray = Object.keys(existing).filter((k) => isOwnershipTagName(k) && k !== TAG.managedBy && k !== TAG.spotOrg);
      if (stray.length) {
        throw new ClaimRefusedBeforeWriteError(`VM carries an ownership tag spelled differently (${stray.join(', ')}) — remove it in Azure, then adopt again`);
      }
      if (priorityFromVm(vm.priority) !== 'spot') throw new ClaimRefusedBeforeWriteError('spot-only — a non-spot VM cannot be adopted');
      if (exceedsTagLimit(existing, claimTags)) {
        throw new ClaimRefusedBeforeWriteError(`tag write would exceed Azure's 50-tag limit on ${name} (has ${Object.keys(existing).length}) — remove a tag first`);
      }
      const receipt = await this.applyTagPatch(account, rg, name, 'claimUnmanagedVm', 'Merge', claimTags, token);
      // POST-WRITE OWNERSHIP VERIFY (the Tags API has no If-Match): re-read and confirm OUR spotOrg value is
      // the live one — a concurrent claim that landed after ours makes this fail → adoption refused. The
      // AUTHORITATIVE cross-instance arbiter is the DB claim registry the CALLER holds (a unique-index insert
      // BEFORE this tag write — mt-governance adopt) — this verify is the Azure-side belt-and-braces.
      const spotOrgKey = Object.keys(claimTags).find((k) => k === TAG.spotOrg);
      if (spotOrgKey) {
        const after = await client.virtualMachines.get(rg, name);
        // our claim must read back the way every later read checks it: canonical spellings holding our values, no other
        // spelling holding anything else (the shared read rule) — a claim that only verified loosely would pass here and
        // then read as unclaimed on the next worker pass
        if (!claimedByOrg((after.tags ?? {}) as Record<string, unknown>, claimTags[spotOrgKey])) {
          throw new SafeAzureError('VM changed during adoption (concurrent claim) — adoption refused');
        }
        // STEP 4 (§13.4): the fresh read confirmed the effect by the shared ownership read rule → `verified`, with evidence
        await receipt.ticket?.recordVerified({ rule: 'claimedByOrg', claimedByUs: true, tagNames: Object.keys(claimTags) });
      }
    });
  }

  /**
   * TAG-DRIFT RECOVERY write (design §14.3-§14.4): put the ownership tag(s) a drifted box lost BACK — case A merges
   * `spotOrg`, case B merges `managedBy` + `spotOrg` — through the ledger, exactly as a claim is written. It is the
   * SECOND check of the recovery proof: under the per-VM mutex it reads the VM fresh and re-runs conditions 2 and 4-7
   * (`recheckBeforeWrite`: the same machine, no other owner, in scope, the same kind, the shape it was started with)
   * IMMEDIATELY before the send, and refuses with `RecoveryRefusedBeforeWriteError` — recorded NOTHING — when any fails.
   * After the write a fresh read must show the claim by the shared ownership read rule, or the entry stays `landed`.
   *
   * It requires a ledger token (OP-28): it refuses without one before it reads or writes anything. ⛔ LIVE tag write —
   * behind `ALLOW_LIVE_TAG_WRITES` like every other tag writer (`applyTagPatch`).
   */
  async recoverOwnershipTags(account: AccountRef, rg: string, name: string, patch: Record<string, string>, token: LedgerToken, expect: RecoveryExpect): Promise<void> {
    assertLedgerToken(token, 'recoverOwnershipTags');
    const key = `${account.subscriptionId}/${rg}/${name}`;
    await this.tagMutex.run(key, async () => {
      const client = this.clientFor(account);
      const vm = await client.virtualMachines.get(rg, name);
      const existing = (vm.tags ?? {}) as Record<string, string>;
      // THE SECOND CHECK (§14.3), on the read taken under the lock, before anything is recorded or sent
      const refusal = recheckBeforeWrite(
        { azureId: vm.id ?? '', name: vm.name ?? name, instanceId: vm.vmId ?? null, priority: priorityFromVm(vm.priority), tags: existing },
        expect,
      );
      if (refusal) throw new RecoveryRefusedBeforeWriteError(refusal);
      if (exceedsTagLimit(existing, patch)) {
        throw new ClaimRefusedBeforeWriteError(`tag write would exceed Azure's 50-tag limit on ${name} (has ${Object.keys(existing).length}) — remove a tag first`);
      }
      const receipt = await this.applyTagPatch(account, rg, name, 'recoverOwnershipTags', 'Merge', patch, token);
      // POST-WRITE VERIFY by the shared read rule: both tags canonical and ours, no other spelling holding anything else
      const after = await client.virtualMachines.get(rg, name);
      if (!claimedByOrg((after.tags ?? {}) as Record<string, unknown>, expect.nonce)) {
        throw new SafeAzureError('VM changed during recovery (the ownership tags do not read back as ours) — recovery not confirmed');
      }
      await receipt.ticket?.recordVerified({ rule: 'claimedByOrg', claimedByUs: true, tagNames: Object.keys(patch) });
    });
  }

  /**
   * Remove specific tag KEYS (S6 release — drop managedBy so the VM is no longer managed). Serialized per-VM.
   *
   * OWNERSHIP LEDGER (design §13.4, AC1): when `keys` touch an ownership key (`managedBy`, `spotOrg`, any casing) the
   * removal is an ownership write and REQUIRES a ledger token — it refuses without one before reading or writing
   * anything. A removal of non-ownership keys (the project tag) needs none and never touches the ledger.
   */
  async removeTags(account: AccountRef, rg: string, name: string, keys: string[], token?: LedgerToken): Promise<void> {
    const ownership = touchesOwnershipKey(keys);
    if (ownership) assertLedgerToken(token, 'removeTags');
    const key = `${account.subscriptionId}/${rg}/${name}`;
    await this.tagMutex.run(key, async () => {
      const client = this.clientFor(account);
      const vm = await client.virtualMachines.get(rg, name);
      const existing = (vm.tags ?? {}) as Record<string, string>;
      const toDelete: Record<string, string> = {};
      // Azure tag names are case-insensitive: remove every existing spelling of a requested key (codex 2026-10-21 R4-2),
      // or a `ManagedBy` alias would survive a release that removed only `managedBy`.
      const wanted = new Set(keys.map((k) => k.toLowerCase()));
      for (const k of Object.keys(existing)) if (wanted.has(k.toLowerCase())) toDelete[k] = existing[k];
      if (Object.keys(toDelete).length === 0) return; // nothing to remove — no write at all
      // Tags-API selective DELETE (2026-07-23): removes ONLY the named keys — the old full-map PATCH replaced
      // the whole collection and raced concurrent writers on unrelated keys.
      const receipt = await this.applyTagPatch(account, rg, name, 'removeTags', 'Delete', toDelete, ownership ? token : undefined);
      if (!receipt.ticket) return;
      // STEP 4 (§13.4): a fresh read confirms no spelling of a removed key is left; only then is the entry `verified`
      const after = await client.virtualMachines.get(rg, name);
      const left = Object.keys((after.tags ?? {}) as Record<string, string>).filter((k) => wanted.has(k.toLowerCase()));
      if (left.length) throw new SafeAzureError(`tag removal on ${name} could not be confirmed — ${left.join(', ')} still present`);
      await receipt.ticket.recordVerified({ rule: 'removed', removedTagNames: Object.keys(toDelete) });
    });
  }
}
