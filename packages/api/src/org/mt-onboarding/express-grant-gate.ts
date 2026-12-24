/**
 * The gate on WRITING a role into a customer's Azure — the express route's mirror of the live-VM-create gate.
 *
 * WHY IT NEEDS ONE AT ALL, since it spends no money. The project's hard stop covers two classes, not one: real
 * charges AND genuinely irreversible or outward-facing actions. This is the second. A role definition and a role
 * assignment are permanent objects in somebody else's directory, created under our name and visible to their
 * administrators — and they are not ours to remove afterwards. "It costs nothing" is true and beside the point.
 *
 * WHY IT IS SEPARATE FROM `ALLOW_LIVE_VM_CREATE` rather than reusing it. The two authorise different things, and
 * a run that legitimately needs one has no business silently getting the other: an approval to create a test VM
 * is not an approval to alter a customer's authorization state. Folding them into one flag would make the wider
 * of the two the real permission, which is how a gate quietly stops being a gate.
 *
 * WHY PER RUN, never committed. Same reason the create gate gives: consent recorded once is not consent to an act
 * performed later, so there is deliberately no "remember this" mode and no compose default.
 *
 * WHAT STAYS TESTABLE WITH IT OFF, which is the whole point of putting the checkpoint immediately before dispatch:
 * the role definition we author, the assignment id we derive, how we read every ARM answer, and what we write down
 * afterwards — all of it runs and is asserted. Only the two PUTs are refused.
 */

/** Thrown when a live role grant is attempted without the owner's per-run consent. */
export class ExpressGrantGatedError extends Error {
  constructor(op: string) {
    super(
      `GATE-D: "${op}" WRITES INTO A CUSTOMER'S AZURE — it creates a role definition and a role assignment in `
      + `their directory, under our name, and we cannot remove them afterwards. It is owner-run only: set `
      + `ALLOW_LIVE_ROLE_GRANT=true for THIS run after a sign-off. Default OFF so nothing can alter somebody `
      + `else's authorization state by accident.`,
    );
    this.name = 'ExpressGrantGatedError';
  }
}

/** True only when the owner has explicitly enabled live role grants for this run (any value but 'true' is off). */
export function expressGrantAllowed(): boolean {
  return process.env.ALLOW_LIVE_ROLE_GRANT === 'true';
}

/** The checkpoint: call IMMEDIATELY BEFORE the ARM write, so everything up to it still runs and stays testable. */
export function assertExpressGrantAllowed(op: string): void {
  if (!expressGrantAllowed()) throw new ExpressGrantGatedError(op);
}
