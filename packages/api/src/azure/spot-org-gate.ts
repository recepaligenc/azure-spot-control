/**
 * The multi-tenant per-org Azure isolation gate (PURE domain logic, §3.6 — no Azure I/O).
 *
 * `managedBy=spot-gatekeeper` says "this tool may touch this VM"; it does NOT say "this ORG may touch it".
 * In a SHARED subscription two orgs can both be managed by spot-gatekeeper, so the worker MUST additionally
 * match the VM's `spotOrg` tag against the reconciling account's `spOrgNonce`. This gate is the read-side
 * filter the org-scoped reconcile applies to EVERY VM before acting — it FAILS CLOSED: a missing nonce, a
 * missing tag, or any mismatch means "not this org's VM, leave it alone".
 *
 * Pairs with the write side (create/adopt stamps `spotOrg=<account.spOrgNonce>`), and with the optional
 * `MANAGED_NAME_PREFIX` name gate. The account nonce is minted at account creation (accounts.repo: spOrgNonce).
 */
import { MANAGED_BY_VALUE, TAG } from './vm-tags';

/** A well-formed account nonce: 'n' + 24 lowercase hex (accounts.repo: 'n'+randomBytes(12).hex). A nonce that
 *  fails this shape (blank, whitespace, malformed account data) FAILS CLOSED — it can never match a VM. */
export const SPOT_ORG_NONCE = /^n[0-9a-f]{24}$/;

export type OrgGateReason =
  | 'ok'
  | 'not-managed' // no managedBy=spot-gatekeeper → never ours
  | 'account-has-no-nonce' // the account record is missing its nonce → fail closed, never match
  | 'no-org-tag' // managed, but carries no spotOrg tag → not yet claimed by any org
  | 'other-org' // managed + tagged, but for a DIFFERENT org → hard isolation boundary
  | 'name-prefix'; // passes org checks but fails the optional name-prefix gate

export interface OrgGateVm {
  name: string;
  tags: Record<string, string>;
}
export interface OrgGateResult {
  ok: boolean;
  reason: OrgGateReason;
}

/**
 * Decide whether `vm` belongs to the account identified by `expectedNonce`.
 * @param vm the VM's name + tags (as read from Azure)
 * @param expectedNonce the reconciling account's spOrgNonce
 * @param managedNamePrefix optional MANAGED_NAME_PREFIX name gate (applied only after org checks pass)
 */
export function vmBelongsToOrgAccount(vm: OrgGateVm, expectedNonce: string, managedNamePrefix?: string): OrgGateResult {
  if ((vm.tags[TAG.managedBy] ?? '') !== MANAGED_BY_VALUE) return { ok: false, reason: 'not-managed' };
  // fail closed: a malformed/blank account nonce can never match any VM (prevents a blank or garbage nonce
  // from accidentally matching a blank/garbage tag — defense-in-depth on the account record)
  if (!SPOT_ORG_NONCE.test(expectedNonce)) return { ok: false, reason: 'account-has-no-nonce' };
  const tag = vm.tags[TAG.spotOrg] ?? '';
  if (!tag) return { ok: false, reason: 'no-org-tag' };
  if (tag !== expectedNonce) return { ok: false, reason: 'other-org' };
  // A conflicting ALIAS (the same tag under another casing, holding another value) means two claims on one VM: fail
  // closed rather than let the canonical spelling win (codex 2026-10-21 R4-3 — the write side refuses it too).
  const conflict = foreignOwnershipTag(vm.tags, expectedNonce);
  if (conflict === 'managedBy') return { ok: false, reason: 'not-managed' };
  if (conflict === 'spotOrg') return { ok: false, reason: 'other-org' };
  if (managedNamePrefix && !vm.name.startsWith(managedNamePrefix)) return { ok: false, reason: 'name-prefix' };
  return { ok: true, reason: 'ok' };
}

