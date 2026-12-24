import { denyVerdictFor } from './deny-assignments';

/**
 * PURE (§3.6) — decide whether a set of ARM actions is permitted, from Azure's EFFECTIVE-PERMISSIONS response.
 *
 * WHY THIS REPLACES `checkAccess`. The product asked `Microsoft.Authorization/checkAccess` whether specific actions
 * were allowed. Measured against live Azure (2026-07-27) that endpoint proved unusable for the purpose twice over:
 * without a `Subject` it answered 400 on every call (so the whole probe was inert and read as "inconclusive"), and
 * with a correct `Subject` — verified against the token's own `oid` claim — it answered `NotAllowed` to
 * `virtualMachines/read` for an identity that HELD it and returned a 200 GET on the same scope in the same run. It
 * did not discriminate: an action the identity had and one it did not both came back `NotAllowed`.
 *
 * `GET .../providers/Microsoft.Authorization/permissions` answers correctly. For the same identity it returned the
 * three role definitions actually assigned (VM Contributor's 45 actions, Network Contributor's 7, Reader's
 * `* /read`), so the question becomes a local one: does the requested action match a granted pattern and escape
 * every `notActions` pattern?
 *
 * Doing the matching HERE rather than trusting a remote verdict is also what makes it testable — the wildcard rules
 * below are the part most likely to be wrong, and they are now pinned rather than assumed.
 */

/** One role definition's effective grant, as ARM returns it. */
export interface EffectivePermissionSet {
  actions?: string[];
  notActions?: string[];
  dataActions?: string[];
  notDataActions?: string[];
}

/**
 * Does an ARM action pattern match a concrete action id?
 *
 * ARM patterns use `*` as a segment-spanning wildcard: `Microsoft.Compute/virtualMachines/*` covers
 * `.../start/action`, and `* /read` covers every provider's read. Matching is CASE-INSENSITIVE because ARM does not
 * preserve action casing across APIs — comparing case-sensitively would silently deny a held action.
 */
export function actionMatches(pattern: string, action: string): boolean {
  const p = pattern.trim().toLowerCase();
  const a = action.trim().toLowerCase();
  if (p === '*') return true;
  // Escape everything regex-significant EXCEPT `*`, which becomes `.*`. Anchored, so a pattern may not match a
  // prefix of a longer action — `Microsoft.Compute/virtualMachines/read` must not be satisfied by a pattern for
  // `Microsoft.Compute/virtualMachines/readSomethingElse`.
  const rx = new RegExp(`^${p.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`);
  return rx.test(a);
}

/**
 * Is `action` permitted by these permission sets?
 *
 * `notActions` SUBTRACT PER ROW, NOT GLOBALLY — and the first version of this function had it backwards, with a
 * confident comment explaining the wrong rule (codex, verified against Azure's role-definition docs).
 *
 * `NotActions` is NOT a deny. It only narrows the role definition it belongs to: the effective grant is the UNION
 * over rows of (that row's actions minus that row's notActions). So a second role CAN legitimately re-grant an
 * action a first role excluded, and treating an exclusion as global would PERMANENTLY FALSE-DENY an account that
 * really holds the permission — the direction that breaks working customers rather than the one that over-grants.
 * (Azure's actual deny mechanism is a DENY ASSIGNMENT, which this endpoint does not return at all; that limitation
 * is recorded separately.)
 */
export function isActionAllowed(
  sets: readonly EffectivePermissionSet[],
  action: string,
  isDataAction = false,
): boolean {
  /**
   * THE TWO PLANES ARE SEPARATE AUTHORITY, and an earlier version of this function ignored that — it answered every
   * question from `actions`, so a DATA-plane action (reading a blob's contents) would have been granted by a
   * CONTROL-plane pattern (managing the storage account). That is the over-granting direction: Azure keeps
   * `dataActions`/`notDataActions` distinct precisely because managing a resource is not the same authority as
   * reading what is inside it, and collapsing them hands out access nobody granted.
   */
  const grantList = isDataAction ? ((s: EffectivePermissionSet) => s.dataActions) : ((s: EffectivePermissionSet) => s.actions);
  const denyList = isDataAction ? ((s: EffectivePermissionSet) => s.notDataActions) : ((s: EffectivePermissionSet) => s.notActions);
  // PER ROW: one role definition whose own grant covers the action and whose own exclusions do not is enough.
  return sets.some(
    (s) =>
      (grantList(s) ?? []).some((p) => actionMatches(p, action)) &&
      !(denyList(s) ?? []).some((p) => actionMatches(p, action)),
  );
}

