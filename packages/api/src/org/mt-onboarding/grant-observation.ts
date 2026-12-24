import { canonicalScope, grantAssignmentName, grantKeyOf, sameScope, type GrantCoordinates, type GrantKey } from './grant-identity';
import type { GrantRecord } from './grant-binding';

/**
 * PURE (§3.6) — what it means to have OBSERVED the shared grants at one place in a customer's Azure, and what may
 * therefore be written down.
 *
 * WHO DOES THE OBSERVING, because it decides everything below. The owner declined giving the platform an access
 * token belonging to a customer's administrator (decision KORU, 2026-08-30), so nobody here reads their
 * subscription on their behalf. The reader is our OWN automation identity, and no administrator credential is
 * involved at any point in the flow.
 *
 * WHAT IS NOT YET SETTLED, stated here rather than assumed: three coordinates are already reachable that way —
 * the tenant and scope are recorded on the attempt at consent, and our service principal's object id comes from
 * a client-credentials token for that directory, whose `oid` claim IS that object id (`express-principal.ts`;
 * this said Microsoft Graph until 2026-09-10, when the id actually had to be obtained — Graph was rejected as a
 * second destination for a customer's token and a wider consent screen, for a fact reachable without either).
 * Reading the ASSIGNMENT
 * needs `Microsoft.Authorization/*&#47;read`, and I first wrote here that it is inside the role we ask for, citing
 * role-catalog.ts:38. That line only removes it from the DENY list. The permission model says the opposite where
 * it counts: azure-permission-model.ts:169 marks `introspect` as `coveredByRoleKey: null` — supplied by a Reader
 * role a customer may have given us, never by our tier role. So the SOURCE of the fourth coordinate is an open
 * product question (widen the role, or obtain it another way) and it belongs to the owner.
 *
 * NOTHING BELOW DEPENDS ON THAT ANSWER. This module decides what a look PERMITS us to write, given coordinates;
 * where they came from is the reader's problem, and the reader is deliberately not built yet.
 *
 * THE ONE RULE THIS MODULE EXISTS TO HOLD: A FAILED LOOK IS NOT AN EMPTY PLACE.
 *
 * The reconciliation below can mark a grant ABSENT, and an absent grant stops being a candidate — so a workspace
 * cannot attach to it and, in time, someone is told their connection is broken. If a throttled read, a 403 or a
 * timeout were allowed through as "we looked and found nothing", every customer's grant would vanish the first
 * time Azure was slow. This is the same anti-collapse rule `classifyPermissionCheck` already holds one layer up
 * (permission-check.ts: `unavailable` is never folded into `insufficient`), applied to persistence instead of to a
 * verdict: the caller must SAY whether its look was complete, and an incomplete look writes nothing at all.
 *
 * AND AN UNREADABLE GRANT MAKES THE WHOLE LOOK INCOMPLETE, rather than being skipped. The reader hands us only
 * assignments held by our own identity, so one we cannot parse is not noise to step over — it is evidence that we
 * do not understand this place. Skipping it would silently mark the row it belongs to absent, which is the
 * failure above arriving through a side door.
 */

/** One role assignment our automation identity holds, as the reader saw it. */
export interface ObservedGrant {
  readonly tenantId: string;
  readonly scope: string;
  /** Our own service principal's object id IN THAT TENANT — read from the `oid` of a client-credentials token
   *  for that directory, which needs no directory permission and no administrator (`express-principal.ts`). */
  readonly principalObjectId: string;
  /** The ARM role definition the assignment points at. Part of the grant's IDENTITY (it is in the name's hash). */
  readonly roleDefinitionId: string;
  /** OUR version of what that role is supposed to contain — compared against the attempt's expectation. */
  readonly roleVersion: string;
}

/**
 * What one look produced. `partial` is not a lesser `complete`: it authorises NO write, so a caller cannot round
 * it up by supplying an empty list.
 */
export type Observation =
  | { readonly kind: 'complete'; readonly grants: readonly ObservedGrant[] }
  | { readonly kind: 'partial'; readonly reason: string };

/** What is already written down at the place being observed. Only the id and whether it currently counts. */
export interface StoredGrantSummary {
  readonly grantId: string;
  readonly state: 'present' | 'absent';
  /** When this row was last observed. Used to DERIVE a place's watermark where no place row exists yet. */
  readonly lastObservedAt?: Date;
}

export type ObservationRefusal =
  /** The look did not complete. Nothing is written — see the anti-collapse rule above. */
  | 'incomplete-observation'
  /** An assignment held by our own identity could not be read. Treated as not understanding the place. */
  | 'unreadable-grant'
  /** An observed assignment is not at the place we claim to have observed. A reader bug, never a customer's doing. */
  | 'grant-outside-observed-place'
  /** The place itself is not a scope we can canonicalise, so nothing can be keyed by it. */
  | 'unusable-place';

/**
 * A grant to write, with the id COMPUTED here — the caller never supplies one (see `decideObservation`).
 *
 * It carries BOTH spellings on purpose (review R11-04): the display coordinates the customer recognises in their
 * own portal, and the KEYS the name was hashed from, which are the only strings a query may use.
 */
export interface GrantUpsert extends GrantCoordinates, GrantKey {
  readonly grantId: string;
  readonly roleVersion: string;
}

