/**
 * TAG-DRIFT RECOVERY — the proof (design/MULTI-TENANT-DESIGN.md §14.3). PURE (§3.6): no Azure, no database, no clock.
 *
 * A quarantined box whose ownership tags drifted can be re-adopted in two shapes today's branches refuse:
 *   · `recover-a` — only `spotOrg` was removed (`managedBy` still says spot-gatekeeper);
 *   · `recover-b` — a drifted ON-DEMAND box (no `managedBy`; the plain-adoption branch refuses it as "spot-only").
 * Recovery acts only when ALL seven conditions of §14.3 hold, and it checks them twice: `recoveryProof` at acceptance (on
 * the operation's fresh read) and `recheckBeforeWrite` on the fresh read taken UNDER the per-VM mutex immediately before
 * the Tags API send. Both go through the same `liveChecks`, so the two checks cannot drift apart.
 *
 * What it guarantees, under the trust boundary of §14.2 (anyone with tag-write access to a shared subscription can already
 * move a VM between organizations; recovery does not authenticate who wrote a tag): the exact machine this organization
 * recorded (instance id), no other organization recording it, no other owner on the VM as observed now.
 *
 * Reads of tag values follow the shared ownership read rule (`spot-org-gate.ts`): names matched in any casing, values
 * exact, a blank value is no owner, a non-string value is an owner we cannot rule out. The conditions, with the number
 * each refusal carries:
 *   1 our record · 2 the same machine · 3 no other organization knows it · 4 no other owner on the VM now ·
 *   5 inside the account's declared scope · 6 the same kind of machine · 7 a shape recovery handles.
 */
import { ClaimRefusedBeforeWriteError } from '../../azure/azure-error';
import { generationOf, namesFor } from '../../azure/ownership-names';
import { orgClaimTags, foreignOwnershipTag, isBlankTagValue, tagValues, strayOwnershipKeys } from '../../azure/spot-org-gate';
import { resourceGroupFromId } from '../../azure/vm-tags';
import { decidePriorityMatch, readPriority } from '../vm-priority';

export type RecoveryKind = 'recover-a' | 'recover-b';
export const RECOVERY_KINDS: readonly RecoveryKind[] = ['recover-a', 'recover-b'];

export type RecoveryCondition = 1 | 2 | 3 | 4 | 5 | 6 | 7;

/** One reason per way a condition can fail — the audit row and the response carry it; none names another organization. */
export type RecoveryReason =
  | 'record-mismatch' //   1  not quarantined / not this account / not this address / a malformed account nonce
  | 'name-prefix' //       1  the configured MANAGED_NAME_PREFIX no longer matches
  | 'no-instance-id' //    2  the row never recorded which machine it is
  | 'instance-unreadable' // 2  the live read carries no instance id
  | 'machine-replaced' //  2  a different machine lives at the address
  | 'ambiguous' //         3  another organization records the machine, or the scan could not finish
  | 'other-owner' //       4  another value under a managedBy/spotOrg spelling
  | 'out-of-scope' //      5  outside the account's declared resource group
  | 'kind-mismatch' //     6  the live kind differs from the record's (D10)
  | 'stray-spelling' //    7  an ownership tag spelled in a non-canonical casing
  | 'shape-unsupported'; // 7  not case A, not case B

export const CONDITION_OF: Record<RecoveryReason, RecoveryCondition> = {
  'record-mismatch': 1, 'name-prefix': 1,
  'no-instance-id': 2, 'instance-unreadable': 2, 'machine-replaced': 2,
  ambiguous: 3, 'other-owner': 4, 'out-of-scope': 5, 'kind-mismatch': 6, 'stray-spelling': 7, 'shape-unsupported': 7,
};

/** The words the admin reads (§14.5). None names an organization, a count, an account or a tag value. */
export const REFUSAL_WORDS: Record<RecoveryReason, string> = {
  'record-mismatch': 'this box record does not match the machine at this address in this account — nothing was changed',
  'name-prefix': "the machine's name no longer matches this organization's naming rule — nothing was changed",
  'no-instance-id': 'this box left management before the app recorded which machine it is — restore its tags in Azure',
  'instance-unreadable': 'the app could not read which machine this is right now — try again shortly',
  'machine-replaced': 'a different machine now lives at this address — the record follows the new one',
  ambiguous: 'the app cannot decide who owns this machine — contact support',
  'other-owner': 'another organization or tool owns this machine now',
  'out-of-scope': "not visible in this account's declared resource-group scope",
  'kind-mismatch': "the machine's kind no longer matches the record",
  'stray-spelling': 'an ownership tag on this machine is spelled in a different letter case — remove it in Azure, then re-adopt',
  'shape-unsupported': 'the tags on this machine are not in a shape the app can restore on its own — restore them in Azure',
};

