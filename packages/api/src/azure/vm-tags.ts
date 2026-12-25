/**
 * Tag schema + pure helpers. Azure VM TAGS are the source of truth for
 * desired-state and schedule; these functions parse/normalize them and are
 * fully unit-testable (no Azure I/O).
 */

import { OWNERSHIP_NAMES } from './ownership-names';

// The four ownership names below are the GENERATION-1 ones. Code that decides ownership or writes marks does not use
// them directly: it takes the names of the connection's generation (spot-org-gate.ts, creation-provenance.ts).
//
// Intent lives in tags. Note: there is intentionally NO "desiredPowerState" tag —
// manual override IS the manual intent (see desired-state.ts). The worker only
// READS these; it never writes intent back.
export const TAG = {
  managedBy: OWNERSHIP_NAMES[1].managedBy,
  spotOrg: OWNERSHIP_NAMES[1].owner, // multi-tenant: the owning account's spOrgNonce — the per-org isolation gate (see spot-org-gate.ts)
  project: 'project',
  scheduleEnabled: 'scheduleEnabled', // 'true' | 'false'
  openUk: 'openUk', // 'HH:MM' (local to scheduleTz — the tag name is historical; the window is NOT UK-fixed)
  closeUk: 'closeUk', // 'HH:MM' (local to scheduleTz)
  days: 'days', // ISO weekdays, e.g. '1,2,3,4,5' (1=Mon..7=Sun)
  // Per-box IANA timezone the open/close window is expressed in (e.g. 'America/New_York'). Absent → the org
  // default → the deployment SCHEDULE_TZ. Lets users in different countries schedule in their own local time
  // (owner decision 2026-07-11: org default + per-box override). Resolved via resolveScheduleTz.
  scheduleTz: 'scheduleTz',
  manualOverride: 'manualOverride', // 'none' | 'run' | 'stop'
  manualOverrideUntil: 'manualOverrideUntil', // '' (sticky — a MANUAL start/stop and wake-expiry write this; so do birth/wake on a box with no schedule) | an ISO timestamp, honoured if present (since 2026-10-27 OVERRIDE=NONE the provisioner at birth AND the activator wake write a bounded 'until' = the next schedule close on a scheduled box; a manual start is sticky by design); read it ONLY through effectiveOverride
  // M6 §2.1 override provenance: a small JSON tag = {actionId, wakeRequestId, source, expiresAt}. The reconciler
  // IGNORES this (it reads only manualOverride/manualOverrideUntil — contract unchanged); it is the §2.1 CAS token
  // every override-tag writer (manual applyOverride · wake ingress · WakeExpiryService) stamps with a fresh actionId.
  manualOverrideMeta: 'manualOverrideMeta',
  spotStartFailures: 'spotStartFailures', // integer string (spot capacity-failure counter)
  // create-box provenance (design/CREATE-BOX-LIVE-DESIGN.md, codex R2-B1): every resource of a wizard create
  // carries the reservation row's id, so a VM that lands AFTER a timeout/crash is matched back to its pending
  // row by the reaper instead of double-counting the plan cap.
  spotCreateId: OWNERSHIP_NAMES[1].createId,
  // CREATION MARKER (owner rule 2026-10-07 "nothing the app did not create may be deleted", LIFE-1 Part P): written by
  // the call that CREATES a resource, never by adoption or any re-stamp. See creation-provenance.ts.
  spotCreatedBy: OWNERSHIP_NAMES[1].createdBy,
  // UI-P1-003 wave 6: the purpose chosen in the create wizard (dev | staging | prod | ci | ml), written ONCE by the live
  // create. A label for people and Azure-side filtering — no worker reads it and no worker writes it (intent stays
  // read-only for the worker; this is not an intent tag).
  environment: 'environment',
} as const;

export const MANAGED_BY_VALUE = OWNERSHIP_NAMES[1].managedValue;

export type PowerState =
  | 'running'
  | 'deallocated'
  | 'stopped'
  | 'starting'
  | 'stopping'
  | 'deallocating'
  | 'unknown';

export type Priority = 'spot' | 'ondemand';
/** A priority as READ from a cloud: one of the two kinds, or `unknown` when the value was not one we recognise. */
export type ObservedPriority = Priority | 'unknown';
export type DesiredState = 'running' | 'stopped';
export type ManualOverride = 'none' | 'run' | 'stop';

export interface Schedule {
  enabled: boolean;
  openMin: number; // minutes from midnight
  closeMin: number;
  days: number[]; // ISO weekdays 1..7
}

export interface ManagedVm {
  azureId: string;
  name: string;
  resourceGroup: string;
  region: string;
  size: string;
  priority: ObservedPriority; // `unknown` = mirrored for visibility, NEVER powered (mt-reconcile.service.ts)
  powerState: PowerState;
  maxPrice?: number; // spot bid ceiling (-1 = up to on-demand); undefined for on-demand
  evictionPolicy?: string; // "Deallocate" | "Delete"
  tags: Record<string, string>;
  /** Azure's per-instance id (`vmId`): a delete + recreate at the same address gets a NEW one (LIFE-1 Part 2 A4). */
  vmId?: string | null;
  /** Availability zones the VM is pinned to; empty for a regional VM; absent when not read (LIFE-1 W6 placement). */
  zones?: string[];
  /** When the cloud created this VM (Azure `timeCreated`, ISO-8601); absent when the read did not return it — never guessed. */
  createdAt?: string;
}