export type ObservationPlan =
  | {
      readonly kind: 'reconcile';
      /** The place this look covered, in key form — what the watermark and every query are addressed by. */
      readonly place: GrantKey;
      /** Present now: created or refreshed. */
      readonly upsert: readonly GrantUpsert[];
      /** Written down here, not seen now: their grant ids. */
      readonly markAbsent: readonly string[];
    }
  | { readonly kind: 'no-write'; readonly reason: ObservationRefusal };

/**
 * Decide what one look permits us to write.
 *
 * THE ID IS COMPUTED, NEVER ACCEPTED. `grantAssignmentName` derives it from the four coordinates, so two
 * workspaces observing one grant produce one row and one row only. This is also the security property that makes
 * a SHARED collection safe to key this way: a customer administrator owns their own directory and can create a
 * role assignment under any name they like, so keying our platform-wide row by the name Azure reports would let
 * them choose which row they land on. They cannot choose the coordinates — the tenant is pinned at consent and
 * the principal is our own identity — so a computed key is one they cannot aim.
 *
 * ABSENCE IS DECIDED BY SET DIFFERENCE, not by age. A row at this place that this complete look did not return is
 * gone from Azure: an administrator removed the assignment. Ageing a row out instead would guess, and the guess
 * would be wrong for exactly the customer whose grant is fine but whose observation is late.
 *
 * ORDERING IS NOT DECIDED HERE, AND THAT IS THE POINT (review R11-02). A per-ROW freshness fence cannot order
 * observations of a PLACE: an empty complete look writes no row, so it leaves no trace, and a later-arriving
 * OLDER look then resurrects a grant the newer one had just found gone. The repository therefore keeps a
 * watermark per place — written by every accepted observation INCLUDING an empty one — and this function only
 * says what a look would mean if it were the newest.
 */
export function decideObservation(input: {
  readonly place: { readonly tenantId: string; readonly scope: string };
  readonly observation: Observation;
  readonly stored: readonly StoredGrantSummary[];
}): ObservationPlan {
  const { place, observation, stored } = input;

  if (observation.kind !== 'complete') return { kind: 'no-write', reason: 'incomplete-observation' };

  const canonicalPlace = canonicalScope(place.scope);
  const placeKey = grantKeyOf(place.tenantId, place.scope);
  if (canonicalPlace === null || placeKey === null || !isGuid(place.tenantId)) {
    return { kind: 'no-write', reason: 'unusable-place' };
  }

  const upsert: GrantUpsert[] = [];
  for (const g of observation.grants) {
    // The place first: an assignment somewhere else cannot be reconciled against this place's rows, and treating
    // it as one would let a subscription-wide grant answer for a resource group we never looked at.
    if (!isNonEmptyString(g.tenantId) || g.tenantId.toLowerCase() !== place.tenantId.toLowerCase()) {
      return { kind: 'no-write', reason: 'grant-outside-observed-place' };
    }
    if (!sameScope(g.scope, canonicalPlace)) return { kind: 'no-write', reason: 'grant-outside-observed-place' };

    if (!isNonEmptyString(g.roleVersion)) return { kind: 'no-write', reason: 'unreadable-grant' };
    const coordinates: GrantCoordinates = {
      tenantId: g.tenantId,
      scope: canonicalPlace,
      principalObjectId: g.principalObjectId,
      roleDefinitionId: g.roleDefinitionId,
    };
    let grantId: string;
    try {
      // `grantAssignmentName` validates every coordinate and throws by field name; an unusable one is exactly the
      // "we do not understand this place" case, so it refuses the whole look rather than dropping one row.
      grantId = grantAssignmentName(coordinates);
    } catch {
      return { kind: 'no-write', reason: 'unreadable-grant' };
    }
    /**
     * The keys come from `grantKeyOf`, the same producer `grantAssignmentName` folds with — never recomputed here.
     * A second spelling of one place used to give one id and two stored strings (R11-04); one producer is what
     * stops that returning.
     */
    upsert.push({ ...coordinates, ...placeKey, grantId, roleVersion: g.roleVersion });
  }

  const seen = new Set(upsert.map((u) => u.grantId));
  const markAbsent = stored.filter((s) => s.state === 'present' && !seen.has(s.grantId)).map((s) => s.grantId);
  return { kind: 'reconcile', place: placeKey, upsert, markAbsent };
}

/**
 * The record `decideBinding` consumes, built from a stored row — and VALIDATED, because a stored row is a
 * document rather than an instance of its declared type (review R16-03, executed on the connection twin: a
 * `tenantId: 123` reached the decision and died on `.toLowerCase is not a function`). Returns null for a row
 * this code cannot read, so the caller can refuse rather than crash mid-transaction.
 */
export function toGrantRecord(row: {
  grantId: unknown; tenantId: unknown; scope: unknown; principalObjectId: unknown; roleVersion: unknown;
}): GrantRecord | null {
  const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v : null);
  const grantId = str(row.grantId);
  const tenantId = str(row.tenantId);
  const scope = str(row.scope);
  const principalObjectId = str(row.principalObjectId);
  const roleVersion = str(row.roleVersion);
  if (!grantId || !tenantId || !scope || !principalObjectId || !roleVersion) return null;
  return { grantId, tenantId, scope, principalObjectId, roleVersion };
}

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function isGuid(v: unknown): v is string { return typeof v === 'string' && GUID.test(v); }
function isNonEmptyString(v: unknown): v is string { return typeof v === 'string' && v.trim() !== ''; }
