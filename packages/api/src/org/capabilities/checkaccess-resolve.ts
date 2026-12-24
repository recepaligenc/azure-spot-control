/**
 * PURE (§3.6) — resolve an Azure checkAccess response into a write-verification verdict, with the STRICT BIJECTION
 * codex round-1 F3 demands: a partial / duplicate / unknown / malformed response must NEVER be mistaken for a grant.
 * No I/O; the raw ARM call lives in the Azure seam (`AzureInventory.checkAccess`), this only judges its result.
 *
 * Verdict (design §15R F2/F3):
 *  - `allowed`      → the response is a COMPLETE bijection over the requested actions AND every decision is `Allowed`.
 *                     → the probe stamps `writeCheckAt` (granted).
 *  - `denied`       → a COMPLETE bijection AND at least one decision is `NotAllowed`.
 *                     → the probe stamps `writeCheckDenied` (denied, fail-closed).
 *  - `inconclusive` → EVERY other shape: missing action, duplicate, extra/unknown action, unknown decision string,
 *                     casing mismatch, empty. → the probe stamps NEITHER (fail-open → stays declared / provenAt).
 */
export type CheckAccessVerdict = 'allowed' | 'denied' | 'inconclusive';

/** One parsed checkAccess result row (already JSON-parsed by the seam; shapes vary, so fields are optional). */
export interface CheckAccessResult {
  actionId?: string;
  accessDecision?: string;
}

export function resolveCheckAccess(requestedActions: readonly string[], results: readonly CheckAccessResult[]): CheckAccessVerdict {
  // An empty request cannot prove anything.
  if (requestedActions.length === 0) return 'inconclusive';
  const wanted = new Set(requestedActions);
  if (wanted.size !== requestedActions.length) return 'inconclusive'; // duplicate REQUESTED action → caller bug, fail safe

  const seen = new Map<string, string>(); // actionId → decision, EXACT-match only
  for (const r of results) {
    const id = r.actionId;
    const decision = r.accessDecision;
    // reject any malformed row: missing id/decision, an unknown decision string, or an action we did not request
    if (typeof id !== 'string' || typeof decision !== 'string') return 'inconclusive';
    if (decision !== 'Allowed' && decision !== 'NotAllowed') return 'inconclusive'; // casing/unknown → inconclusive
    if (!wanted.has(id)) return 'inconclusive'; // extra/unknown action → inconclusive
    if (seen.has(id)) return 'inconclusive'; // duplicate result for the same action → inconclusive
    seen.set(id, decision);
  }
  // completeness: EXACTLY one result per requested action (no missing, no extra — extras already rejected above)
  if (seen.size !== wanted.size) return 'inconclusive';

  /**
   * A `NotAllowed` DENIES again — the interim downgrade was REMOVED 2026-07-27 (codex).
   *
   * That downgrade was a correct guard for a BROKEN probe: while the product still called
   * `Microsoft.Authorization/checkAccess`, its negatives were provably false (it answered NotAllowed to an action
   * the identity held), and honouring them would have marked working accounts `denied` — un-clearable by the
   * owner's retry token (§6a.2).
   *
   * The probe was then REPLACED by the effective-permissions endpoint, which discriminates correctly. At that
   * point the guard inverted from protection into the defect: `azure-inventory` produces a TRUSTED verdict, maps
   * it to `NotAllowed`, and this function was throwing it away as `inconclusive` — so a partial or unroled account
   * could never set `writeCheckDenied`, and a genuine refusal was silently discarded. A safety measure that
   * outlives the unsafe thing it guarded becomes the next bug.
   */
  // complete bijection: any NotAllowed → denied, else all Allowed → allowed
  for (const decision of seen.values()) {
    if (decision === 'NotAllowed') return 'denied';
  }
  return 'allowed';
}
