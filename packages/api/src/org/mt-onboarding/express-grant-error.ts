/**
 * What went wrong while granting, as a TYPE rather than as a sentence.
 *
 * WHY THIS EXISTS. The caller has to tell three things apart, and they send a customer to three different places:
 * Azure REFUSED (a decision they must act on — find an administrator who can), Azure was UNREACHABLE (retry), and
 * the write was never attempted because the owner has not consented to this run (an operator's business, not the
 * customer's). Getting that wrong is not cosmetic: telling somebody their permissions are fine when Azure said no
 * sends them to wait for an outage that is not happening.
 *
 * WHAT IT REPLACES, and why the replacement was necessary rather than tidy. That classification used to be done by
 * matching substrings of the error message. It worked only while the messages were written to suit it — and the
 * moment the adapter started producing real ones, two of them missed silently: `roleassignment` does not occur in
 * the phrase "role assignments", so a genuine permission refusal classified as an outage. The failure mode is the
 * worst available, because nothing throws and nothing logs; the customer is simply told the wrong thing.
 */

/** Which step of the grant produced this — the role we author, the assignment, or the network in between. */
export type ExpressGrantStage = 'role-definition' | 'role-assignment' | 'transport';

/** What KIND of failure it is. The one thing a caller must never have to infer from prose. */
export type ExpressGrantFailureKind =
  /** Azure answered, and the answer was no. Retrying changes nothing. */
  | 'refused'
  /** Azure did not answer. Nothing is known, and the state is whatever it was. */
  | 'unreachable'
  /** Azure asked us to slow down. Retryable, and it told us when. */
  | 'throttled';

export class ExpressGrantError extends Error {
  constructor(
    readonly kind: ExpressGrantFailureKind,
    readonly stage: ExpressGrantStage,
    message: string,
    readonly reason?: 'grant-identity-mismatch',
  ) {
    super(message);
    this.name = 'ExpressGrantError';
  }
}
