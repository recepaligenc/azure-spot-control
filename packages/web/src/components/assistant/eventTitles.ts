import type { MtNotification } from '../../api';

/**
 * PURE title rule of the Assistant page's Events rows (UI-F-007). Every row is titled by WHAT it is about, never by its
 * category: the machine's name, or "Organisation" when the event concerns no single machine. The category is a separate
 * small label beside the title. No React here, so the rule is testable without mounting the shell.
 *
 * - An eviction-history event names its machine by the AZURE id. A machine in the list gives its name (and its platform
 *   id, so "Ask the assistant" opens the chat about it); a machine no longer in the list keeps the name the event carries
 *   (the Azure id's last segment), never a made-up "A machine".
 * - A notification about a machine carries it (UI-F-010): `vmName`, and `vmId` while the server still mirrors the
 *   machine. That field wins over everything else, so a notice about a machine not in the list still reads its name.
 * - Only a notification WITHOUT the field (from a server that predates it) falls back to its sentence, which the server
 *   starts with the machine's Azure name for a machine event ("ci-runner: …", "ci-runner is capacity-blocked …"). Only a
 *   name of a machine in the list is matched there, so an account or budget name at the start of the sentence
 *   ("acme-eu: …") is never taken for a machine; a notice about an unlisted machine then reads "Organisation".
 */

export const ORGANISATION_TITLE = 'Organisation';

/** The category label of a row: the notification kinds, plus the eviction-history actions mapped onto them. */
export const KIND_LABEL: Record<MtNotification['kind'], string> = {
  eviction: 'Eviction', idle: 'Idle sleep', budget: 'Budget', health: 'Account health', cost: 'Cost',
};

/** The eviction-history actions the Events tab lists, each with its sentence and its category (as the notification feed
 * classifies the same action: evicted/recovered → eviction, capacity-blocked → health). */
export const HISTORY_ACTION: Record<string, { text: string; kind: MtNotification['kind'] }> = {
  evicted: { text: 'Evicted: Azure took the spot capacity back', kind: 'eviction' },
  recovered: { text: 'Back after an eviction', kind: 'eviction' },
  'capacity-blocked': { text: 'Could not start: no spot capacity', kind: 'health' },
};

/** The machine fields the rule reads (a subset of `MtVm`). */
export interface EventMachine { id: string; azureId: string; name: string }

/** A row's title and the platform machine id its "Ask the assistant" opens (null = the Events page topic). */
export interface EventTitle { title: string; vmId: string | null }

/** The machine name inside an Azure resource id (its last path segment); the id itself when it has no segments. */
export function azureMachineName(azureId: string): string {
  return azureId.split('/').filter(Boolean).pop() ?? azureId;
}

/** Title of an eviction-history event, from the Azure id it carries (`AuditEntry.vmId`). */
export function historyEventTitle(vmAzureId: string | null | undefined, byAzureId: ReadonlyMap<string, EventMachine>): EventTitle {
  if (!vmAzureId) return { title: ORGANISATION_TITLE, vmId: null };
  const vm = byAzureId.get(vmAzureId);
  if (vm) return { title: vm.name, vmId: vm.id };
  return { title: azureMachineName(vmAzureId), vmId: null };
}

/** True when `text` starts with `name` as a whole word: followed by the end, a colon or a space. */
function startsWithName(text: string, name: string): boolean {
  if (!name || text.length < name.length || text.slice(0, name.length).toLowerCase() !== name.toLowerCase()) return false;
  const next = text.charAt(name.length);
  return next === '' || next === ':' || next === ' ';
}

/**
 * Title of a notification: the machine the server says it is about (`about`, UI-F-010) — titled by its listed name when
 * listed, else by the name the notification carries; without that field, the listed machine its sentence starts with
 * (the longest name wins), else "Organisation".
 */
export function notificationTitle(text: string, machines: readonly EventMachine[],
  about?: Pick<MtNotification, 'vmId' | 'vmName'>): EventTitle {
  if (about?.vmId || about?.vmName) {
    const listed = about.vmId ? machines.find((vm) => vm.id === about.vmId) : undefined;
    const title = listed?.name ?? about.vmName;
    if (title) return { title, vmId: about.vmId ?? null };
  }
  let best: { vm: EventMachine; len: number } | null = null;
  for (const vm of machines) {
    for (const name of [vm.name, azureMachineName(vm.azureId)]) {
      if (startsWithName(text, name) && (!best || name.length > best.len)) best = { vm, len: name.length };
    }
  }
  return best ? { title: best.vm.name, vmId: best.vm.id } : { title: ORGANISATION_TITLE, vmId: null };
}
