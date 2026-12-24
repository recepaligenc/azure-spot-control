import { isLedgerToken, type LedgerToken, type WriteAnswer } from '../org/ownership/ownership-ledger';
import { SafeAzureError } from './azure-error';
import { isOwnershipTagName } from './spot-org-gate';

/**
 * THE SEAM (design/MULTI-TENANT-DESIGN.md §13.13 AC1, OP-28): the Azure methods that write OWNERSHIP — the
 * `managedBy` / `spotOrg` tags on a VM, a disk or a public IP — require a `LedgerToken` and refuse to run without one.
 * A token is minted only by the write ledger (`org/ownership/ownership-ledger.ts`), so "every ownership write goes
 * through the ledger" is a property of the method signature and of this runtime check, not of every caller remembering.
 *
 * What this does NOT prove (§1.3): that the caller holds a token for THIS write's operation (a token for another
 * operation of the same process would pass). The only way to obtain a token outside the ledger is the test helper
 * (`org/ownership/__test-support__/test-ledger-token.ts`), which mints a real ledger token over an in-memory registry; no
 * production file may import it (pinned by `org/ownership/ownership-no-legacy-token.gate.spec.ts`).
 */

/** An ownership-writing Azure method was called without a ledger token. Nothing was read or written. */
export class LedgerTokenRequiredError extends Error {
  constructor(public readonly op: string) {
    super(`${op} writes ownership tags and requires a ledger token — none was given, nothing was written`);
    this.name = 'LedgerTokenRequiredError';
  }
}

export function assertLedgerToken(token: unknown, op: string): asserts token is LedgerToken {
  if (!isLedgerToken(token)) throw new LedgerTokenRequiredError(op);
}

/** True when any of `keys` is an ownership tag name, in any casing (Azure tag names are case-insensitive). */
export function touchesOwnershipKey(keys: Iterable<string>): boolean {
  for (const k of keys) if (isOwnershipTagName(k)) return true;
  return false;
}

/**
 * An ownership write was ANSWERED, and the answer is not `landed` — or it got no answer. Carries the ledger
 * classification (`rejected` | `unknown`) so the caller never has to re-derive it from a message (§13.4 step 3). The
 * answer is also already recorded in the ledger entry by the time this is thrown. `SafeAzureError`: the message is
 * safe to surface (no SDK or credential text).
 */
export class OwnershipWriteAnswerError extends SafeAzureError {
  constructor(message: string, public readonly answer: WriteAnswer, public readonly seq: number) {
    super(message);
    this.name = 'OwnershipWriteAnswerError';
  }
}