export interface RecoveryRefusal {
  condition: RecoveryCondition;
  reason: RecoveryReason;
}

/** What the proof returns: the kind to run, or the first failing condition (in the order 1..7). */
export type RecoveryVerdict =
  | { ok: true; kind: RecoveryKind }
  | { ok: false; refused: true; condition: RecoveryCondition; reason: RecoveryReason; words: string };

/** The caller's mirror row, as read at acceptance. */
export interface RecoveryRow {
  /** The row is quarantined, or an unfinished `readopt` operation of this organization exists for it (a resumed request). */
  quarantined: boolean;
  accountId: string;
  /** The mirror's spelling of the ARM id. */
  azureId: string;
  /** Azure's instance id as last observed by a completed reconcile pass; `null`/absent = never observed. */
  vmId: string | null | undefined;
  /** The mirror's recorded kind (`spot` | `ondemand` | `on-demand`); absent = the spot era. */
  priority: string | null | undefined;
}

/** A FRESH raw read of the VM (no managed filter). */
export interface RecoveryLive {
  azureId: string;
  name: string;
  instanceId: string | null | undefined;
  /** `priorityFromVm` of the ARM value: `spot` | `ondemand` | `unknown`. */
  priority: string | null | undefined;
  tags: Record<string, unknown>;
}

export interface RecoveryScope {
  /** The account the request names, and the account whose record it is (the preflight already made them equal). */
  requestAccountId: string;
  accountId: string;
  subscriptionId: string;
  /** The ARM id the request named. */
  requestAzureId: string;
  /** The account's declared resource-group scope; absent/blank = subscription-wide. */
  scopeRg: string | null | undefined;
  /** The optional `MANAGED_NAME_PREFIX` gate; blank = none. */
  namePrefix?: string;
  /** The account's `spOrgNonce` — the value recovery writes. */
  nonce: string;
}

/** One internal yes/no/unknown from the ambiguity check (§13.9). */
export type RecoveryAmbiguity = 'none' | 'found' | 'unknown';

const subscriptionOf = (azureId: string): string | undefined => /^\/subscriptions\/([^/]+)\//i.exec(azureId)?.[1]?.toLowerCase();

function refuse(reason: RecoveryReason): RecoveryVerdict {
  return { ok: false, refused: true, condition: CONDITION_OF[reason], reason, words: REFUSAL_WORDS[reason] };
}

/** The tag patch recovery writes (§14.4): A merges the owner tag; B merges `managedBy` and the owner tag, in the nonce's name generation. */
export function recoveryPatch(kind: RecoveryKind, nonce: string): Record<string, string> {
  if (generationOf(nonce) === null) throw new Error('cannot recover a VM: malformed or missing spOrgNonce');
  return kind === 'recover-a' ? { [namesFor(nonce).owner]: nonce } : orgClaimTags(nonce);
}

/** Condition 7 (shape): case A, case B, or a refusal. Call only after condition 4 passed (no foreign value anywhere). */
export function recoveryShape(tags: Record<string, unknown>, nonce: string, liveKind: string | null | undefined): { ok: true; kind: RecoveryKind } | { ok: false; reason: 'stray-spelling' | 'shape-unsupported' } {
  // a non-canonical spelling (even blank or holding our own value) would capture the Merge — Azure keeps the casing a tag
  // name was first written with — and the box would read as unclaimed again; the claim path refuses it the same way
  if (strayOwnershipKeys(tags, nonce).length > 0) return { ok: false, reason: 'stray-spelling' };
  const managedByHeld = tagValues(tags, namesFor(nonce).managedBy).some((v) => !isBlankTagValue(v)); // a held value is ours: condition 4 passed
  const spotOrgHeld = tagValues(tags, namesFor(nonce).owner).some((v) => !isBlankTagValue(v)); //     a held value is ours as well
  if (managedByHeld) {
    // case A: managedBy canonical ours, no spelling of spotOrg holds a value. Both tags ours is a repair, not a recovery.
    return spotOrgHeld ? { ok: false, reason: 'shape-unsupported' } : { ok: true, kind: 'recover-a' };
  }
  // case B: no spelling of managedBy holds a value, spotOrg absent or ours, and the machine is on-demand. A spot machine in
  // this shape is ordinary adoption's, and is refused here rather than recovered by the other route.
  return readPriority(liveKind) === 'ondemand' ? { ok: true, kind: 'recover-b' } : { ok: false, reason: 'shape-unsupported' };
}

/**
 * The conditions that depend on the LIVE read (4, 5, 6, 7), in order — the part both checks share. `rowPriority` is the
 * record's kind (condition 6). Returns the shape's kind when everything holds.
 */
