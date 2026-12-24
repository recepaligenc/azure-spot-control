import { actionMatches } from './effective-permissions';

/**
 * PURE (§3.6) — do Azure DENY ASSIGNMENTS block an action for a given principal?
 *
 * WHY THIS EXISTS. `.../Microsoft.Authorization/permissions` answers what the identity's ROLES grant, and nothing
 * else. Azure's actual deny mechanism is a DENY ASSIGNMENT, which that endpoint does not return at all — so a
 * verdict built only on role grants can say `allowed` for an action Azure will refuse. Recorded as a disclosed
 * limitation on 2026-07-27 (`effective-permissions-no-deny-assignments`); this closes it.
 *
 * IT IS STILL A PRE-CHECK, NOT THE AUTHORITY. The real call's own 403 remains the authoritative evidence — that
 * rule does not change. What changes is that the pre-check stops confidently over-granting.
 *
 * THE THREE-WAY ANSWER IS THE POINT. A boolean cannot express this honestly:
 *  - `denied` — a deny assignment that applies to this principal covers the action;
 *  - `not-denied` — none does;
 *  - `uncertain` — something applies that we cannot evaluate. Reporting `not-denied` there would be a confident
 *    over-grant, and reporting `denied` would falsely block a working customer; both are wrong, so neither is used.
 *
 * Shape and semantics come from the ARM Deny Assignments API (2022-04-01), which returns
 * `{ value: [{ properties: { permissions[], principals[], excludePrincipals[], condition?, ... } }] }`.
 */

export interface DenyPermission {
  actions?: string[];
  notActions?: string[];
  dataActions?: string[];
  notDataActions?: string[];
  /** ABAC. Present means the row applies only under a condition we cannot evaluate here. */
  condition?: string;
}

export interface DenyPrincipal {
  id?: string;
  type?: string;
}

export interface DenyAssignmentRecord {
  properties?: {
    denyAssignmentName?: string;
    permissions?: DenyPermission[];
    principals?: DenyPrincipal[];
    excludePrincipals?: DenyPrincipal[];
    condition?: string;
    isSystemProtected?: boolean;
  };
  name?: string;
}

export type DenyVerdict = 'denied' | 'not-denied' | 'uncertain';

export interface DenyReading {
  verdict: DenyVerdict;
  /** Which deny assignment decided it — the operator's only way to go and look. `null` when nothing applied. */
  by: string | null;
  /** Why we could not be sure. NON-NULL exactly when the verdict is `uncertain`. */
  why: string | null;
}

/**
 * "All Principals" — and it is DOCUMENTED, not an inference (corrected after review, 2026-08-25).
 *
 * Microsoft defines it as the zero GUID **together with** `type: "SystemDefined"`. Both fields are required: the
 * first version matched on the id alone, which would read a zero-GUID principal of some other type as "everyone".
 */
export const ALL_PRINCIPALS_ID = '00000000-0000-0000-0000-000000000000';
export const ALL_PRINCIPALS_TYPE = 'systemdefined';

const isAllPrincipals = (p: DenyPrincipal): boolean =>
  String(p?.id ?? '').trim().toLowerCase() === ALL_PRINCIPALS_ID &&
  String(p?.type ?? '').trim().toLowerCase() === ALL_PRINCIPALS_TYPE;

interface ReadPrincipals {
  ok: boolean;
  ids: string[];
  all: boolean;
  /**
   * Ids that COULD resolve through a group — i.e. entries typed `Group`, or typed vaguely enough that we cannot
   * rule it out. Kept separate after review round 4: discarding `type` meant a target explicitly typed `User` or
   * `ServicePrincipal` was still treated as a possible group whenever the closure was unknown, producing
   * `uncertain` for an assignment that provably has nothing to do with this identity.
   */
  groupish: string[];
}

const GROUPISH_TYPES = new Set(['group', '']);