/** Extract the resource group from a full ARM resource id (case-insensitive). */
export function resourceGroupFromId(id: string): string {
  const parts = id.split('/');
  const idx = parts.findIndex((p) => p.toLowerCase() === 'resourcegroups');
  if (idx === -1 || idx + 1 >= parts.length) {
    throw new Error(`Cannot parse resource group from id: ${id}`);
  }
  return parts[idx + 1];
}

/** Map an Azure 'PowerState/xxx' status code to our normalized state. */
export function normalizePowerState(code: string | undefined | null): PowerState {
  if (!code) return 'unknown';
  const s = code.replace(/^PowerState\//i, '').toLowerCase();
  switch (s) {
    case 'running':
    case 'deallocated':
    case 'stopped':
    case 'starting':
    case 'stopping':
    case 'deallocating':
      return s;
    default:
      return 'unknown';
  }
}

/**
 * The ARM `properties.priority` as a kind. ARM OMITS the property for a Regular VM, so absent reads as on-demand —
 * that is Azure's documented shape, not a guess. What is no longer guessed (2026-09-19): a PRESENT value that is
 * neither `Spot` nor `Regular`. It used to collapse to on-demand too, which turned "we could not tell" into a
 * definite kind before any gate could refuse it. It is `unknown` now, and the gates fail closed on it.
 */
export function priorityFromVm(vmPriority: string | undefined | null): ObservedPriority {
  const v = (vmPriority ?? '').trim().toLowerCase();
  if (v === 'spot') return 'spot';
  if (v === '' || v === 'regular') return 'ondemand';
  return 'unknown';
}

/** Parse 'HH:MM' → minutes from midnight, or null if invalid. */
export function parseHhmm(value: string | undefined): number | null {
  if (!value) return null;
  const m = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h < 0 || h > 23 || min < 0 || min > 59) return null;
  return h * 60 + min;
}

/** Parse '1,2,3,4,5' → [1,2,3,4,5] (ISO weekdays), deduped & valid only. */
export function parseDays(value: string | undefined): number[] {
  if (!value) return [];
  const set = new Set<number>();
  for (const part of value.split(',')) {
    const n = Number(part.trim());
    if (Number.isInteger(n) && n >= 1 && n <= 7) set.add(n);
  }
  return [...set].sort((a, b) => a - b);
}

/**
 * Build a Schedule from tags. Disabled (enabled:false) when the flag is off,
 * times are unparseable, or the window is not a valid same-day open<close.
 * Overnight windows are intentionally not supported (kept simple & predictable).
 */
export function parseSchedule(tags: Record<string, string>): Schedule {
  const openMin = parseHhmm(tags[TAG.openUk]);
  const closeMin = parseHhmm(tags[TAG.closeUk]);
  const days = parseDays(tags[TAG.days]);
  const flagOn = tags[TAG.scheduleEnabled] === 'true';
  const valid = openMin !== null && closeMin !== null && openMin < closeMin && days.length > 0;
  return {
    enabled: flagOn && valid,
    openMin: openMin ?? 0,
    closeMin: closeMin ?? 0,
    days,
  };
}

export function parseOverride(tags: Record<string, string>): ManualOverride {
  const v = tags[TAG.manualOverride];
  return v === 'run' || v === 'stop' ? v : 'none';
}

/**
 * Override expiry as a concrete Date, or null when sticky/empty/unparseable.
 * Mirrors effectiveDesired's expiry parsing exactly: a value is a deadline only
 * if it parses to a real timestamp; everything else (empty/garbage) is null.
 */
export function parseOverrideUntil(tags: Record<string, string>): Date | null {
  const v = tags[TAG.manualOverrideUntil];
  if (!v) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}

export interface ScheduleView {
  enabled: boolean;
  openUk: string | null;
  closeUk: string | null;
  days: number[];
}

/** UI-friendly schedule projection (keeps the raw HH:MM strings). */
export function scheduleView(tags: Record<string, string>): ScheduleView {
  const s = parseSchedule(tags);
  return {
    enabled: s.enabled,
    openUk: tags[TAG.openUk] || null,
    closeUk: tags[TAG.closeUk] || null,
    days: s.days,
  };
}

/** Azure caps a resource at 50 tags. True if applying `patch` over `existing` would exceed it (§3.6 pure). */
export const AZURE_TAG_LIMIT = 50;
export function exceedsTagLimit(existing: Record<string, string>, patch: Record<string, string>): boolean {
  return Object.keys({ ...existing, ...patch }).length > AZURE_TAG_LIMIT;
}
