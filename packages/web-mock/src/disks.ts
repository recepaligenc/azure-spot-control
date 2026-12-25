// Per-box managed disks (S3 stateful) — what the mock's "Azure" holds attached to each box. Disks bill 24/7 even
// deallocated, so monthlyCost is disclosed (never $0 for a managed disk).
//
// A module of its own (LIFE-1 W6) because two route families read it: the box routes in handlers.ts (list / add /
// grow / detach) and the box-lifecycle routes (a Delete's inventory, keeping a data disk, attaching a kept disk, the
// kept-disk status read). One store, so a disk kept by a Delete and later attached is the SAME disk everywhere.
//
// Ids are ARM-shaped (`/subscriptions/<sub>/resourceGroups/<rg>/providers/Microsoft.Compute/disks/<name>`) exactly as
// the real `listDisks` returns them, because the kept-disk routes refuse anything else (the real ID_SHAPE check), and a
// disk's resource group is its account's — so a disk of one account can never be attached to another account's box.
import type { VmDisk } from '@idlezero/contracts';
import { db, MOCK_SUBSCRIPTION_ID } from './data';
import { getScenario } from './scenarios';

/** A box's disk as the mock stores it: the wire `VmDisk` plus Azure's per-instance id (never sent on `GET disks`). */
export type MockDisk = VmDisk & { instanceId?: string };

export const DISK_RATE: Record<string, number> = { Premium_LRS: 0.135, StandardSSD_LRS: 0.075, Standard_LRS: 0.05 }; // ~$/GiB-mo
export const diskCost = (giB: number, sku: string) => Math.round(giB * (DISK_RATE[sku] ?? 0.1) * 100) / 100;

/** Each seeded account's granted resource group (the real `scopeRg`); boxes and their disks live there. */
const ACCOUNT_RG: Record<string, string> = { acc1: 'orion-rg', acc2: 'adl-rg', acc3: 'personal-rg' };
export const resourceGroupOf = (accountId: string): string => ACCOUNT_RG[accountId] ?? 'spot-rg';
export const diskArmId = (accountId: string, name: string): string =>
  `/subscriptions/${MOCK_SUBSCRIPTION_ID}/resourceGroups/${resourceGroupOf(accountId)}/providers/Microsoft.Compute/disks/${name}`;
/** The real KeptDisksService ID_SHAPE: subscription, resource group, disk name. */
export const DISK_ID_SHAPE = /^\/subscriptions\/([^/]+)\/resourceGroups\/([^/]+)\/providers\/Microsoft\.Compute\/disks\/([^/]+)$/i;

/** Azure's uniqueId for a disk instance — a GUID; deterministic per session so a test can name one. */
let instanceSeq = 0;
export function newInstanceId(): string {
  instanceSeq += 1;
  return `5e1d0000-0000-4000-8000-${instanceSeq.toString(16).padStart(12, '0')}`;
}

/**
 * Which zones each seeded box is pinned to (`MtVm.zones`, LIFE-1 W6). Most boxes are regional (`[]`); vm4 sits in
 * westeurope zone 2, so the attach filter has a box to EXCLUDE for a regional LRS disk and to INCLUDE for a ZRS one.
 * Boxes the mock creates are regional, as the real create makes them.
 */
const BOX_ZONES: Record<string, string[]> = { vm4: ['2'] };
export const zonesOf = (vmId: string): string[] => [...(BOX_ZONES[vmId] ?? [])];

/**
 * Which key encrypts each box's disk at rest — VARIED on purpose (2026-09-19, decision D13 group A).
 *
 * Every mock disk said `platform` until the badge was built, so in mock mode the new label could only ever
 * render one of its four states and the other three were invisible to anyone reviewing the screen. §4.0 asks
 * the mock to carry REPRESENTATIVE states, not the single happy one: a customer-managed key is a deliberate
 * choice a real customer makes, and `unknown` is what a restricted read returns — the state whose wording
 * matters most, because it must never read as "unencrypted".
 */
const MOCK_DISK_ENCRYPTION: Record<string, MockDisk['encryption']> = {
  vm3: 'customer', // a box whose org brought its own key
  vm5: 'unknown', // the read did not come back — shown dimmed, and never as "not encrypted"
};

/**
 * Seeded DATA disks (LIFE-1 W6), so the delete dialog's choice and its "these stay" group are demoable on real boxes
 * (`/x/…`): vm1 has one disk the app created AND one it did not; vm3 one app disk; vm4 one app disk in its zone (the
 * "keeping a zonal disk may only keep its data" wording). vm2 and vm5 have none — a real delete with nothing to choose.
 */