/** A principal list is USABLE only if every entry is an object carrying a string id. */
const readPrincipals = (list: unknown, allSentinelAllowed = true): ReadPrincipals => {
  if (list === undefined) return { ok: true, ids: [], all: false, groupish: [] };
  if (!Array.isArray(list)) return { ok: false, ids: [], all: false, groupish: [] };
  const ids: string[] = [];
  const groupish: string[] = [];
  let all = false;
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') return { ok: false, ids: [], all: false, groupish: [] };
    const p = raw as DenyPrincipal;
    if (isAllPrincipals(p)) {
      // Microsoft documents All Principals as valid only in `Principals`. Seeing it in `ExcludePrincipals` means we
      // are reading something we do not understand — and the old code let it EXEMPT EVERYONE, a confident
      // `not-denied` from a malformed record (review 2026-08-29).
      if (!allSentinelAllowed) return { ok: false, ids: [], all: false, groupish: [] };
      all = true;
      continue;
    }
    if (typeof p.id !== 'string' || !p.id.trim()) return { ok: false, ids: [], all: false, groupish: [] };
    const id = p.id.trim().toLowerCase();
    ids.push(id);
    // A missing or unrecognised type is treated as possibly-a-group: not knowing is not the same as knowing it is
    // a user, and the cautious side of THAT question is the safe one.
    const type = typeof p.type === 'string' ? p.type.trim().toLowerCase() : '';
    // `foreigngroup` is a GROUP (review round 3, 2026-08-29 — I had listed it as definitely-not-a-group). Membership
    // in it is just as indirect as in a normal group, so with an unknown closure a deny targeting one must be
    // uncertain, and an exclusion naming one must not be assumed inapplicable.
    if (GROUPISH_TYPES.has(type) || !['user', 'serviceprincipal', 'device'].includes(type)) {
      groupish.push(id);
    }
  }
  return { ok: true, ids, all, groupish };
};

/** A pattern list is USABLE only if it is an array of strings — `actions: "x"` must not reach `.some()`. */
const readPatterns = (list: unknown): { ok: boolean; patterns: string[] } => {
  if (list === undefined) return { ok: true, patterns: [] };
  if (!Array.isArray(list) || list.some((x) => typeof x !== 'string')) return { ok: false, patterns: [] };
  return { ok: true, patterns: list as string[] };
};

type RowReading = 'covers' | 'does-not-cover' | 'unreadable';

/**
 * Does this permission row cover the action, on the plane being asked about?
 *
 * THREE ANSWERS, because a row we cannot parse is not a row that does not apply (review, 2026-08-25). The first
 * version returned false for a malformed row — failing OPEN, in a module whose whole purpose is to stop an
 * over-grant — and would additionally THROW on `actions: "x"`, turning a bad ARM record into a failed request.
 */
function rowCovers(row: unknown, action: string, isDataAction: boolean): RowReading {
  if (!row || typeof row !== 'object') return 'unreadable';
  const r = row as DenyPermission;
  const grants = readPatterns(isDataAction ? r.dataActions : r.actions);
  const excluded = readPatterns(isDataAction ? r.notDataActions : r.notActions);
  if (!grants.ok || !excluded.ok) return 'unreadable';
  const covered =
    grants.patterns.some((p) => actionMatches(p, action)) &&
    !excluded.patterns.some((p) => actionMatches(p, action));
  return covered ? 'covers' : 'does-not-cover';
}

/**
 * What the caller must tell us. Every field exists because leaving it out produced a WRONG answer in review.
 */
export interface DenyQuery {
  action: string;
  /**
   * The scope the question is about (`/subscriptions/x` or `/subscriptions/x/resourceGroups/y`).
   *
   * REQUIRED, because `$filter=atScope()` returns assignments at AND ABOVE the scope, and a list may also contain
   * ones BELOW it. Evaluating every returned record — the first version — applies a child-resource deny to an
   * unrelated resource, and applies an ancestor deny even when `doNotApplyToChildScopes` says it must not.
   */
  scope: string;
  principalObjectId: string | null;
  /**
   * The principal's transitive GROUP ids, when known. `null` means NOT KNOWN — and that is not the same as "none".
   *
   * A deny assignment may target a GROUP. Without the closure we cannot say whether one applies, so a covering
   * group-targeted deny is `uncertain` rather than `not-denied` — which is what the first version answered, and it
   * is the over-grant this module exists to prevent.
   */
  principalGroupIds: readonly string[] | null;
  /**
   * TRUE when AZURE ITSELF resolved which principals these assignments apply to, and returned only ours.
   *
   * ARM's deny-assignments list accepts `$filter=assignedTo('{objectId}')`, which Microsoft documents as returning
   * the assignments where that principal IS the target **or is a member of a group that is the target**. That is
   * exactly the transitive closure we cannot compute ourselves — resolving group membership from here would need a
   * Microsoft Graph permission the product deliberately does not ask a customer for.
   *
   * So the membership question is answered BY AZURE, ABOUT AZURE, which is more authoritative than anything we
   * could derive. What it does NOT let us skip is the EXCLUSION side: nothing we can verify says the filter also
   * accounts for `excludePrincipals`, and reading it as though it did would turn an exemption we cannot see into a
   * FALSE DENY — the direction that blocks a customer who is actually fine. An unresolvable group exclusion
   * therefore still makes the answer `uncertain`.
   *
   * `false`/absent keeps the previous behaviour exactly: an unknown closure means a group-targeted deny is
   * `uncertain` rather than `not-denied`.
   */
  principalResolvedByAzure?: boolean;
  isDataAction?: boolean;
}

