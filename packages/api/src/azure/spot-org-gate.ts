/**
 * The multi-tenant per-org Azure isolation gate (PURE domain logic, §3.6 — no Azure I/O).
 *
 * The managed mark (`managedBy`, spot-gatekeeper or idlezero) says "this tool may touch this VM"; it does NOT say "this ORG may touch it".
 * In a SHARED subscription two orgs can both be managed by spot-gatekeeper, so the worker MUST additionally
 * match the VM's `spotOrg` tag against the reconciling account's `spOrgNonce`. This gate is the read-side
 * filter the org-scoped reconcile applies to EVERY VM before acting — it FAILS CLOSED: a missing nonce, a
 * missing tag, or any mismatch means "not this org's VM, leave it alone".
 *
 * Pairs with the write side (create/adopt stamps `spotOrg=<account.spOrgNonce>`), and with the optional
 * `MANAGED_NAME_PREFIX` name gate. The account nonce is minted at account creation (accounts.repo: spOrgNonce).
 */
import {
  NAME_GENERATIONS, OWNERSHIP_NAMES, generationOf, generationOfManagedValue, namesFor, otherGeneration, ownKeysOf,
  type NameGeneration,
} from './ownership-names';

/*
 * TWO NAME GENERATIONS (OSS-P2-005 wave 4a). The marks have a generation-1 ("spot") and a generation-2 ("idlezero")
 * set. Every decision below runs in the same order: (1) refuse a resource that carries marks of BOTH sets; (2) read the
 * resource's generation from its managed value; (3) it must be the generation of the ownership code the decision is made
 * for; (4) the exact checks, with that generation's names. A malformed code (blank, whitespace, bad account data) FAILS
 * CLOSED everywhere: it matches nothing and may write nothing.
 */
const MANAGED_KEY = OWNERSHIP_NAMES[1].managedBy; // one key in both generations

export type OrgGateReason =
  | 'ok'
  | 'not-managed' // no managed value of ours → never ours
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
  const marked = generationOfManagedValue(vm.tags[MANAGED_KEY]);
  if (marked === null) return { ok: false, reason: 'not-managed' };
  // fail closed: a malformed/blank account nonce can never match any VM (prevents a blank or garbage nonce
  // from accidentally matching a blank/garbage tag — defense-in-depth on the account record)
  const generation = generationOf(expectedNonce);
  if (generation === null) return { ok: false, reason: 'account-has-no-nonce' };
  // marks of both generations: nobody's, whatever the owner tags say
  if (holdsAnyMarkOf(vm.tags, otherGeneration(marked))) return { ok: false, reason: 'other-org' };
  const tag = vm.tags[OWNERSHIP_NAMES[marked].owner] ?? '';
  if (!tag) return { ok: false, reason: 'no-org-tag' };
  if (marked !== generation || tag !== expectedNonce) return { ok: false, reason: 'other-org' };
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
  if (generationOf(expectedNonce) === null) throw new Error('cannot claim a VM: malformed or missing spOrgNonce');
  const names = namesFor(expectedNonce);
  return { [names.managedBy]: names.managedValue, [names.owner]: expectedNonce };
}

/**
 * The isolation tags of a resource the app is CREATING: managed + this org's owner tag, in the connection's names.
 * Without a code (the legacy single-tenant callers) only the generation-1 managed mark, as always.
 */
export function newResourceTags(orgNonce: string | undefined): Record<string, string> {
  return orgNonce ? orgClaimTags(orgNonce) : { [MANAGED_KEY]: OWNERSHIP_NAMES[1].managedValue };
}

/** What a snapshot was taken from, in the connection's names (generation 1 without a code, like `newResourceTags`). */
export function snapshotSourceTags(orgNonce: string | undefined, vm: string, rg: string, disk: string): Record<string, string> {
  const names = orgNonce ? namesFor(orgNonce) : OWNERSHIP_NAMES[1];
  return { [names.snapshotVm]: vm, [names.snapshotRg]: rg, [names.snapshotDisk]: disk };
}

/**
 * A create call's tag map with the managed mark forced LAST, so a caller's tag can never override it. The value follows
 * the generation of the owner code already in the map; a map holding owner tags of both generations is refused.
 */
