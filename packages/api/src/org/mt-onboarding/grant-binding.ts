import { sameScope } from './grant-identity';

/**
 * PURE (§3.6) — the decision that attaches ONE workspace to a SHARED Azure grant, and every way it must refuse.
 *
 * THREE CONCEPTS, deliberately not one (review 2026-09-08, R6-03):
 *
 *   workspace CONNECTION  ──→  shared GRANT  ←──  authorized ATTEMPT
 *
 * The GRANT is the Azure fact: one role assignment, named deterministically, shared by every workspace that
 * attaches to it (the owner chose `PAYLAŞIMLI` on 2026-09-08 — two of our customers MAY connect one subscription).
 * A CONNECTION is one workspace's attachment to it. An ATTEMPT is a single-use, expiring authorization to make
 * one attachment.
 *
 * WHY THEY MUST STAY SEPARATE, in one sentence each, because collapsing any pair reintroduces a defect a review
 * already produced a counterexample for:
 *   · grant ≠ connection — creating the grant confers NO ownership priority, so whoever deployed first does not
 *     thereby own it, and a workspace's cleanup must never delete an assignment another connection is using;
 *   · connection ≠ attempt — an attempt authorizes ONE attachment and dies; a connection outlives it and carries
 *     a generation, so a late or replayed attempt cannot resurrect a disconnected connection;
 *   · attempt ≠ grant — an attempt is ours and expiring, a grant is Azure's and durable, and an existing grant is
 *     never permission to claim it.
 *
 * WHAT THIS MODULE IS NOT. It does not decide that the customer was ENTITLED to make the grant — that is
 * established by reading the deployment's own operation record, the one artifact a customer cannot author, and
 * it happens before this decision is asked for. This module assumes that proof and decides what to do with it.
 */

/** Where an attempt is in its life. Only `open` can ever bind, and expiry is checked separately below. */
export type AttemptStatus = 'open' | 'consumed' | 'expired' | 'cancelled' | 'superseded';

/** The single-use authorization to attach one workspace to one grant. */
export interface AttemptRecord {
  readonly attemptId: string;
  readonly orgId: string;
  readonly status: AttemptStatus;
  /** Absolute deadline. Compared HERE rather than trusted to a sweeper — see `decideBinding`. */
  readonly expiresAt: Date;
  /** The directory this attempt was pinned to at consent. */
  readonly tenantId: string;
  /** The scope the SERVER recorded for this attempt. Never a scope supplied by a callback or read off a tag. */
  readonly expectedScope: string;
  /** The automation identity and role this attempt expects to find. Drift means the grant is not the one we asked for. */
  readonly expectedPrincipalObjectId: string;
  readonly expectedRoleVersion: string;
}

/** The Azure fact, as observed. Owned by nobody; shared by every connection that attaches. */
export interface GrantRecord {
  readonly grantId: string;
  readonly tenantId: string;
  readonly scope: string;
  readonly principalObjectId: string;
  readonly roleVersion: string;
}

/** One workspace's attachment to a grant. */
export interface ConnectionRecord {
  readonly connectionId: string;
  readonly orgId: string;
  readonly grantId: string;
  /**
   * WHERE this connection is attached. Added after a review executed the hole: without them, ANY active
   * connection in the workspace answered `already-bound` — including an unrelated one, against a cancelled
   * attempt, with no candidates at all. A false success is worse than a refusal, because nothing downstream
   * looks again (review 2026-09-08, R8-01).
   */
  readonly tenantId: string;
  readonly scope: string;
  /** Bumped on every disconnect/reconnect, so work issued under an old generation can be fenced. */
  readonly generation: number;
  readonly state: 'active' | 'revoked';
}

