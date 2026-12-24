import { Injectable } from '@nestjs/common';
import { ComputeManagementClient } from '@azure/arm-compute';
import { NetworkManagementClient } from '@azure/arm-network';
import { AccountRef, credentialFor } from './azure-credential';
import { AzureOperationError, azureOperationError, classifyAzureError } from './azure-error';

/**
 * READS AND DELETES FOR THE JOURNALED BOX DELETE (LIFE-1 Part 2, design/BOX-LIFECYCLE-PLAN.md).
 *
 * This service decides nothing: the executor decides what may be deleted (creation provenance, instance identity,
 * the owner's data-disk choice) and calls `deleteResource` only for a step decided `delete`. What it guarantees:
 *  - an ABSENT resource is reported only for a 404 on that exact id with `ResourceNotFound`/`NotFound` — never for a
 *    missing subscription or group, an auth refusal, throttling or a transport fault;
 *  - "Azure accepted the delete" is reported separately from "the delete finished" (an initial 202 is not removal);
 *  - every failure is an `AzureOperationError` with category, HTTP status and an allow-listed Azure code.
 */

export type DeletableKind = 'vm' | 'nic' | 'public-ip' | 'nsg' | 'disk';

export interface VmInventory {
  id: string;
  name: string;
  vmId: string | null;
  location: string | null;
  /** Availability zones of a zonal VM; empty for a regional one. */
  zones: string[];
  tags: Record<string, string>;
  provisioningState: string | null;
  osDisk: { id: string; name: string; deleteOption: string | null } | null;
  dataDisks: Array<{ id: string; name: string; lun: number | null; deleteOption: string | null }>;
  nics: Array<{ id: string; deleteOption: string | null }>;
}

export interface NicInventory {
  id: string;
  name: string;
  instanceId: string | null;
  tags: Record<string, string>;
  provisioningState: string | null;
  nsgId: string | null;
  ipConfigs: Array<{ publicIpId: string | null; publicIpDeleteOption: string | null }>;
}

export interface ResourceInventory {
  id: string;
  name: string;
  instanceId: string | null;
  tags: Record<string, string>;
  provisioningState: string | null;
  /** For a disk: the VM it is attached to, if any (Azure `managedBy`). */
  attachedTo: string | null;
  /** For a disk: Azure's `diskState` (Unattached / Attached / Reserved / …); null otherwise. */
  diskState: string | null;
  sizeGiB: number | null;
  sku: string | null;
  location: string | null;
  zones: string[];
}

/**
 * A resource id outside the account's subscription. Not an Azure answer: the SDK client is bound to the account's
 * subscription and would look in the WRONG place — a 404 there would read as "deleted". So it is refused outright, and
 * it is deliberately NOT an `AzureOperationError`, so no caller can mistake it for an observation.
 */
export class ScopeMismatchError extends Error {
  constructor() {
    super('the resource is outside the Azure account\'s subscription — refused');
    this.name = 'ScopeMismatchError';
  }
}

function assertInSubscription(account: AccountRef, id: string): void {
  const m = /^\/subscriptions\/([^/]+)\//i.exec(id);
  if (!m || m[1].toLowerCase() !== account.subscriptionId.toLowerCase()) throw new ScopeMismatchError();
}

/** core-lro's own words for an operation that ENDED unsuccessfully (as opposed to polling that broke off). */
const LRO_FAILED = /^The long-running operation has failed(?:\. ([A-Za-z]{1,64})\.)?/;
const LRO_CANCELED = /^Operation was canceled$/;

/**
 * Did the long-running operation reach a terminal failure (Azure finished it unsuccessfully)? core-lro throws a plain
 * `Error` without an HTTP status for that; a refused or broken POLL arrives as a RestError with a status or a transport
 * code, and proves nothing about the operation itself (review W4A-A5).
 */
export function lroTerminalFailure(err: unknown): { code: string | null } | null {
  const e = err as { statusCode?: unknown; message?: unknown } | null;
  if (!e || e.statusCode !== undefined || typeof e.message !== 'string') return null;
  const m = LRO_FAILED.exec(e.message);
  if (m) return { code: m[1] ?? null };
  return LRO_CANCELED.test(e.message) ? { code: 'Canceled' } : null;
}

/** Split a full ARM id into its resource group and name (case preserved). */
export function rgAndName(id: string): { rg: string; name: string } {
  const m = /\/resourceGroups\/([^/]+)\/providers\/[^/]+\/[^/]+\/([^/]+)$/i.exec(id);
  if (!m) throw new Error(`not a resource id: ${id.slice(0, 120)}`);
  return { rg: m[1], name: m[2] };
}

/** A 404 that means THIS resource does not exist (not its group, not the subscription). */
export function isExactNotFound(err: unknown): boolean {
  const e = err as { statusCode?: unknown; code?: unknown } | null;
  return e?.statusCode === 404 && (e.code === 'ResourceNotFound' || e.code === 'NotFound');
}

