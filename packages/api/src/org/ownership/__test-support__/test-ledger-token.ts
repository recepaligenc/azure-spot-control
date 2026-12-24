/**
 * TEST SUPPORT (not production code; no production file may import from a `__test-support__` directory — pinned by
 * `ownership-no-legacy-token.gate.spec.ts`).
 *
 * `testOnlyLedgerToken()` is the ONLY way a spec outside the ledger obtains a `LedgerToken` for an ownership-writing Azure
 * method. It is a REAL ledger token (minted by `ledgerToken`) over the in-memory fake registry, so a write made with it
 * goes through the same intent → deadline → hand-off → answer → verified steps as in production, recorded in memory.
 * Its clocks never run out, so a spec is never refused by the issue deadline. Each call returns a token over its OWN fresh
 * registry; use `testOnlyLedger()` to read what the write recorded.
 */
import { ledgerToken, type LedgerClocks, type LedgerToken } from '../ownership-ledger';
import { fakeLedgerRegistry, type FakeRegistry } from './ledger-fake-registry';

export function testOnlyLedger(): { token: LedgerToken; registry: FakeRegistry } {
  const registry = fakeLedgerRegistry();
  const clocks: LedgerClocks = { wallNow: () => registry.now.value.getTime(), monoNow: () => 0 };
  return { token: ledgerToken(registry.repo, registry.session, clocks), registry };
}

export function testOnlyLedgerToken(): LedgerToken {
  return testOnlyLedger().token;
}