export type BindRefusal =
  | 'attempt-not-open'
  | 'attempt-expired'
  | 'attempt-unusable-instant'
  | 'attempt-belongs-to-another-workspace'
  | 'grant-tenant-mismatch'
  | 'grant-scope-mismatch'
  | 'grant-principal-mismatch'
  | 'grant-role-version-mismatch'
  /** Nothing observed at the attempt's place yet — the ordinary state before the customer's deployment has run. */
  | 'no-candidate-grant'
  /** No such attempt in this workspace: a wrong link, a swept one, or one issued to somebody else. */
  | 'attempt-not-found'
  /** The attempt EXISTS but does not carry a usable authorisation. Our own data is wrong — an incident, not a retry. */
  | 'attempt-record-unusable'
  /**
   * This attempt DID bind, and that connection has since been disconnected. Stated rather than answered with a
   * newer connection somebody else's attempt created — which is what the code did before (review R12-04).
   */
  | 'attempt-result-revoked'
  /**
   * The attempt names a connection that is NOT THERE. Missing authoritative state is an integrity incident, not
   * evidence of revocation, and collapsing the two told an operator to expect a disconnect that never happened
   * (review R13-05).
   */
  | 'attempt-result-missing'
  /**
   * The attempt names a connection whose STATE is not one we recognise. A TypeScript union does not validate a
   * stored document, and treating an unknown state as `revoked` reports a disconnect that may not have happened
   * (review R14-03).
   */
  | 'attempt-result-unusable'
  /** The connection id we were asked to mint is not one we will store. Ours to shape, so it is checked. */
  | 'connection-id-unusable'
  /** The attempt identifier itself is not a usable id. Separate from `not-found`: this one never addressed a row. */
  | 'attempt-id-unusable'
  /** The clock handed in is not a usable instant. Checked BEFORE anything is written, not after the decision. */
  | 'unusable-instant'
  /**
   * A stored CONNECTION or GRANT row cannot be read as what it claims to be. One name for both because the
   * operator's action is identical — our data is corrupt, investigate — and the log line says which row. The
   * attempt keeps its own name because it IS the authorisation rather than something the authorisation refers to.
   */
  | 'stored-record-unusable'
  /**
   * Another attachment for this workspace at this place committed between our decision and our insert. RETRYABLE
   * and meant to be retried: the retry takes the ordinary path, finds that connection, and records it as this
   * attempt's result. Answering here with the connection we found would be a result nothing wrote down — the
   * exact non-terminal answer R13-04 removed from the ordinary path.
   */
  | 'bind-conflicted'
  | 'ambiguous-candidates';

export type BindDecision =
  /** Consume the attempt and create the connection — the two must land together (see the note below). */
  | { readonly kind: 'bind'; readonly grantId: string; readonly orgId: string }
  /** This workspace is already attached here. Return what exists; never rebind, never bump the generation. */
  | { readonly kind: 'already-bound'; readonly connectionId: string }
  | { readonly kind: 'refuse'; readonly reason: BindRefusal };

/**
 * What to do, given everything we know at the moment of the click.
 *
 * ORDER MATTERS, and it is not arbitrary. `already-bound` is decided BEFORE the attempt is judged, because a
 * customer retrying after an uncertain result deserves their existing connection rather than a refusal about an
 * attempt that did its job. Judging the attempt first would turn a successful-but-unacknowledged bind into an
 * error the customer cannot act on.
 *
 * EXPIRY IS EVALUATED HERE, not delegated. `status: 'open'` alone would let a sweeper's lag admit a dead attempt;
 * the review made that point about the durable filter and it is equally true of the decision (R4-03).
 *
 * AMBIGUITY REFUSES. Two candidate grants means the customer deployed at more than one scope, which they are
 * entitled to do — but choosing for them would attach a subscription nobody picked. The operator is shown both
 * and clicks one; that click arrives here as a SINGLE candidate.
 *
 * @param now injected rather than read, so the boundary is testable to the millisecond.
 */