/** A delete REFUSAL that may pass if tried again later (throttling, unavailability, transport) — not a decision. */
export function isTemporaryRefusal(err: unknown): boolean {
  // a wrapped error carries its category; re-classifying its safe text would read words, not the verdict
  if (err instanceof AzureOperationError) return err.category === 'network';
  return classifyAzureError(err) === 'network';
}

const tagsOf = (t: unknown): Record<string, string> => (t ?? {}) as Record<string, string>;

@Injectable()
export class AzureDeleteOps {
  private compute(account: AccountRef): ComputeManagementClient {
    return new ComputeManagementClient(credentialFor(account), account.subscriptionId);
  }

  private network(account: AccountRef): NetworkManagementClient {
    return new NetworkManagementClient(credentialFor(account), account.subscriptionId);
  }

  /** The VM with everything the delete needs; null only when this exact VM does not exist. */
  async readVm(account: AccountRef, id: string): Promise<VmInventory | null> {
    assertInSubscription(account, id);
    const { rg, name } = rgAndName(id);
    try {
      const vm = await this.compute(account).virtualMachines.get(rg, name);
      const sp = vm.storageProfile;
      return {
        id: vm.id ?? '',
        name: vm.name ?? name,
        vmId: vm.vmId ?? null,
        location: vm.location ?? null,
        zones: vm.zones ?? [],
        tags: tagsOf(vm.tags),
        provisioningState: vm.provisioningState ?? null,
        osDisk: sp?.osDisk?.managedDisk?.id
          ? { id: sp.osDisk.managedDisk.id, name: sp.osDisk.name ?? '', deleteOption: sp.osDisk.deleteOption ?? null }
          : null,
        dataDisks: (sp?.dataDisks ?? []).filter((d) => d.managedDisk?.id).map((d) => ({
          id: d.managedDisk!.id!, name: d.name ?? '', lun: d.lun ?? null, deleteOption: d.deleteOption ?? null,
        })),
        nics: (vm.networkProfile?.networkInterfaces ?? []).filter((n) => n.id).map((n) => ({ id: n.id!, deleteOption: n.deleteOption ?? null })),
      };
    } catch (err) {
      if (isExactNotFound(err)) return null;
      throw azureOperationError('read the VM', err);
    }
  }

  async readNic(account: AccountRef, id: string): Promise<NicInventory | null> {
    assertInSubscription(account, id);
    const { rg, name } = rgAndName(id);
    try {
      const nic = await this.network(account).networkInterfaces.get(rg, name);
      return {
        id: nic.id ?? id,
        name: nic.name ?? name,
        instanceId: nic.resourceGuid ?? null,
        tags: tagsOf(nic.tags),
        provisioningState: nic.provisioningState ?? null,
        nsgId: nic.networkSecurityGroup?.id ?? null,
        ipConfigs: (nic.ipConfigurations ?? []).map((c) => ({
          publicIpId: c.publicIPAddress?.id ?? null,
          publicIpDeleteOption: c.publicIPAddress?.deleteOption ?? null,
        })),
      };
    } catch (err) {
      if (isExactNotFound(err)) return null;
      throw azureOperationError('read the network card', err);
    }
  }

  /** A public IP, NSG or disk; null only when this exact resource does not exist. */
  async readResource(account: AccountRef, kind: 'public-ip' | 'nsg' | 'disk', id: string): Promise<ResourceInventory | null> {
    assertInSubscription(account, id);
    const { rg, name } = rgAndName(id);
    try {
      if (kind === 'disk') {
        const d = await this.compute(account).disks.get(rg, name);
        return {
          id: d.id ?? id, name: d.name ?? name, instanceId: d.uniqueId ?? null, tags: tagsOf(d.tags),
          provisioningState: d.provisioningState ?? null, attachedTo: d.managedBy ?? null, diskState: d.diskState ?? null,
          sizeGiB: d.diskSizeGB ?? null, sku: d.sku?.name ?? null, location: d.location ?? null, zones: d.zones ?? [],
        };
      }
      const net = this.network(account);
      const r = kind === 'public-ip' ? await net.publicIPAddresses.get(rg, name) : await net.networkSecurityGroups.get(rg, name);
      return {
        id: r.id ?? id, name: r.name ?? name, instanceId: r.resourceGuid ?? null, tags: tagsOf(r.tags),
        provisioningState: r.provisioningState ?? null, attachedTo: null, diskState: null, sizeGiB: null,
        sku: kind === 'public-ip' ? ((r as { sku?: { name?: string } }).sku?.name ?? null) : null,
        location: r.location ?? null, zones: [],
      };
    } catch (err) {
      if (isExactNotFound(err)) return null;
      throw azureOperationError(`read the ${kind}`, err);
    }
  }