export function withManagedMark(tags: Record<string, string> | undefined): Record<string, string> {
  const t = tags ?? {};
  const held = NAME_GENERATIONS.filter((g) => holdsAnyMarkOf(t, g));
  if (held.length > 1) throw new Error('a new resource cannot carry ownership tags of two name generations');
  return { ...t, [MANAGED_KEY]: OWNERSHIP_NAMES[held[0] ?? 1].managedValue };
}

/** The ownership code a claim patch writes, or undefined when it carries none (or more than one). */
export function ownerCodeIn(claimTags: Record<string, string>): string | undefined {
  const codes = NAME_GENERATIONS.map((g) => claimTags[OWNERSHIP_NAMES[g].owner]).filter((v) => v !== undefined);
  return codes.length === 1 ? codes[0] : undefined;
}

/** Does any key of `generation` (owner, origin, snapshot source; any casing) hold a value that is not blank? */
function holdsAnyMarkOf(tags: Record<string, unknown>, generation: NameGeneration): boolean {
  return ownKeysOf(generation).some((k) => tagValues(tags, k).some((v) => !isBlankTagValue(v)));
}

/**
 * The generation of the marks a resource carries, or null when it is not managed by the app OR is in conflict: a
 * managed value that is not ours, two spellings of the managed key that disagree, or any mark of the other generation.
 */
export function markedGeneration(tags: Record<string, unknown> | undefined | null): NameGeneration | null {
  const t = tags ?? {};
  const g = generationOfManagedValue(t[MANAGED_KEY]);
  if (g === null || !tagHoldsExactly(t, MANAGED_KEY, OWNERSHIP_NAMES[g].managedValue)) return null;
  return holdsAnyMarkOf(t, otherGeneration(g)) ? null : g;
}

/**
 * THE OWNERSHIP-TAG INVARIANT — the one rule every write onto an EXISTING resource (VM, disk, public IP) obeys:
 * the app may add its claim or confirm it, never replace someone else's. Returns which tag would be overwritten by
 * writing the writer's managed mark + owner tag, or null when the write is safe ('spotOrg' stands for the owner tag of
 * either generation; any mark of the OTHER generation, and a malformed writer code, count as a foreign owner):
 *   - `managedBy` must be absent or already ours (another tool's marker is its claim);
 *   - `spotOrg` must be absent or already the writer's nonce (another org's nonce is that org's claim, and it
 *     survives the removal of `managedBy` — a VM whose managedBy was stripped is not thereby anyone's).
 * Absent, null, and a blank or whitespace-only string are no owner. Any OTHER value that is not exactly ours — a
 * foreign string, or a non-string from a malformed tag map — counts as an owner we cannot rule out, so it refuses
 * (fail closed; codex 2026-10-21 R2-2). Create paths write only resources the app just made and are outside this
 * rule; `ensureVnetSubnet` already refuses a foreign existing network.
 */