export function decideBinding(input: {
  readonly attempt: AttemptRecord;
  /** The grant(s) the discovery step matched for this attempt. More than one is an ambiguity, not a choice. */
  readonly candidates: readonly GrantRecord[];
  /** This workspace's EXISTING active connection at the attempt's scope, when it has one. */
  readonly existing: ConnectionRecord | null;
  readonly actingOrgId: string;
  readonly now: Date;
}): BindDecision {
  const { attempt, candidates, existing, actingOrgId, now } = input;

  /**
   * THE WORKSPACE CHECK COMES FIRST, before anything else is even considered.
   *
   * An attempt is never a selector: holding one — copied, replayed, or found — must not let a caller act for a
   * workspace it was not issued to.
   *
   * AND THE ORDERING MATTERS FOR A REASON I FIRST GOT WRONG. I wrote that a later check would reveal that a
   * connection exists; it would not — the `existing.orgId` guard below catches that. What a later check really
   * leaks is the ATTEMPT'S OWN STATE: a foreign caller would be answered `attempt-expired` or
   * `ambiguous-candidates` instead of "not yours", which tells them an attempt they do not own exists and how far
   * along it is. Smaller than what I claimed, and still a disclosure decided purely by the order of two lines.
   */
  if (attempt.orgId !== actingOrgId) return { kind: 'refuse', reason: 'attempt-belongs-to-another-workspace' };

  /**
   * An authorized retry after an uncertain write gets the connection it already has — never a second one.
   *
   * The caller is specified to pass THIS workspace's connection, and this re-checks it anyway. A caller bug
   * that passed someone else's would otherwise return that connection's id to a workspace with no claim on
   * it — a disclosure produced by a mistake rather than an attack, which is the kind a pure function is
   * cheapest to stop.
   */
  if (existing && existing.orgId !== actingOrgId) return { kind: 'refuse', reason: 'attempt-belongs-to-another-workspace' };
  /**
   * …and it must be attached WHERE THIS ATTEMPT POINTS. Ownership plus "active" was not enough: an unrelated
   * connection elsewhere in the same workspace answered `already-bound`, so a cancelled attempt with no
   * candidates reported success. The connection now carries its own tenant and scope, and both must match.
   */
  const sameAttachment = existing !== null
    && existing.tenantId.toLowerCase() === attempt.tenantId.toLowerCase()
    && sameScope(existing.scope, attempt.expectedScope);
  if (existing && existing.state === 'active' && sameAttachment) {
    return { kind: 'already-bound', connectionId: existing.connectionId };
  }

  if (attempt.status !== 'open') return { kind: 'refuse', reason: 'attempt-not-open' };
  /**
   * BOTH instants are checked for VALIDITY before they are compared, because `NaN <= NaN` is false and an
   * `Invalid Date` therefore sails past a bare comparison and BINDS. A review executed it: an attempt with an
   * unreadable expiry, and a caller with an unreadable clock, both produced `bind`. A declared `Date` type is
   * erased at runtime and guarantees nothing about the value inside it (R8-05).
   */
  const expiry = attempt.expiresAt instanceof Date ? attempt.expiresAt.getTime() : NaN;
  const at = now instanceof Date ? now.getTime() : NaN;
  if (!Number.isFinite(expiry) || !Number.isFinite(at)) return { kind: 'refuse', reason: 'attempt-unusable-instant' };
  if (expiry <= at) return { kind: 'refuse', reason: 'attempt-expired' };

  /**
   * ZERO AND TWO ARE DIFFERENT ANSWERS — I had them collapsed, and the note here said so deliberately. Wiring
   * this to the real store (2026-09-08) showed the cost of that choice: candidates are now read from what we have
   * OBSERVED in the customer's Azure, so zero is the ORDINARY state — the deployment has not run yet, or we have
   * not looked since. Telling that customer their situation is "ambiguous" describes a conflict that does not
   * exist and gives them nothing to do, at the single most common moment in the flow.
   *
   * Two is the rare one and means real drift: a recreated service principal or a replaced role definition leaving
   * the old assignment in place. Both still REFUSE — neither is guessed at — but they are refused by their own
   * names, because the surface that reports them has to say different things.
   */
  if (candidates.length === 0) return { kind: 'refuse', reason: 'no-candidate-grant' };
  if (candidates.length > 1) return { kind: 'refuse', reason: 'ambiguous-candidates' };
  const grant = candidates[0];

  /**
   * THE GRANT MUST BE THE ONE THIS ATTEMPT ASKED FOR — all four, not a subset.
   *
   * Each mismatch is a different real event, so each is named rather than collapsed: a different tenant is
   * somebody else's directory; a different scope means the customer deployed somewhere other than where the
   * server recorded; a different principal means the automation identity was recreated; a different role version
   * means the permission set changed under us, and attaching to it would silently give this workspace a grant it
   * never reviewed.
   */
  if (grant.tenantId.toLowerCase() !== attempt.tenantId.toLowerCase()) {
    return { kind: 'refuse', reason: 'grant-tenant-mismatch' };
  }
  if (!sameScope(grant.scope, attempt.expectedScope)) return { kind: 'refuse', reason: 'grant-scope-mismatch' };
  if (grant.principalObjectId.toLowerCase() !== attempt.expectedPrincipalObjectId.toLowerCase()) {
    return { kind: 'refuse', reason: 'grant-principal-mismatch' };
  }
  if (grant.roleVersion !== attempt.expectedRoleVersion) {
    return { kind: 'refuse', reason: 'grant-role-version-mismatch' };
  }

  return { kind: 'bind', grantId: grant.grantId, orgId: attempt.orgId };
}