function liveChecks(live: RecoveryLive, nonce: string, scopeRg: string | null | undefined, rowPriority: string | null | undefined): RecoveryVerdict {
  // 4 — no other owner: another value under ANY spelling of either name, or a value that is not a string at all
  if (foreignOwnershipTag(live.tags, nonce) !== null) return refuse('other-owner');
  // 5 — scope (case-insensitive: ARM resource-group names are)
  if (scopeRg && resourceGroupFromId(live.azureId).toLowerCase() !== scopeRg.toLowerCase()) return refuse('out-of-scope');
  // 6 — kind: the D10 consistency rule (a consistency check, not an authorization)
  if (!decidePriorityMatch(live.priority, rowPriority).ok) return refuse('kind-mismatch');
  // 7 — shape
  const shape = recoveryShape(live.tags, nonce, live.priority);
  return shape.ok ? { ok: true, kind: shape.kind } : refuse(shape.reason);
}

/** Condition 2 against the instance id the operation is pinned to. */
function sameMachine(recorded: string | null | undefined, live: string | null | undefined): RecoveryReason | null {
  if (typeof recorded !== 'string' || recorded.trim() === '') return 'no-instance-id';
  if (typeof live !== 'string' || live.trim() === '') return 'instance-unreadable';
  return recorded === live ? null : 'machine-replaced'; // EXACT: an instance id is an identifier, not a name
}

/**
 * THE PROOF — one pure function, called at acceptance (on the operation's fresh read, `resolving`). The first failing
 * condition, in the order 1..7, is the refusal. `ambiguity` is the result of the §13.9 scan.
 */
export function recoveryProof(row: RecoveryRow, live: RecoveryLive, scope: RecoveryScope, ambiguity: RecoveryAmbiguity): RecoveryVerdict {
  // 1 — our record: quarantined (or an unfinished re-adopt), this account, this canonical resource id, this subscription,
  //     a usable account nonce, and the configured name prefix
  const id = scope.requestAzureId.toLowerCase();
  if (!row.quarantined || row.accountId !== scope.accountId || scope.requestAccountId !== scope.accountId
    || row.azureId.toLowerCase() !== id || live.azureId.toLowerCase() !== id
    || subscriptionOf(id) !== scope.subscriptionId.toLowerCase() || generationOf(scope.nonce) === null) return refuse('record-mismatch');
  if (scope.namePrefix && !live.name.startsWith(scope.namePrefix)) return refuse('name-prefix');
  // 2 — the same machine
  const machine = sameMachine(row.vmId, live.instanceId);
  if (machine) return refuse(machine);
  // 3 — no other organization knows this machine (fail closed: unknown refuses like yes)
  if (ambiguity !== 'none') return refuse('ambiguous');
  // 4–7
  return liveChecks(live, scope.nonce, scope.scopeRg, row.priority);
}

/** What the second check needs, fixed when the first one decided the kind. */
export interface RecoveryExpect {
  kind: RecoveryKind;
  nonce: string;
  /** The instance id the first check proved (the row's `vmId`). */
  instanceId: string;
  /** The record's kind (condition 6). */
  mirroredPriority: string | null | undefined;
  scopeRg?: string | null;
}

/**
 * THE SECOND CHECK (§14.3): on the fresh read taken under the per-VM mutex, immediately before the send. Conditions 2 and
 * 4–7 — the ones the live VM can change between the first check and the write — and the kind must still be the one the
 * operation was started with. `null` = the write may go.
 */
export function recheckBeforeWrite(live: RecoveryLive, expect: RecoveryExpect): RecoveryRefusal | null {
  const machine = sameMachine(expect.instanceId, live.instanceId);
  if (machine) return { condition: CONDITION_OF[machine], reason: machine };
  const v = liveChecks(live, expect.nonce, expect.scopeRg, expect.mirroredPriority);
  if (!v.ok) return { condition: v.condition, reason: v.reason };
  if (v.kind !== expect.kind) return { condition: 7, reason: 'shape-unsupported' }; // the shape changed under us
  return null;
}

/**
 * Thrown by the compute service's recovery write when the second check refuses. A subclass of
 * `ClaimRefusedBeforeWriteError`: no ledger entry exists for a write that never started, so the failure policy of the
 * operation (which asks the LEDGER, never a message) may take the `failed` edge.
 */
export class RecoveryRefusedBeforeWriteError extends ClaimRefusedBeforeWriteError {
  constructor(readonly refusal: RecoveryRefusal) {
    super(REFUSAL_WORDS[refusal.reason]);
    this.name = 'RecoveryRefusedBeforeWriteError';
  }
}