export function foreignOwnershipTag(existing: Record<string, unknown>, writerNonce: string): 'managedBy' | 'spotOrg' | null {
  const generation = generationOf(writerNonce);
  if (generation === null) return 'spotOrg';
  const names = OWNERSHIP_NAMES[generation];
  if (tagValues(existing, MANAGED_KEY).some((v) => !isBlankTagValue(v) && v !== names.managedValue)) return 'managedBy';
  if (holdsAnyMarkOf(existing, otherGeneration(generation))) return 'spotOrg';
  if (tagValues(existing, names.owner).some((v) => !isBlankTagValue(v) && v !== writerNonce)) return 'spotOrg';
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

/**
 * The resource carries the app's `managedBy` marker of either generation, with no conflicting spelling of it and no mark
 * of the other generation. It does NOT say whose: no caller may let it alone permit an action (the reviewed caller list
 * is kept by ownership-names.gate.spec.ts).
 */
export function managedByApp(tags: Record<string, unknown> | undefined | null): boolean {
  return markedGeneration(tags) !== null;
}

/** The resource is managed by the app AND claimed by exactly this org nonce, in that nonce's generation, no conflict. */
export function claimedByOrg(tags: Record<string, unknown> | undefined | null, orgNonce: string): boolean {
  const t = tags ?? {};
  const generation = generationOf(orgNonce);
  return generation !== null && markedGeneration(t) === generation && tagHoldsExactly(t, OWNERSHIP_NAMES[generation].owner, orgNonce);
}

/** The value of one mark, whichever generation it is written in; undefined when absent, ambiguous or in conflict. */
function soleMark(tags: Record<string, unknown> | undefined | null, mark: 'owner' | 'createId'): string | undefined {
  const t = tags ?? {};
  const held = NAME_GENERATIONS.filter((g) => holdsAnyMarkOf(t, g));
  if (held.length !== 1) return undefined;
  const managed = generationOfManagedValue(t[MANAGED_KEY]);
  if (managed !== null && managed !== held[0]) return undefined; // a managed value of one generation beside marks of the other
  return unambiguousTagValue(t, OWNERSHIP_NAMES[held[0]][mark]);
}

/** The org claim a network resource holds (NSG, VNet), for a caller that compares it with its own code later. */
export const ownerClaim = (tags: Record<string, unknown> | undefined | null): string | undefined => soleMark(tags, 'owner');

/** The reservation a created resource names as its own. */
export const markedCreateId = (tags: Record<string, unknown> | undefined | null): string | undefined => soleMark(tags, 'createId');

/** No owner is named: every spelling of the managed key and of both generations' owner keys is absent or blank. */
export function namesNoOwner(tags: Record<string, unknown>): boolean {
  return [MANAGED_KEY, ...NAME_GENERATIONS.map((g) => OWNERSHIP_NAMES[g].owner)].every((k) => tagValues(tags, k).every(isBlankTagValue));
}

/** An owner tag is present, every spelling of it is exactly this org's code, and nothing of the other generation is held. */
export function ownerTagIsOnly(tags: Record<string, unknown>, orgNonce: string): boolean {
  const generation = generationOf(orgNonce);
  if (generation === null || holdsAnyMarkOf(tags, otherGeneration(generation))) return false;
  const held = tagValues(tags, OWNERSHIP_NAMES[generation].owner);
  return held.length > 0 && held.every((v) => v === orgNonce);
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
 * pair of the writer's generation. Call it ONLY after `foreignOwnershipTag` returned null — the aliases dropped here are then
 * known to be absent or already ours, so nothing another owner holds is lost; it just avoids two tags whose names
 * differ only in case (Azure treats them as one).
 */
export function withOrgClaim(existing: Record<string, string>, nonce: string): Record<string, string> {
  const names = namesFor(nonce);
  const mine = [names.managedBy, names.owner].map((k) => k.toLowerCase());
  const kept = Object.fromEntries(Object.entries(existing).filter(([k]) => !mine.includes(k.toLowerCase())));
  return { ...kept, ...orgClaimTags(nonce) };
}

/** True when the resource already carries exactly this org's claim (names in any casing, values exact). */
export function carriesOrgClaim(existing: Record<string, unknown>, nonce: string): boolean {
  const generation = generationOf(nonce);
  if (generation === null) return false;
  const mb = tagValues(existing, MANAGED_KEY);
  return mb.length > 0 && mb.every((v) => v === OWNERSHIP_NAMES[generation].managedValue) && ownerTagIsOnly(existing, nonce);
}

/** True when `name` is the managed key or an owner key of either generation, in any casing. */
export function isOwnershipTagName(name: string): boolean {
  const n = name.toLowerCase();
  return n === MANAGED_KEY.toLowerCase() || NAME_GENERATIONS.some((g) => n === OWNERSHIP_NAMES[g].owner.toLowerCase());
}

/**
 * Keys that would capture or contradict a claim written for `nonce`: a non-canonical spelling of the managed key or of
 * the writer generation's owner key, and ANY key of the other generation (even a blank one). Names only, never values.
 */
export function strayOwnershipKeys(tags: Record<string, unknown>, nonce: string): string[] {
  const names = namesFor(nonce);
  const canonical: string[] = [names.managedBy, names.owner];
  const mine = canonical.map((k) => k.toLowerCase());
  const theirs = ownKeysOf(otherGeneration(generationOf(nonce)!)).map((k) => k.toLowerCase());
  return Object.keys(tags).filter((k) => theirs.includes(k.toLowerCase()) || (mine.includes(k.toLowerCase()) && !canonical.includes(k)));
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
