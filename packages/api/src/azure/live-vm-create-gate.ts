/**
 * GATE-D for LIVE VM CREATION — the money gate (CLAUDE.md R5/R6, wired 2026-07-27).
 *
 * Creating a spot VM is the one operation in this product that starts a METER. `ALLOW_LIVE_TAG_WRITES` already
 * guards live tag writes, and R5 named this flag as its mirror — but until now the rule existed only in prose:
 * nothing in the code prevented a create-touching test from running, and "no live-create path exists yet" was the
 * only reason there was no exposure. A rule whose enforcement depends on a path not existing stops being a rule the
 * moment someone builds the path.
 *
 * WHY IT IS BILLED DIFFERENTLY FROM EVERY OTHER GATE, and why that changes the design: a live tag write is a
 * one-off mutation you can undo. A created VM keeps costing money after the test ends — and it keeps costing money
 * even DEALLOCATED, because its disk and its public IP bill regardless of power state (DOMAIN §3). So the failure
 * mode is not "a wrong write happened" but "a charge is still accruing and nobody noticed".
 *
 * WHY CONSENT IS PER RUN, not standing (owner rule): an approval recorded weeks ago is not consent to a charge
 * incurred today. The flag is therefore something the owner sets for a run, never something committed to a file or
 * baked into a compose default — and the gate below deliberately has no "remember this" mode.
 */

/** Thrown when a live VM create is attempted without the owner's per-run consent. */
export class LiveVmCreateGatedError extends Error {
  constructor(op: string) {
    super(
      `GATE-D: "${op}" CREATES A REAL VM and starts billing (compute + disk + public IP + network — a deallocated ` +
        `VM is NOT free). It is owner-run only: set ALLOW_LIVE_VM_CREATE=true for THIS run after a costed sign-off. ` +
        `Default OFF so no test can spend money by accident.`,
    );
    this.name = 'LiveVmCreateGatedError';
  }
}

/** True only when the owner has explicitly enabled live VM creation for this run (any value but 'true' is off). */
export function liveVmCreateAllowed(): boolean {
  return process.env.ALLOW_LIVE_VM_CREATE === 'true';
}

/**
 * The LAST-LINE checkpoint: call IMMEDIATELY BEFORE the SDK create. Throws unless the owner enabled it for this run.
 *
 * On its own this does NOT keep a create free of charges, and this comment used to claim it did: the create-box
 * provisioner builds the network card, NSG and a static public IP (which bills from creation) BEFORE it reaches the
 * VM call, so with consent off those were made, then refused here, then deleted. The guarantee now comes from the
 * provisioner asking the same question FIRST — `MtVmProvisioner.liveEnabled()` requires this flag too, and refuses
 * before any Azure write (test-box readiness BOX-GATE-01, 2026-10-07). This assert remains for every other caller,
 * including one nobody has written yet.
 */
export function assertLiveVmCreateAllowed(op: string): void {
  if (!liveVmCreateAllowed()) throw new LiveVmCreateGatedError(op);
}

/**
 * For a TEST that would create a real VM: is it permitted to run?
 *
 * Returns a reason when it is not, because R5 requires such a test to SKIP **with a disclosed reason** rather than
 * pass quietly. A silently-skipped billable test is the worst outcome available: the suite reads green, and the
 * reader concludes the create path was exercised when nothing touched it.
 */
export function liveVmCreateTestGate(): { allowed: true } | { allowed: false; reason: string } {
  if (liveVmCreateAllowed()) return { allowed: true };
  return {
    allowed: false,
    reason:
      'SKIPPED: creating a real VM costs money (compute + disk + public IP + network; a deallocated VM still bills ' +
      'for its disk and public IP). Needs a costed per-run sign-off — set ALLOW_LIVE_VM_CREATE=true for that run.',
  };
}