/**
 * Whether a grant may be REVOKED in the customer's Azure — which is a different question from whether one
 * workspace has finished with it.
 *
 * The owner's `PAYLAŞIMLI` answer created this: under exclusive ownership, disconnecting and revoking were the
 * same act. Now a workspace disconnecting while another still holds an active connection must NOT advise deleting
 * the role assignment, because doing so would break another of our customers, in their own subscription, with no
 * warning (review R6-04). The product may say what remains and that removing it can interrupt another connection
 * — it may never name that other customer.
 *
 * A ZERO-OTHERS COUNT IS NOT ENOUGH ON ITS OWN, and this function does not pretend otherwise: another workspace
 * can attach between the answer and the customer acting on it. Safe revocation additionally fences new
 * attachments, which is a caller responsibility this cannot express — so the name says `mayAdvise`, not `isSafe`.
 */
export type RoleDeletionObservation =
  /** Another live connection depends on this grant — deletion advice must be withheld. */
  | { readonly kind: 'other-active-connections-observed'; readonly count: number }
  /** None was observed IN WHAT WE WERE GIVEN. Not the same as "none exists" — see below. */
  | { readonly kind: 'none-observed' }
  /** We were not handed the disconnecting connection itself, so the snapshot cannot be reasoned about at all. */
  | { readonly kind: 'inconclusive'; readonly why: 'disconnecting-connection-absent' };

export function observeRoleDeletionDependents(input: {
  readonly grantId: string;
  /** Every connection to this grant, INCLUDING the one disconnecting. */
  readonly connections: readonly ConnectionRecord[];
  readonly disconnectingConnectionId: string;
}): RoleDeletionObservation {
  /**
   * IT REPORTS WHAT WAS SEEN; IT DOES NOT CLEAR ANYTHING. The first version returned a bare boolean called
   * `mayAdviseRoleDeletion`, and a review executed two ways to get `true` out of it that mean nothing at all: an
   * EMPTY connection list, and a disconnect target that was not in the list. Both look identical to "safe" at the
   * call site. A name warning about misuse does not stop a boolean being read as permission (R8-04).
   *
   * So the absence of the disconnecting connection is INCONCLUSIVE rather than clear, and `none-observed` says
   * exactly what it saw. Whether the snapshot was COMPLETE — a full cross-workspace query rather than a filtered
   * or failed one — is knowledge only the integration layer has, and it must supply it rather than infer it here.
   *
   * And even a complete snapshot is not clearance: another workspace can attach between this answer and the
   * customer acting on it. Safe revocation additionally fences new attachments, which no pure function can do.
   */
  if (!input.connections.some((c) => c.connectionId === input.disconnectingConnectionId)) {
    return { kind: 'inconclusive', why: 'disconnecting-connection-absent' };
  }
  const others = input.connections.filter(
    (c) => c.grantId === input.grantId && c.state === 'active' && c.connectionId !== input.disconnectingConnectionId,
  );
  return others.length > 0
    ? { kind: 'other-active-connections-observed', count: others.length }
    : { kind: 'none-observed' };
}
