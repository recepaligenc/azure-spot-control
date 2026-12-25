import type { BoxTemplateV1, CostEstimateRequestV1, TemplateSettingV1 } from '@idlezero/contracts';
import type { SaasRole } from '../components/SaasSidebar';

/**
 * PURE rules for box templates (REQ-BOX-TEMPLATE, design/BOX-TEMPLATES-DESIGN.md §3.3). The Templates screen, the
 * delete dialog and the create form read the same answers from here, so a wording, grammar or eligibility change reaches
 * every screen at once (global §1.6 author rule 2: one canonical rule per contract).
 */

/** The template-name grammar (the server's `^[a-z0-9-]{1,64}$`); UI-CONSISTENCY §5a type `box-template-name`. */
export const TEMPLATE_NAME_RE = /^[a-z0-9-]{1,64}$/;
export const TEMPLATE_NAME_MAX = 64;
export const TEMPLATE_NAME_ALLOWED = 'lowercase letters, digits and hyphen, 1–64 characters';

/** The field error for a template name, or null when it is usable. `taken` = the other templates' names (compared lower-cased). */
export function templateNameError(name: string, taken: readonly string[] = []): string | null {
  if (name === '') return 'Enter a name.';
  if (!TEMPLATE_NAME_RE.test(name)) return `Use ${TEMPLATE_NAME_ALLOWED}.`;
  if (taken.some((t) => t.toLowerCase() === name.toLowerCase())) return 'A template with this name already exists.';
  return null;
}

/** The OS disclosure — a template starts a FRESH machine (decision Q1), never a copy of the old one's contents. */
export const OS_NOTE = 'Latest Ubuntu 22.04 image at create time — a fresh machine; installed software and files are not included.';

/** Roles that may see money on a template card (the Cost & FinOps audience); the others read "estimate shown to admins". */
export const CAN_SEE_PRICES: readonly SaasRole[] = ['admin', 'finops', 'auditor'];
/** Only an org-admin saves, renames, deletes and starts from a template (the server re-checks, §5.2). */
export const CAN_MANAGE_TEMPLATES: readonly SaasRole[] = ['admin'];

/** `Known<T>` → its value, `Unknown` → undefined. The one reading of a saved setting. */
export function knownValue<T>(s: TemplateSettingV1<T>): T | undefined {
  return s.kind === 'known' ? s.value : undefined;
}

/** Plain words for a setting the app could not read at save time. */
export function unknownReason(s: TemplateSettingV1<unknown>): string | null {
  return s.kind === 'unknown' ? s.reason : null;
}

const NOT_KNOWN = 'not known';

