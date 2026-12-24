/**
 * ONE canonical reading of a VM's priority, and ONE decision about whether the live box still matches the box we
 * recorded. Pure — no Azure, no database, no HTTP (§3.6), so the rule is testable without standing infrastructure.
 *
 * WHY THIS EXISTS, because the obvious version of the D10 change is wrong in a way that hides itself.
 * THREE vocabularies name the same two things, and all three meet here:
 *   1. the LIVE side, through the seam: `'spot' | 'regular'` — `provider-seam.ts:152`, written by the Azure
 *      adapter at `azure-power-control.ts:199`. This is the value the gates actually receive.
 *   2. the MIRROR at CREATE: `'spot' | 'on-demand'`, hyphenated — `mt-vms.service.ts:216`.
 *   3. the MIRROR after the worker's first pass: `'spot' | 'ondemand'`, unhyphenated — the reconcile worker
 *      rewrites the row from the live box at `mt-reconcile.service.ts:115`.
 * So the SAME on-demand box is spelled three ways depending on which side you read and when you read it, and a
 * direct `live !== mirrored` comparison evaluates `'regular' !== 'on-demand'` — refusing every on-demand box
 * while working perfectly for spot. The fix would look landed and silently fail in exactly the case it exists to
 * enable. Worse, a test written with the same literal on both sides passes for the wrong reason.
 *
 * (An earlier version of this comment said the live side produces `'ondemand'`. That is the INVENTORY path's
 * vocabulary — `priorityFromVm`, vm-tags.ts:97 — not the seam's, and the gates read the seam. Corrected against
 * the source rather than left standing: a guard resting on a wrong stated reason is how the next reader removes it.)
 * Every comparison of a priority therefore goes through here, and nothing compares the raw strings.
 *
 * WHAT THIS IS AND IS NOT A CHECK OF. It is a CONSISTENCY check — does the live box still have the type we
 * recorded — of the same family as the org-tag ownership and canonical-id binds beside it, and it defends the
 * same thing they do: a live box that is not the box our row describes. It is NOT an enforcement of "spot only".
 * The owner reversed that categorical rule at GATE-A on 2026-07-10 and answered D10 = ISLET on 2026-09-09.
 * The invariant that did NOT change, and that nothing here touches, is that the system never SUBSTITUTES an
 * on-demand box for a spot one.
 */

/** The two kinds a managed box can be. Deliberately NOT a string: the whole point is to stop spelling drift. */
export type PriorityKind = 'spot' | 'ondemand';

/**
 * Read a priority from either side of the boundary, tolerating each side's spelling — and returning `null` for
 * anything it does not recognise rather than guessing a kind.
 *
 * `null` matters: `priorityFromVm` (vm-tags.ts:97) collapses EVERYTHING that is not 'spot' into 'ondemand',
 * which is defensible for ARM — Azure omits `properties.priority` for a Regular VM — but it means an unknown or
 * corrupted value arrives as a DEFINITE kind. That was harmless while every on-demand box was refused anyway;
 * it stops being harmless the moment on-demand is allowed. Here, unknown stays unknown and the caller fails closed.
 */
export function readPriority(raw: string | undefined | null): PriorityKind | null {
  if (typeof raw !== 'string') return null;
  const v = raw.trim().toLowerCase().replace(/[\s_-]/g, '');
  if (v === 'spot') return 'spot';
  // 'regular' is Azure's own word for a non-spot VM; accepted so a raw ARM value cannot read as unknown.
  // 'regular' is the SEAM's word (provider-seam.ts:152) and therefore the one the gates actually see;
  // 'ondemand' is the reconciled mirror's and 'on-demand' the create saga's. All three are the same kind.
  if (v === 'ondemand' || v === 'regular') return 'ondemand';
  return null;
}

export type PriorityVerdict =
  | { ok: true; kind: PriorityKind }
  | { ok: false; reason: 'live-unreadable' | 'mirror-unreadable' | 'mismatch'; detail: string };

/**
 * Does the LIVE box still have the priority our MIRROR recorded?
 *
 * Fail-closed in every direction that is not a clean match:
 *  - an unreadable LIVE value refuses. It cannot be defaulted: "we could not tell" must never read as a type.
 *  - an ABSENT mirror value reads as 'spot'. Rows written before the priority field existed are all spot by
 *    construction — that era had no other kind — and the create path uses the same default
 *    (`spec.priority ?? 'spot'`, mt-vms.service.ts:216). Without this, every legacy box would start refusing:
 *    a regression introduced by a fix meant to remove one.
 *  - an unreadable but PRESENT mirror value refuses. Absent is a known era; garbage is not, and guessing at it
 *    would be inventing the very record the check is supposed to verify against.
 *  - a readable mismatch refuses, which is the new defence this change ADDS: a live box whose type no longer
 *    matches the row that claims to describe it.
 */
export function decidePriorityMatch(
  livePriority: string | undefined | null,
  mirroredPriority: string | undefined | null,
): PriorityVerdict {
  const live = readPriority(livePriority);
  if (live === null) {
    return { ok: false, reason: 'live-unreadable', detail: 'the live box reports no priority we recognise' };
  }
  const mirrorAbsent = mirroredPriority === undefined || mirroredPriority === null || mirroredPriority.trim() === '';
  const mirrored = mirrorAbsent ? 'spot' : readPriority(mirroredPriority);
  if (mirrored === null) {
    return { ok: false, reason: 'mirror-unreadable', detail: 'the recorded priority is not a value we recognise' };
  }
  if (live !== mirrored) {
    return { ok: false, reason: 'mismatch', detail: 'the live box is not the kind of box our record describes' };
  }
  return { ok: true, kind: live };
}

/**
 * The single sentence every gate shows when it refuses. It names the CONSISTENCY failure and deliberately does
 * NOT name the kinds involved: these messages cross a trust boundary to a caller who may not own the box, and
 * telling them whether the live box is spot or on-demand would answer a question they have not proved they may
 * ask. The reason code stays internal for the audit row and the logs.
 */
export const PRIORITY_REFUSAL_MESSAGE =
  'live VM does not match the mirrored record (server type) — refused';

/**
 * The kind a MIRRORED row is PRICED as (2026-09-19). Both cost paths used to write `priority === 'spot' ? 'spot' :
 * 'ondemand'`, so a row whose type was unreadable was quietly priced as on-demand — a number resting on a guess. The
 * rule is the one `decidePriorityMatch` already applies to a mirror: ABSENT is the spot era (rows written before the
 * field existed were all spot), and a PRESENT value we cannot read is null, which the callers turn into "rate
 * unknown" — shown as "—", never a figure.
 */
export function pricingKind(mirrored: string | undefined | null): PriorityKind | null {
  if (mirrored === undefined || mirrored === null || mirrored.trim() === '') return 'spot';
  return readPriority(mirrored);
}