/** The tag patch that CLAIMS a VM for an org account (applied on create/adopt — the write side of the gate). */
export function orgClaimTags(expectedNonce: string): Record<string, string> {
  if (!SPOT_ORG_NONCE.test(expectedNonce)) throw new Error('cannot claim a VM: malformed or missing spOrgNonce');
  return { [TAG.managedBy]: MANAGED_BY_VALUE, [TAG.spotOrg]: expectedNonce };
}

/**
 * THE OWNERSHIP-TAG INVARIANT — the one rule every write onto an EXISTING resource (VM, disk, public IP) obeys:
 * the app may add its claim or confirm it, never replace someone else's. Returns which tag would be overwritten by
 * writing `managedBy=spot-gatekeeper` + `spotOrg=<writerNonce>`, or null when the write is safe:
 *   - `managedBy` must be absent or already ours (another tool's marker is its claim);
 *   - `spotOrg` must be absent or already the writer's nonce (another org's nonce is that org's claim, and it
 *     survives the removal of `managedBy` — a VM whose managedBy was stripped is not thereby anyone's).
 * Absent, null, and a blank or whitespace-only string are no owner. Any OTHER value that is not exactly ours — a
 * foreign string, or a non-string from a malformed tag map — counts as an owner we cannot rule out, so it refuses
 * (fail closed; codex 2026-10-21 R2-2). Create paths write only resources the app just made and are outside this
 * rule; `ensureVnetSubnet` already refuses a foreign existing network.
 */
export function foreignOwnershipTag(existing: Record<string, unknown>, writerNonce: string): 'managedBy' | 'spotOrg' | null {
  if (tagValues(existing, TAG.managedBy).some((v) => !isBlankTagValue(v) && v !== MANAGED_BY_VALUE)) return 'managedBy';
  if (tagValues(existing, TAG.spotOrg).some((v) => !isBlankTagValue(v) && v !== writerNonce)) return 'spotOrg';
  return null;
}

/** A tag value that names no owner: absent, null, or a blank/whitespace-only string. */
export function isBlankTagValue(v: unknown): boolean {
  return v === undefined || v === null || (typeof v === 'string' && v.trim() === '');
}

/**
 * THE POSITIVE OWNERSHIP READ RULE (codex 2026-10-21 R4-3): `key` holds exactly `value` under its CANONICAL spelling,
 * and no other spelling of that name — Azure treats them as one tag — holds anything else. A blank alias names no one
 * and is ignored, as in `foreignOwnershipTag`; an alias alone does not count, because the app writes only the canonical
 * names, so a claim only another actor spelled is not ours; a blank `value` matches nothing. Every read that DECIDES
 * ownership from a resource's tags goes through this or the helpers below: an exact-key read let a conflicting
 * `SpotOrg=<another org>` beside our `spotOrg` pass as ours. The VM gate (`vmBelongsToOrgAccount`) applies the same
 * rule with its own reasons and additionally requires a well-formed nonce.
 */
export function tagHoldsExactly(tags: Record<string, unknown>, key: string, value: string): boolean {
  return !isBlankTagValue(value) && tags[key] === value && tagValues(tags, key).every((v) => isBlankTagValue(v) || v === value);
}

/** The resource carries the app's `managedBy` marker, with no conflicting spelling of it. */
export function managedByApp(tags: Record<string, unknown> | undefined | null): boolean {
  return tagHoldsExactly(tags ?? {}, TAG.managedBy, MANAGED_BY_VALUE);
}

/** The resource is managed by the app AND claimed by exactly this org nonce, with no conflicting spelling of either. */
export function claimedByOrg(tags: Record<string, unknown> | undefined | null, orgNonce: string): boolean {
  const t = tags ?? {};
  return managedByApp(t) && tagHoldsExactly(t, TAG.spotOrg, orgNonce);
}