/**
 * How an assignment's scope relates to the scope being asked about.
 *
 * `unrelated` and `ancestor`/`same` are DEFINITE answers. `indeterminate` is not a failure — it is the honest answer
 * for a hierarchy this function cannot resolve from strings alone, and it must never be collapsed into `unrelated`.
 */
export type ScopeRelation = 'same' | 'ancestor' | 'unrelated' | 'indeterminate';

/** The root of the whole hierarchy. Azure supports deny assignments here, and everything inherits from it. */
const ROOT_SCOPE = '/';
/** A management-group scope. Its DESCENDANTS are subscriptions, whose ids share no string prefix with it. */
const MANAGEMENT_GROUP_RE = /^\/providers\/microsoft\.management\/managementgroups\//;

const normaliseScope = (v: string): string => {
  const t = v.trim().toLowerCase();
  // Strip a trailing slash EXCEPT for the root, which IS a slash (review 2026-08-29: the old code normalised "/"
  // to "" and then treated it as unreadable, so a root-scoped deny applied nowhere).
  return t === ROOT_SCOPE ? ROOT_SCOPE : t.replace(/\/+$/, '');
};

/**
 * Relate an assignment's scope to the queried scope.
 *
 * MANAGEMENT GROUPS ARE THE TRAP (review 2026-08-29). Azure's hierarchy is root → management groups → subscription →
 * resource group → resource, but a management-group scope is NOT a string prefix of the subscription beneath it, so
 * prefix ancestry silently reports `unrelated` and the deny is skipped — a confident over-grant. We cannot resolve
 * that ancestry from the ids alone, so it is `indeterminate` and the caller must treat it as uncertain.
 */
export function scopeRelation(assignmentScope: string, target: string): ScopeRelation {
  const a = normaliseScope(assignmentScope);
  const t = normaliseScope(target);
  if (!a || !t) return 'indeterminate'; // an unknown scope on either side proves nothing about applicability
  if (a === t) return 'same';
  if (a === ROOT_SCOPE) return 'ancestor'; // everything is under the root
  if (t === ROOT_SCOPE) return 'unrelated'; // nothing below the root contains the root
  if (MANAGEMENT_GROUP_RE.test(a)) {
    // A management group may or may not contain this subscription; the ids cannot tell us, and assuming "not"
    // is the over-grant direction.
    return t.startsWith(`${a}/`) ? 'ancestor' : 'indeterminate';
  }
  return t.startsWith(`${a}/`) ? 'ancestor' : 'unrelated';
}

/**
 * Kept for the callers and tests that only need the boolean shape. `indeterminate` deliberately answers FALSE here,
 * because this helper cannot express doubt — every caller that must honour doubt uses `scopeRelation` directly.
 */
export function scopeApplies(assignmentScope: string, target: string, doNotApplyToChildScopes: boolean): boolean {
  const rel = scopeRelation(assignmentScope, target);
  if (rel === 'same') return true;
  if (rel === 'ancestor') return !doNotApplyToChildScopes;
  return false;
}

/**
 * Decide whether an action is denied.
 *
 * The rule that governs every branch: anything we cannot evaluate is `uncertain`. A malformed record is NOT an
 * absent deny, an unknown group closure is NOT an absent membership, and an unevaluable condition is NOT an absent
 * condition — all three were answered `not-denied` in the first version, and all three are over-grants.
 */