/** `<template name truncated to 64-1-digits(n)>-<n>` for the first n ≥ 2 that is not a taken box name. */
export function suggestFreeBoxName(templateName: string, takenBoxNames: Iterable<string>): string {
  const taken = new Set([...takenBoxNames].map((n) => n.toLowerCase()));
  for (let n = 2; ; n += 1) {
    const digits = String(n).length;
    const candidate = `${templateName.slice(0, TEMPLATE_NAME_MAX - 1 - digits)}-${n}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
}

/** The name the delete dialog prefills: the box's own name when it is a valid, free template name, else a numbered free one. */
export function suggestTemplateName(boxName: string, takenTemplateNames: readonly string[]): string {
  const base = boxName.toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/-+/g, '-').slice(0, TEMPLATE_NAME_MAX);
  if (base !== '' && templateNameError(base, takenTemplateNames) === null) return base;
  return suggestFreeBoxName(base === '' ? 'template' : base, takenTemplateNames);
}

/** "128 GiB OS disk + 256 GiB data disk" — what the template would create for disks, with unknowns said, never guessed. */
export function disksPhrase(t: BoxTemplateV1): string {
  const os = knownValue(t.settings.osDiskGb);
  const osText = os === undefined ? `system disk ${NOT_KNOWN}` : `${os} GiB OS disk`;
  const dd = t.settings.dataDisk;
  if (dd.kind === 'unknown') return `${osText} + data disk ${NOT_KNOWN}`;
  if (dd.value.kind === 'none') return osText;
  return `${osText} + ${dd.value.sizeGb} GiB data disk`;
}

/** One line: "Spot · Standard_D2as_v5 · eastus · 128 GiB OS disk + 256 GiB data disk". */
export function whatItCreatesLine(t: BoxTemplateV1): string {
  const p = knownValue(t.settings.priority);
  const parts = [
    p === undefined ? `purchase model ${NOT_KNOWN}` : p === 'spot' ? 'Spot' : 'On-demand',
    knownValue(t.settings.size) ?? `size ${NOT_KNOWN}`,
    knownValue(t.settings.region) ?? `region ${NOT_KNOWN}`,
    disksPhrase(t),
  ];
  return parts.join(' · ');
}

/**
 * The estimate request for a template card, or null when a setting the price depends on is unknown (the card then shows
 * "—", never $0 — DOMAIN §3). A kept data disk is priced as a NEW disk only when it cannot be re-attached (its reference
 * is not `available`): a re-attached disk adds no cost, it already bills.
 */
export function estimateRequestFor(t: BoxTemplateV1): CostEstimateRequestV1 | null {
  const region = knownValue(t.settings.region);
  const size = knownValue(t.settings.size);
  const priority = knownValue(t.settings.priority);
  const osDiskGb = knownValue(t.settings.osDiskGb);
  const publicIp = knownValue(t.settings.publicIp);
  const dd = knownValue(t.settings.dataDisk);
  if (region === undefined || size === undefined || priority === undefined || osDiskGb === undefined || publicIp === undefined || dd === undefined) return null;
  let dataDiskGb = 0;
  if (dd.kind === 'new') dataDiskGb = dd.sizeGb;
  else if (dd.kind === 'kept') dataDiskGb = t.reference?.state === 'available' ? 0 : dd.sizeGb;
  return { region, size, priority, osDiskGb, dataDiskGb, publicIp };
}

/** Does the template still hold a kept disk that a start could re-attach (reference not yet used up)? */
export function hasReattachableDisk(t: BoxTemplateV1): boolean {
  const dd = knownValue(t.settings.dataDisk);
  return dd?.kind === 'kept' && t.reference?.state === 'available';
}

/** Why a template's kept disk cannot be re-attached by reference state alone, or null when the reference is available. */
export function referenceBlockedReason(t: BoxTemplateV1): string | null {
  const ref = t.reference;
  if (!ref) return null;
  if (ref.state === 'consumed') return 'Its old data disk was already re-attached to another box.';
  if (ref.state === 'gone') return 'Its old data disk no longer exists.';
  if (ref.state === 'reserved') return 'Its old data disk is held by another start that has not finished.';
  return null;
}

// ── holds on a kept disk (design §3.2 `kept_disk_holds`, §3.3 (d)) ───────────────────────────────────────────────────

/** Who holds a kept disk, in plain words: `create` = a box being created from a template, `attach` = an attach to a box, `delete` = a delete of the disk. */
export function holdPurposeWords(purpose: string | undefined | null): string {
  if (purpose === 'create') return 'a box that is being created with it';
  if (purpose === 'attach') return 'an attach to a box';
  if (purpose === 'delete') return 'a delete of the disk';
  return 'another operation';
}

/** "held by an attach to a box since 27 Oct 2026, 21:40" — the one wording of a hold (Kept disks card and the start form). */
export function heldByLine(h: { purpose: string; since: string }): string {
  const d = new Date(h.since);
  const when = Number.isNaN(d.getTime()) ? h.since : d.toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  return `held by ${holdPurposeWords(h.purpose)} since ${when}`;
}

// ── the Details view: every saved setting, Known or Unknown ─────────────────────────────────────────────────────────

export interface SettingRow {
  key: string;
  label: string;
  /** The value in plain words; for an unknown setting the reason it could not be read. */
  text: string;
  known: boolean;
}

const DAY = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
/** ISO weekdays 1..7 → "Mon–Fri", "Mon, Wed" or "every day". */
export function daysPhrase(days: readonly number[] | undefined): string {
  const d = [...new Set(days ?? [])].filter((n) => n >= 1 && n <= 7).sort((a, b) => a - b);
  if (d.length === 0) return 'no days';
  if (d.length === 7) return 'every day';
  const contiguous = d.every((n, i) => i === 0 || n === d[i - 1] + 1);
  return d.length > 2 && contiguous ? `${DAY[d[0] - 1]}–${DAY[d[d.length - 1] - 1]}` : d.map((n) => DAY[n - 1]).join(', ');
}

/** The rows of the Details view, in a fixed order. An unknown setting reads "Not known — <reason>", never a default. */
export function settingRows(t: BoxTemplateV1): SettingRow[] {
  const s = t.settings;
  const row = <T,>(key: string, label: string, v: TemplateSettingV1<T>, show: (x: T) => string): SettingRow =>
    v.kind === 'known' ? { key, label, text: show(v.value), known: true } : { key, label, text: `Not known — ${v.reason}`, known: false };
  return [
    row('accountId', 'Cloud account', s.accountId, (x) => x),
    row('region', 'Region', s.region, (x) => x),
    row('size', 'Size', s.size, (x) => x),
    row('priority', 'Purchase model', s.priority, (x) => (x === 'spot' ? 'Spot' : 'On-demand')),
    row('maxPrice', 'Max spot price', s.maxPrice, (x) => (x === null ? 'Not applicable' : x === -1 ? 'Capacity only (never evicted on price)' : `$${x}/hr`)),
    row('project', 'Project', s.project, (x) => x ?? 'None'),
    row('osDiskGb', 'System disk', s.osDiskGb, (x) => `${x} GiB`),
    row('publicIp', 'Public IP', s.publicIp, (x) => (x ? 'Yes' : 'No — private only')),
    row('dataDisk', 'Data disk', s.dataDisk, (x) => (x.kind === 'none' ? 'None'
      : x.kind === 'new' ? `New empty disk, ${x.sizeGb} GiB (${x.sku})`
        : `${x.sizeGb} GiB (${x.sku}) — kept from the old box${t.reference ? `; ${t.reference.state === 'available' ? 'can be re-attached once' : `reference ${t.reference.state}`}` : ''}`)),
    row('sshKey', 'SSH key', s.sshKey, (x) => (x.kind === 'none' ? 'None' : `Saved key (${x.scope}) ${x.fingerprint}`)),
    row('schedule', 'Active hours', s.schedule, (x) => (x && x.enabled
      ? `${daysPhrase(x.days)} ${x.openUk ?? '—'}–${x.closeUk ?? '—'}${x.tz ? ` (${x.tz})` : ''}` : 'None — manual start')),
  ];
}
