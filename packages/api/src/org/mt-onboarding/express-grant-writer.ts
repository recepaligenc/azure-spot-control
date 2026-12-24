import { createHash } from 'node:crypto';

/**
 * PURE (§3.6) — the decisions the grant writer makes, separated from the ARM calls that carry them out.
 *
 * The mechanics the design asked for (X4) are all judgement, not I/O: which GUID an assignment gets, whether an
 * "already exists" answer is success or failure, and how long to wait when Azure throttles. Keeping them here
 * means each can be tested exhaustively instead of observed once through a live call that this workspace cannot
 * make anyway.
 */

/**
 * The assignment's GUID, derived from what it IS rather than minted fresh.
 *
 * A random GUID makes a retry create a SECOND assignment granting the same access — indistinguishable from the
 * first, and neither obviously safe to remove. Deriving it from (scope, principal, role) makes the retry write
 * the same name, so Azure answers "already exists" and the operation is naturally idempotent. That answer is then
 * a SUCCESS, not an error: it means the state we wanted is the state that holds.
 *
 * Formatted as a real GUID because ARM requires one; the bytes are a digest, so the same three inputs always
 * produce the same name and different inputs effectively never collide.
 */
export function assignmentIdFor(scope: string, principalId: string, roleDefinitionId: string): string {
  /**
   * CANONICALISED before hashing, because `grantMatches` compares case-insensitively and these two rules have to
   * agree. Azure does not preserve GUID casing across surfaces, so the same grant arriving with different casing
   * would otherwise derive a DIFFERENT assignment id — and the retry that was meant to be idempotent would write
   * a second assignment granting the same access (independent review, 2026-09-10).
   */
  const key = [scope, principalId, roleDefinitionId].map((p) => p.trim().toLowerCase()).join(' ');
  const h = createHash('sha256').update(key).digest('hex');
  return [h.slice(0, 8), h.slice(8, 12), h.slice(12, 16), h.slice(16, 20), h.slice(20, 32)].join('-');
}

export type GrantVerdict =
  /** The assignment exists and is ours. Whether we created it or found it is not a difference worth reporting. */
  | { ok: true; created: boolean }
  /** Azure asked us to slow down. `retryAfterMs` is what IT said, never a number we invented. */
  | { ok: false; kind: 'throttled'; retryAfterMs: number }
  /** The signer cannot write assignments here. A second administrator is needed — not a retry. */
  | { ok: false; kind: 'forbidden' }
  /** Something else. Retryable, but not by this function's decision. */
  | { ok: false; kind: 'failed'; status: number };

/**
 * What an ARM response to the assignment PUT means.
 *
 * `RoleAssignmentExists` is the case worth naming. Azure returns 409 with that code when the assignment we asked
 * for is already there — which is exactly what our own retry produces, and exactly what a customer who ran the
 * wizard twice produces. Treating it as an error would turn a correct, idempotent outcome into a failure the
 * operator is asked to investigate.
 */
export function readGrantResponse(status: number, body: unknown, retryAfterHeader: string | null): GrantVerdict {
  // 201 is a creation; 200 is ARM answering that it updated one that was already there. Reporting both as
  // `created` overstates what happened in an evidence record somebody may later rely on.
  if (status === 201) return { ok: true, created: true };
  if (status === 200) return { ok: true, created: false };

  if (status === 409) {
    const code = (body as { error?: { code?: string } } | null)?.error?.code;
    if (code === 'RoleAssignmentExists') return { ok: true, created: false };
    return { ok: false, kind: 'failed', status };
  }

  if (status === 429 || status === 503) {
    return { ok: false, kind: 'throttled', retryAfterMs: retryAfterMs(retryAfterHeader) };
  }

  // 401 is an expired authorisation and 403 is a signer without the right; both mean "not by retrying", and the
  // caller tells them apart by the status it already has.
  if (status === 401 || status === 403) return { ok: false, kind: 'forbidden' };

  return { ok: false, kind: 'failed', status };
}

/** How long Azure asked us to wait, bounded so a hostile or broken header cannot park a request indefinitely. */
export function retryAfterMs(header: string | null): number {
  const DEFAULT = 5_000;
  const MAX = 60_000;
  if (!header) return DEFAULT;
  const seconds = Number(header.trim());
  // A non-numeric header (Azure may send an HTTP-date) is not parsed further: the default is safe and the
  // alternative is date arithmetic on a value we do not control.
  if (!Number.isFinite(seconds) || seconds <= 0) return DEFAULT;
  return Math.min(seconds * 1000, MAX);
}

/**
 * Is the assignment we can SEE the one we meant to make?
 *
 * The design asks for a GET after the write, and this is what that GET is for. A PUT that returns success is
 * Azure accepting the request; reading it back is the difference between "we asked" and "it is so". The check is
 * on all three coordinates because a partial match is the dangerous shape: a right principal at a wider scope, or
 * a right scope with a different role, both look like success from one field.
 */
export function grantMatches(
  observed: { scope?: string; principalId?: string; roleDefinitionId?: string } | null,
  intended: { scope: string; principalId: string; roleDefinitionId: string },
): boolean {
  if (!observed) return false;
  // Case-insensitive because Azure does not preserve GUID casing across surfaces — the same lesson the ingest
  // subscription check learned against live Azure on 2026-08-09.
  const same = (a?: string, b?: string) => !!a && !!b && a.trim().toLowerCase() === b.trim().toLowerCase();
  return same(observed.scope, intended.scope)
    && same(observed.principalId, intended.principalId)
    && (same(observed.roleDefinitionId, intended.roleDefinitionId)
      || equivalentRoleDefinition(observed.roleDefinitionId, intended.roleDefinitionId, intended.scope));
}

/**
 * ARM returns the subscription address even when a custom role was looked up through its RG.
 * Only those two addresses may alias. The assignment itself must still have the exact scope and
 * principal above. Keep this out of assignmentIdFor: its legacy input identifies existing grants.
 */
function equivalentRoleDefinition(observed: string | undefined, intended: string, scope: string): boolean {
  const guid = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
  const assignmentScope = new RegExp(`^/subscriptions/(${guid})(?:/resourceGroups/([^/?#]+))?$`, 'i').exec(scope.trim());
  const rolePath = new RegExp(`^/subscriptions/(${guid})(?:/resourceGroups/([^/?#]+))?/providers/Microsoft\\.Authorization/roleDefinitions/(${guid})$`, 'i');
  const left = typeof observed === 'string' ? rolePath.exec(observed.trim()) : null;
  const right = rolePath.exec(intended.trim());
  if (!assignmentScope || !left || !right) return false;
  const normalized = (value: string | undefined) => value?.toLowerCase();
  return normalized(left[1]) === normalized(assignmentScope[1])
    && normalized(right[1]) === normalized(assignmentScope[1])
    && normalized(left[3]) === normalized(right[3])
    && (!left[2] || normalized(left[2]) === normalized(assignmentScope[2]))
    && (!right[2] || normalized(right[2]) === normalized(assignmentScope[2]));
}