export function denyVerdictFor(assignments: readonly unknown[] | null | undefined, q: DenyQuery): DenyReading {
  /**
   * A MISSING LIST IS NOT AN EMPTY LIST (review 2026-08-29). `null`/`undefined` means we never obtained the deny
   * assignments; only a real empty array is evidence that Azure returned none. Collapsing the two answered a
   * confident `not-denied` from the absence of information, which is the over-grant this module exists to prevent.
   */
  if (assignments === null || assignments === undefined || !Array.isArray(assignments)) {
    return {
      verdict: 'uncertain',
      by: null,
      why: 'We do not have the deny assignments for this scope, so we cannot say whether one applies.',
    };
  }
  /**
   * SCOPE FIRST, THEN EMPTINESS — the order is the correctness (review round 2, 2026-08-29).
   *
   * An empty list is evidence only about the scope it was requested FOR. With an unknown target scope we do not
   * know which scope that was, so "Azure returned none" proves nothing here. Checking emptiness first let
   * `denyVerdictFor([], { scope: '   ' })` answer a confident `not-denied` — my own fix, with a hole in its ordering.
   */
  if (typeof q.scope !== 'string' || !q.scope.trim()) {
    return {
      verdict: 'uncertain',
      by: null,
      why: 'The scope being asked about is unknown, so no deny assignment can be ruled in or out.',
    };
  }
  if (assignments.length === 0) return { verdict: 'not-denied', by: null, why: null };
  const isData = q.isDataAction === true;
  const me = typeof q.principalObjectId === 'string' ? q.principalObjectId.trim().toLowerCase() : '';
  const groups = q.principalGroupIds === null || q.principalGroupIds === undefined
    ? null
    : new Set(q.principalGroupIds.map((g) => String(g).trim().toLowerCase()).filter(Boolean));

  let uncertain: DenyReading | null = null;
  const note = (by: string, why: string) => { uncertain ??= { verdict: 'uncertain', by, why }; };

  for (const raw of assignments) {
    if (!raw || typeof raw !== 'object') { note('an unreadable deny assignment', 'A deny assignment could not be read at all, so we cannot rule it out.'); continue; }
    const rec = raw as DenyAssignmentRecord & { properties?: { scope?: string; doNotApplyToChildScopes?: boolean } };
    const props = rec.properties;
    // A non-string name would throw on `.trim()` — and a crash while reading a deny record is the worst possible
    // outcome for a module whose job is to answer safely (review round 2).
    const named = (v: unknown): string => (typeof v === 'string' && v.trim() ? v.trim() : '');
    const label = named(props?.denyAssignmentName) || named(rec.name) || 'an unnamed deny assignment';
    if (!props || typeof props !== 'object') { note(label, 'A deny assignment carried no readable properties, so we cannot rule it out.'); continue; }

    // SCOPE first: an assignment that does not reach this scope decides nothing, and that is a definite answer.
    if (typeof props.scope !== 'string' || !props.scope.trim()) {
      note(label, `A deny assignment did not say which scope it applies to (${label}), so we cannot rule it out.`);
      continue;
    }
    const childFlag = props.doNotApplyToChildScopes;
    /**
     * THREE-VALUED GEOMETRY (review 2026-08-29). Prefix ancestry cannot resolve a MANAGEMENT-GROUP scope against a
     * subscription — the ids share no prefix even though the subscription inherits from it — so treating "no prefix
     * match" as `unrelated` silently skipped a real deny and answered a confident `not-denied`. An unresolvable
     * hierarchy is now `indeterminate` and becomes uncertainty, not absence.
     */
    const relation = scopeRelation(props.scope, q.scope);
    if (relation === 'indeterminate') {
      note(label, `A deny assignment's scope (${props.scope}) sits in a part of the hierarchy we cannot resolve from ids alone (${label}), so we cannot rule it out.`);
      continue;
    }
    if (relation === 'unrelated') continue; // a descendant or a sibling cannot reach here, whatever the flag says
    /**
     * Only `same` and `ancestor` remain, and the child-scope flag decides ONE thing: whether an ANCESTOR reaches
     * downward. At the assignment's OWN scope it is irrelevant, so a malformed flag there must not manufacture
     * uncertainty — that was needless doubt from a record whose geometry already answers the question.
     */
    const isAncestor = relation === 'ancestor';
    if (childFlag !== undefined && typeof childFlag !== 'boolean' && isAncestor) {
      /**
       * A malformed flag only matters when the assignment is an ANCESTOR of the queried scope — that is the only
       * case where the flag decides whether it reaches down (review round 9). At the assignment's OWN scope it is
       * irrelevant, and rejecting it there turned an otherwise definite deny into `uncertain` for no reason.
       *
       * Reading a malformed flag as `false` where it DOES matter would widen the assignment to child scopes and
       * produce a FALSE DENY, so that case stays uncertain.
       */
      note(label, `A deny assignment's child-scope flag could not be read (${label}), so we cannot tell how far it reaches.`);
      continue;
    }
    if (isAncestor && childFlag === true) continue; // an ancestor that says it does not reach child scopes

    if (!Array.isArray(props.permissions)) {
      // Absent is as unreadable as malformed here: an assignment that reaches this scope but tells us nothing about
      // WHICH actions it denies cannot be dismissed as harmless (review round 2 — the previous code turned a
      // missing list into an empty one and answered `not-denied`).
      note(label, `A deny assignment reaches this scope but its permissions could not be read (${label}), so we cannot rule it out.`);
      continue;
    }
    const rows = props.permissions as unknown[];
    const readings = rows.map((r) => ({ row: r as DenyPermission, reading: rowCovers(r, q.action, isData) }));
    /**
     * AN UNREADABLE ROW DOES NOT SILENCE A READABLE ONE (review round 8, and the same defect SHAPE as round 7 one
     * level up — I fixed the condition short-circuit and left this one, which is the "fix the instance, not the
     * class" mistake). A definite deny from a row we CAN read outranks uncertainty from a row we cannot, so the
     * unreadable rows are remembered and only speak if nothing decided.
     */
    const someRowUnreadable = readings.some((r) => r.reading === 'unreadable');
    const covering = readings.filter((r) => r.reading === 'covers').map((r) => r.row);
    if (covering.length === 0) {
      if (someRowUnreadable) {
        note(label, `A deny assignment had a permission entry we could not read (${label}), so we cannot rule it out.`);
      }
      continue;
    }

    // `principals` is REQUIRED: an assignment that reaches this scope and covers the action but does not say WHO
    // it applies to cannot be dismissed (review round 3 — an absent list was read as "targets nobody").
    // `excludePrincipals` is genuinely optional, so absent there means "no exemptions" and is not an unknown.
    if (props.principals === undefined) {
      note(label, `A deny assignment covers this action but does not say which principals it applies to (${label}), so we cannot rule it out.`);
      continue;
    }
    const principals = readPrincipals(props.principals);
    const exclusions = readPrincipals(props.excludePrincipals, false); // the All-Principals sentinel is not valid here
    if (!principals.ok || !exclusions.ok) {
      note(label, `A deny assignment's principal list could not be read (${label}), so we cannot rule it out.`);
      continue;
    }

    if (!me) { note(label, `A deny assignment covers this action, but we do not know which principal to check it against (${label}).`); continue; }

    // EXCLUSION — directly, as "everyone", or through a group we KNOW the principal belongs to. The last of those
    // was missing (review round 3): a principal in an excluded GROUP was reported denied, which is a false deny —
    // the direction that blocks a customer who is actually fine.
    // `.groupish`, not `.ids` (review round 5): a KNOWN closure must still only match ids that could BE a group.
    // Matching every id meant an unrelated `User`-typed principal that happened to appear in the closure list
    // could exempt us from a real deny.
    const excludedViaGroup = groups !== null && exclusions.groupish.some((id) => groups.has(id));
    if (exclusions.ids.includes(me) || exclusions.all || excludedViaGroup) continue;
    // And an exclusion we cannot resolve makes a would-be deny uncertain rather than definite.
    const exclusionMightApplyViaGroup = exclusions.groupish.some((id) => id !== me) && groups === null;

    // TARGETING — directly, as "everyone", or via a group. An unknown group closure is not an absent membership.
    const directly = principals.ids.includes(me);
    // Same correction on the targeting side: only a group-ish target can reach us through a group.
    const viaGroup = groups !== null && principals.groupish.some((id) => groups.has(id));
    /**
     * AZURE MAY HAVE ANSWERED THE MEMBERSHIP QUESTION FOR US. When the list was fetched with
     * `$filter=assignedTo('{oid}')`, every record in it already targets this principal — directly or through a
     * group — because that is what the filter means. This is the ONE way to close the group closure without a
     * Graph permission the product will not ask for.
     *
     * It is deliberately a separate flag rather than a synthetic group list: a fabricated closure would also
     * satisfy the EXCLUSION check below, silently exempting us from real denies. The two sides of the question
     * have different evidence and must not share one input.
     */
    const azureSaysItTargetsUs = q.principalResolvedByAzure === true;
    // Only a GROUP-ish target can reach us indirectly. A target explicitly typed `User` or `ServicePrincipal` that
    // is not us is simply not us, whether or not we know our own group closure (review round 4).
    const mightBeViaGroup = groups === null && !azureSaysItTargetsUs && principals.groupish.some((id) => id !== me);
    if (!directly && !principals.all && !viaGroup && !azureSaysItTargetsUs) {
      if (mightBeViaGroup) note(label, `A deny assignment covers this action and targets other principals (${label}); without this identity's group membership we cannot say whether it applies.`);
      continue;
    }

    // CONDITIONS, PER ROW: an assignment-level condition governs every row, but one conditional row must not make
    // an unconditional covering row uncertain (review, 2026-08-25).
    /**
     * A condition is EITHER absent OR a non-empty string. Anything else is malformed, and `Boolean(0)` /
     * `Boolean(false)` would read it as absent and produce a definite `denied` (review round 6) — the confident
     * end, from a record we could not read.
     */
    const conditionState = (v: unknown): 'absent' | 'present' | 'malformed' => {
      if (v === undefined || v === null) return 'absent';
      if (typeof v === 'string') return v.trim() ? 'present' : 'malformed';
      return 'malformed';
    };
    const assignmentCondition = conditionState(props.condition);
    if (assignmentCondition === 'malformed') {
      note(label, `A deny assignment carried a condition we could not read (${label}), so we cannot rule it out.`);
      continue;
    }
    const rowConditions = covering.map((r) => conditionState(r.condition));
    const assignmentConditional = assignmentCondition === 'present';
    const hasUnconditionalCoveringRow = rowConditions.some((c) => c === 'absent');
    /**
     * ORDER MATTERS HERE (review round 7). A malformed condition on ONE row used to short-circuit the whole
     * assignment to `uncertain` — even when a SIBLING row covered the action unconditionally and therefore decided
     * it. That contradicted the per-row independence already established for a valid conditional sibling: a
     * definite deny outranks uncertainty coming from a different row. So the unconditional row is allowed to decide
     * FIRST, and the malformed-row note is only reached when nothing decided.
     */
    if (!assignmentConditional && hasUnconditionalCoveringRow && !exclusionMightApplyViaGroup) {
      return { verdict: 'denied', by: label, why: null };
    }
    note(
      label,
      exclusionMightApplyViaGroup
        ? `A deny assignment applies to this identity (${label}), but it also excludes other principals and we do not know this identity's group membership, so we cannot say whether it is exempt.`
        : rowConditions.includes('malformed') || someRowUnreadable
          ? `A deny assignment had a permission entry we could not read (${label}), so we cannot rule it out.`
          : `A deny assignment applies to this identity and covers the action, but only under a condition we cannot evaluate here (${label}).`,
    );
  }

  return uncertain ?? { verdict: 'not-denied', by: null, why: null };
}

/**
 * Fold a role-grant answer together with the deny answer into what we are willing to tell an operator.
 *
 * `allowed` requires BOTH a grant and the absence of a deny; anything unresolved lands on `uncertain`, never on the
 * confident end. The asymmetry is deliberate: an over-grant sends an operator away believing a capability works,
 * and they find out when the real operation fails.
 */
export function effectiveVerdict(
  /**
   * The GRANT side's own three-way verdict — not a boolean (review, 2026-08-25). `false` conflated "definitely not
   * granted" with "we could not tell", and only the first of those justifies answering `denied`.
   */
  granted: 'allowed' | 'denied' | 'inconclusive',
  deny: DenyReading,
): 'allowed' | 'denied' | 'uncertain' {
  if (deny.verdict === 'denied') return 'denied'; // a deny beats any grant, including an unresolved one
  if (granted === 'denied') return 'denied';
  if (granted === 'inconclusive') return 'uncertain';
  return deny.verdict === 'uncertain' ? 'uncertain' : 'allowed';
}