const SEED_DATA_DISKS: Record<string, Array<{ name: string; sizeGiB: number; sku: string; createdByApp: boolean }>> = {
  vm1: [
    { name: 'spot-devbox-orion-data-0', sizeGiB: 256, sku: 'Premium_LRS', createdByApp: true },
    { name: 'orion-shared-scratch', sizeGiB: 512, sku: 'StandardSSD_LRS', createdByApp: false }, // attached by hand in Azure
  ],
  vm3: [{ name: 'spot-blocked-data-0', sizeGiB: 128, sku: 'StandardSSD_LRS', createdByApp: true }],
  vm4: [{ name: 'spot-idle-web-data-0', sizeGiB: 64, sku: 'Premium_LRS', createdByApp: true }],
};

export const vmDisks = new Map<string, MockDisk[]>();

export function disksFor(vmId: string): MockDisk[] {
  if (!vmDisks.has(vmId)) {
    const accountId = db.vms.find((v) => v.id === vmId)?.accountId ?? '';
    const zones = zonesOf(vmId);
    // vm4 demos an EPHEMERAL OS disk (local SSD, free, WIPED on deallocate) — the scale-to-zero footgun warning
    const ephemeral = vmId === 'vm4';
    const encryption = MOCK_DISK_ENCRYPTION[vmId] ?? 'platform';
    const os: MockDisk = ephemeral
      // no managed disk → no ARM id and no zones, exactly as the real listDisks reports an ephemeral OS disk
      ? { id: `${vmId}-osdisk-ephemeral`, name: `${vmId}-osdisk (ephemeral)`, role: 'os', sizeGiB: 64, sku: 'Ephemeral (local SSD)', lun: null, monthlyCost: 0, currency: 'USD', encryption, ephemeral: true }
      : { id: diskArmId(accountId, `${vmId}-osdisk`), name: `${vmId}-osdisk`, role: 'os', sizeGiB: 128, sku: 'Premium_LRS', lun: null, monthlyCost: diskCost(128, 'Premium_LRS'), currency: 'USD', encryption, ephemeral: false, zones, instanceId: newInstanceId() };
    const data = (SEED_DATA_DISKS[vmId] ?? []).map((d, lun): MockDisk => ({
      id: diskArmId(accountId, d.name), name: d.name, role: 'data', sizeGiB: d.sizeGiB, sku: d.sku, lun,
      monthlyCost: diskCost(d.sizeGiB, d.sku), currency: 'USD', encryption, ephemeral: false,
      createdByApp: d.createdByApp, zones: [...zones], instanceId: newInstanceId(),
    }));
    vmDisks.set(vmId, [os, ...data]);
  }
  return vmDisks.get(vmId)!;
}

/**
 * The `GET /mt/vms/:id/disks` wire shape. Each disk carries Azure's per-instance id (`VmDisk.instanceId`, REQ-BOX-TEMPLATE) so a
 * delete can bind the person's choice to the disks they saw. Under `disk-identity-missing` the read returns DATA disks without
 * it — the case where the dialog cannot name a disk and sends it as not chosen.
 */
export function publicDisks(vmId: string): VmDisk[] {
  const withoutIdentity = getScenario() === 'disk-identity-missing';
  return disksFor(vmId).map(({ instanceId, ...wire }) => (instanceId && !(withoutIdentity && wire.role === 'data') ? { ...wire, instanceId } : wire));
}

/** A NEW empty data disk the app creates for a box (`POST /mt/vms/:id/disks`): in the box's zone, app-created. */
export function newDataDisk(vmId: string, sizeGiB: number, sku: string): MockDisk {
  const vm = db.vms.find((v) => v.id === vmId);
  const list = disksFor(vmId);
  const lun = list.filter((d) => d.role === 'data').reduce((max, d) => Math.max(max, (d.lun ?? -1) + 1), 0);
  return {
    id: diskArmId(vm?.accountId ?? '', `${vmId}-data-${lun}`), name: `${vmId}-data-${lun}`, role: 'data', sizeGiB, sku, lun,
    monthlyCost: diskCost(sizeGiB, sku), currency: 'USD', encryption: 'platform', ephemeral: false,
    createdByApp: true, zones: zonesOf(vmId), instanceId: newInstanceId(),
  };
}

export function resetDisks(): void {
  vmDisks.clear();
  instanceSeq = 0;
}
