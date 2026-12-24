/**
 * GATE-D operationalized for LIVE tag writes (design Decision B, codex MAJOR 3). A schedule/tag write is a LIVE
 * cloud mutation, so the SDK call sits behind an explicit RUNTIME guard checked BEFORE any `beginUpdate*`/tag SDK
 * call. The guard is the env flag `ALLOW_LIVE_TAG_WRITES`, **default OFF** — exactly like the project's existing
 * `gated-live.ts` throwing stubs, but as a flag the owner flips out-of-band for a real run (GATE-D), so the mocked
 * build is FULLY testable (the route + validation + audit run; only the SDK write is gated).
 *
 * Why a thrown error, not a silent no-op: a build behind GATE-B must never silently appear to have written a live
 * tag. With the gate OFF the call FAILS LOUDLY with the typed error below, and a test asserts ZERO SDK tag calls
 * fired while the surrounding route/validation/audit still ran.
 */

/** The typed GATE-D error a gated live tag write throws when `ALLOW_LIVE_TAG_WRITES` is not enabled. */
export class LiveTagWriteGatedError extends Error {
  constructor(op: string) {
    super(
      `GATE-D: "${op}" writes a LIVE cloud tag and is owner-run only — set ALLOW_LIVE_TAG_WRITES=true to enable ` +
        `it against your cloud after sign-off. It is OFF by default so a mocked build never performs a live write.`,
    );
    this.name = 'LiveTagWriteGatedError';
  }
}

/** True only when the owner has explicitly enabled live tag writes (default OFF — any value but 'true' is off). */
export function liveTagWritesAllowed(): boolean {
  return process.env.ALLOW_LIVE_TAG_WRITES === 'true';
}

/**
 * The GATE-D checkpoint: call this IMMEDIATELY BEFORE the live SDK tag write. Throws `LiveTagWriteGatedError` unless
 * the owner has flipped the flag — so with the gate OFF, ZERO SDK tag calls can fire (the test's invariant), while
 * everything up to this point (re-read, merge, 50-tag check, audit by the caller) still runs.
 */
export function assertLiveTagWriteAllowed(op: string): void {
  if (!liveTagWritesAllowed()) throw new LiveTagWriteGatedError(op);
}