  /** Every managed disk in one resource group of the account's subscription (read-only; for the kept-disks list). */
  async listDisksInGroup(account: AccountRef, rg: string): Promise<ResourceInventory[]> {
    const out: ResourceInventory[] = [];
    try {
      for await (const d of this.compute(account).disks.listByResourceGroup(rg)) {
        if (!d.id) continue;
        assertInSubscription(account, d.id);
        out.push({
          id: d.id, name: d.name ?? '', instanceId: d.uniqueId ?? null, tags: tagsOf(d.tags),
          provisioningState: d.provisioningState ?? null, attachedTo: d.managedBy ?? null, diskState: d.diskState ?? null,
          sizeGiB: d.diskSizeGB ?? null, sku: d.sku?.name ?? null, location: d.location ?? null, zones: d.zones ?? [],
        });
      }
    } catch (err) {
      if (err instanceof ScopeMismatchError) throw err;
      throw azureOperationError('list the disks', err);
    }
    return out;
  }

  /**
   * Delete one resource the executor decided to delete. `accepted` runs after Azure accepted the request and BEFORE
   * the wait for completion, with the poller's serialized state (null when it gives none or it is oversized), so the
   * journal can move from `sending` to `sent` and a later attempt can resume the SAME operation without re-sending.
   * Resolves only on terminal success. Errors are an `AzureOperationError` whose `.phase` says what failed:
   *  - 'send'     — Azure refused (or never received) the request;
   *  - 'terminal' — the operation ran and ENDED unsuccessfully (core-lro "has failed" / "was canceled");
   *  - 'poll'     — waiting for the operation broke off (a refused status read, a transport fault): proves nothing.
   * An error thrown by `accepted` itself (the journal) is passed through untouched — it is not an Azure answer.
   */
  async deleteResource(account: AccountRef, kind: DeletableKind, id: string,
    accepted: (pollerState: string | null) => Promise<void>): Promise<void> {
    assertInSubscription(account, id);
    let poller: Poller;
    try {
      poller = await this.begin(account, kind, id);
    } catch (err) {
      throw withPhase(azureOperationError(`delete the ${kind}`, err), 'send');
    }
    await accepted(serialize(poller));
    await this.waitFor(poller, kind);
  }

  /**
   * Resume waiting for a DELETE an earlier attempt already sent, from its serialized poller state (B4 "unknown |
   * stored poller state → resume polling"). Sends nothing new. Errors as for `deleteResource` ('terminal' / 'poll').
   */
  async resumeDelete(account: AccountRef, kind: DeletableKind, id: string, pollerState: string): Promise<void> {
    assertInSubscription(account, id);
    let poller: Poller;
    try {
      poller = await this.begin(account, kind, id, pollerState);
    } catch (err) {
      throw withPhase(azureOperationError(`resume waiting for the ${kind} delete`, err), 'poll');
    }
    await this.waitFor(poller, kind);
  }

  private async begin(account: AccountRef, kind: DeletableKind, id: string, resumeFrom?: string): Promise<Poller> {
    const { rg, name } = rgAndName(id);
    const options = resumeFrom ? { resumeFrom } : undefined;
    if (kind === 'vm') return this.compute(account).virtualMachines.beginDelete(rg, name, options);
    if (kind === 'disk') return this.compute(account).disks.beginDelete(rg, name, options);
    if (kind === 'nic') return this.network(account).networkInterfaces.beginDelete(rg, name, options);
    if (kind === 'public-ip') return this.network(account).publicIPAddresses.beginDelete(rg, name, options);
    return this.network(account).networkSecurityGroups.beginDelete(rg, name, options);
  }

  private async waitFor(poller: Poller, kind: DeletableKind): Promise<void> {
    try {
      await poller.pollUntilDone();
    } catch (err) {
      const terminal = lroTerminalFailure(err);
      if (terminal) {
        const e = azureOperationError(`delete the ${kind}`, err);
        throw withPhase(new AzureOperationError(e.step, e.category, e.message, e.status, terminal.code, e.retryAfterMs), 'terminal');
      }
      throw withPhase(azureOperationError(`delete the ${kind}`, err), 'poll');
    }
  }
}

type Poller = { pollUntilDone: () => Promise<unknown>; toString?: () => string };

export type DeletePhase = 'send' | 'terminal' | 'poll';

function withPhase(e: AzureOperationError, phase: DeletePhase): AzureOperationError & { phase: DeletePhase } {
  return Object.assign(e, { phase });
}

const POLLER_STATE_MAX = 16_384;

/** The poller's own serialization, when it is one (a JSON object) and small enough to journal. */
function serialize(poller: Poller): string | null {
  if (typeof poller.toString !== 'function' || poller.toString === Object.prototype.toString) return null;
  const s = poller.toString();
  return typeof s === 'string' && s.startsWith('{') && s.length <= POLLER_STATE_MAX ? s : null;
}