/** The verdict shape the capability model already speaks (§15R). */
export type PermissionsVerdict = 'allowed' | 'denied' | 'inconclusive';

/**
 * Resolve a whole bundle: ALL requested actions must be permitted for `allowed`.
 *
 * An EMPTY or absent response is `inconclusive`, never `denied`. The difference matters: "Azure returned nothing"
 * and "Azure said no" are different facts, and §15R lets only one of them mark a capability denied. Treating a
 * missing answer as a refusal is how a transient failure would strip a working account's capability.
 */
export function resolveEffectivePermissions(
  requestedActions: readonly string[],
  sets: readonly EffectivePermissionSet[] | null | undefined,
  isDataAction = false,
  /**
   * Azure DENY ASSIGNMENTS, which the permissions endpoint does not return and which OVERRIDE role grants
   * (added 2026-08-25, closing `effective-permissions-no-deny-assignments`).
   *
   * OPTIONAL, and omitting it preserves exactly the previous behaviour — so a caller that cannot read them is not
   * silently told a different answer than before. `principalObjectId` is the identity the question is about; when
   * a deny covers the action and we do not know it, the verdict is `inconclusive` rather than `allowed`.
   */
  /**
   * The deny-assignment side, as an EXPLICIT three-state input (2026-08-29).
   *
   * A discriminated union rather than an optional object, because the difference between "this caller does not do
   * denies" and "we tried to read them and could not" is exactly where an over-grant hides. A review put it
   * plainly: a fetch failure must not masquerade as "no denies". Omitting the argument keeps the historic
   * roles-only behaviour for callers that never had it; `unavailable` is the honest answer when we tried and failed.
   */
  denies?:
    | {
        status: 'read';
        assignments: readonly unknown[];
        scope: string;
        principalObjectId: string | null;
        principalGroupIds: readonly string[] | null;
        /** Azure resolved WHICH principals these apply to (an `assignedTo` filter), so the group closure is answered. */
        principalResolvedByAzure?: boolean;
      }
    | { status: 'unavailable' }
    | null,
): PermissionsVerdict {
  if (!sets || sets.length === 0) return 'inconclusive';
  if (requestedActions.length === 0) return 'inconclusive'; // asking nothing proves nothing

  for (const a of requestedActions) {
    if (!isActionAllowed(sets, a, isDataAction)) return 'denied';
  }
  if (!denies) return 'allowed'; // caller does not consider denies at all — the historic, disclosed behaviour
  /**
   * WE TRIED AND FAILED, so we do not know. Saying `allowed` here would be a confident claim built on a missing
   * read — the precise over-grant this whole module exists to remove.
   */
  if (denies.status === 'unavailable') return 'inconclusive';

  // A deny beats every grant, and anything we cannot evaluate lands on `inconclusive` — never on `allowed`. The
  // asymmetry is the point: an over-grant sends an operator away believing a capability works.
  let uncertain = false;
  for (const a of requestedActions) {
    const reading = denyVerdictFor(denies.assignments, {
      action: a,
      scope: denies.scope,
      principalObjectId: denies.principalObjectId,
      principalGroupIds: denies.principalGroupIds,
      // Passed through rather than re-derived: whether Azure answered the membership question is a fact about the
      // READ, and the resolver must not invent it.
      principalResolvedByAzure: denies.principalResolvedByAzure,
      isDataAction,
    });
    if (reading.verdict === 'denied') return 'denied';
    if (reading.verdict === 'uncertain') uncertain = true;
  }
  return uncertain ? 'inconclusive' : 'allowed';
}