/**
 * The single value a resource holds under `key`, for a caller that compares it later (the NSG and VNet org claims
 * `describe()` returns). Undefined when the canonical spelling is absent or blank, or another spelling holds a
 * different value: a conflicted claim is reported as no claim, so every later comparison fails closed.
 */
export function unambiguousTagValue(tags: Record<string, unknown> | undefined | null, key: string): string | undefined {
  const t = tags ?? {};
  const v = t[key];
  return typeof v === 'string' && tagHoldsExactly(t, key, v) ? v : undefined;
}

/**
 * Every value held under `key` in a tag map, matching the key NAME case-insensitively (codex 2026-10-21 R3-1). Azure
 * treats tag names as case-insensitive for operations while keeping the casing they were written with, so
 * `SpotOrg`/`MANAGEDBY` written by another actor are the same tag as ours: an exact-key read would miss them while
 * our merge still overwrote them. Values stay case-SENSITIVE (a nonce is an exact identifier). Several aliases are all
 * returned, so a conflicting alias cannot hide behind a matching one.
 */
export function tagValues(tags: Record<string, unknown>, key: string): unknown[] {
  const want = key.toLowerCase();
  return Object.keys(tags).filter((k) => k.toLowerCase() === want).map((k) => tags[k]);
}

/**
 * The tag map after stamping this org's claim: every ownership-tag alias (any casing) is replaced by the canonical
 * `managedBy`/`spotOrg` pair. Call it ONLY after `foreignOwnershipTag` returned null — the aliases dropped here are then
 * known to be absent or already ours, so nothing another owner holds is lost; it just avoids two tags whose names
 * differ only in case (Azure treats them as one).
 */
export function withOrgClaim(existing: Record<string, string>, nonce: string): Record<string, string> {
  const kept = Object.fromEntries(Object.entries(existing).filter(([k]) => !isOwnershipTagName(k)));
  return { ...kept, [TAG.managedBy]: MANAGED_BY_VALUE, [TAG.spotOrg]: nonce };
}

/** True when the resource already carries exactly this org's claim (names in any casing, values exact). */
export function carriesOrgClaim(existing: Record<string, unknown>, nonce: string): boolean {
  const mb = tagValues(existing, TAG.managedBy);
  const so = tagValues(existing, TAG.spotOrg);
  return mb.length > 0 && so.length > 0 && mb.every((v) => v === MANAGED_BY_VALUE) && so.every((v) => v === nonce);
}

/** True when `name` is one of the two ownership tag names, in any casing. */
export function isOwnershipTagName(name: string): boolean {
  const n = name.toLowerCase();
  return n === TAG.managedBy.toLowerCase() || n === TAG.spotOrg.toLowerCase();
}

export interface OrgVmSelection<T extends OrgGateVm> {
  claimed: T[]; // VMs this account owns — the ONLY ones its worker may read/mirror/power
  rejected: Array<{ vm: T; reason: OrgGateReason }>; // everything the gate excluded, with why (diagnosability §3.7)
}

/**
 * The READ-SIDE wiring of the gate (PURE): given the VMs a per-account Azure client listed (already
 * subscription-scoped) and the account's nonce, partition into the ones this org may act on vs the ones it
 * must leave alone. The multi-tenant reconcile worker calls this on EVERY enumeration before acting, so a
 * shared subscription can never let one org's worker touch another's VM. Fails closed per-VM via the gate.
 */
export function selectOrgVms<T extends OrgGateVm>(azureVms: T[], expectedNonce: string, managedNamePrefix?: string): OrgVmSelection<T> {
  const claimed: T[] = [];
  const rejected: Array<{ vm: T; reason: OrgGateReason }> = [];
  for (const vm of azureVms) {
    const r = vmBelongsToOrgAccount(vm, expectedNonce, managedNamePrefix);
    if (r.ok) claimed.push(vm);
    else rejected.push({ vm, reason: r.reason });
  }
  return { claimed, rejected };
}
