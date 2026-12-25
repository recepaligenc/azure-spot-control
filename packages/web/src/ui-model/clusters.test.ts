import type { CreateEventSourceRequestV1 } from '@idlezero/contracts';
import { describe, expect, it } from 'vitest';
import { AUTH_LOGIN_ORDER, AZURE_CONNECTION_ORDER, SP_WIZARD_STEPS, isSubsequenceOf , EVENT_SOURCE_KEYS, EVENT_SOURCE_LABELS, EVENT_SOURCE_DEPENDENCIES, respectsEventSourceDependencies } from './clusters';

// UI-CONSISTENCY canon (global §4.0, design/UI-CONSISTENCY.md §1): forms may render a
// SUBSET of a cluster but never REORDER it. These tests pin the contract; rendered
// accessible-order tests attach to the waves that change the forms (connection-A-2/A-4).
describe('azure-connection cluster canon (subsequence rule)', () => {
  it('the SP wizard step sequence, flattened, preserves the canon field order', () => {
    const flattened = SP_WIZARD_STEPS.flatMap((s) => [...s.fields]);
    expect(isSubsequenceOf(flattened, AZURE_CONNECTION_ORDER)).toBe(true);
    // the connect wizard renders the FULL cluster — subset would mean a silently dropped field
    expect(flattened).toEqual([...AZURE_CONNECTION_ORDER]);
  });

  it('every declared fix variant is a subsequence of the canon', () => {
    const variants: Record<string, string[]> = {
      'fix-ids': ['tenantId', 'clientId'],
      'fix-credential': ['credential'],
      'fix-scope': ['resourceGroup'],
      'fix-grant': ['grant'],
    };
    for (const fields of Object.values(variants)) {
      expect(isSubsequenceOf(fields, AZURE_CONNECTION_ORDER)).toBe(true);
    }
  });

  it('rejects a reorder even when the fields are a valid subset', () => {
    expect(isSubsequenceOf(['clientId', 'tenantId'], AZURE_CONNECTION_ORDER)).toBe(false);
    expect(isSubsequenceOf(['resourceGroup', 'credential'], AZURE_CONNECTION_ORDER)).toBe(false);
  });

  it('rejects a field the cluster does not know', () => {
    expect(isSubsequenceOf(['accountName', 'accessTier'], AZURE_CONNECTION_ORDER)).toBe(false);
  });
});

// auth-login cluster canon (divergence-debt item 3, resolved with the §4.8 typed-input wave).
describe('auth-login cluster canon', () => {
  it('login and register variants preserve the canon order (username → password)', () => {
    expect(isSubsequenceOf(['username', 'password'], AUTH_LOGIN_ORDER)).toBe(true);
    expect(isSubsequenceOf(['password', 'username'], AUTH_LOGIN_ORDER)).toBe(false);
  });
});

describe('event-source — a key set and dependencies, NOT a prescribed order (B1-invariant)', () => {
  /**
   * The first version of this exported one ordered array and called it alternative-invariant. It was not: the
   * right B1 test is "would any reasonable winning concept have to UNDO this?", and a fixed order fails it — a
   * provider-first flow filters the account list, an account-first flow derives the provider, a wizard splits
   * authentication from pinning. What survives is the key set and the dependency partial order.
   */
  it('covers exactly the wire request, so a new field cannot appear on one side only', () => {
    /**
     * WHERE THIS GATE LIVES: `tsc`, not this runner. Vitest transpiles without type-checking, so the
     * `Record<keyof …>` below cannot fail here — a mutation adding a contract field left this file green and
     * broke `yarn build` (which runs `tsc --noEmit` for this package; verified, 1 error). The runtime half
     * catches a key set that DROPS a field; the TYPE catches a contract that GAINS one.
     */
    const wire: Record<keyof CreateEventSourceRequestV1, true> = {
      accountId: true, authMode: true, expectedSubscriptionName: true, expectedSubscriptionNames: true,
    };
    expect([...EVENT_SOURCE_KEYS].sort()).toEqual(Object.keys(wire).sort());
  });

  it('every key has a label and a dependency entry — an omission would be a silent default', () => {
    for (const k of EVENT_SOURCE_KEYS) {
      expect(EVENT_SOURCE_LABELS[k]?.trim().length).toBeGreaterThan(0);
      expect(EVENT_SOURCE_DEPENDENCIES[k]).toBeDefined();
    }
  });

  it('ACCEPTS the orders different concepts would legitimately choose', () => {
    // The whole point: more than one arrangement is valid, so the canon must not pick between them.
    expect(respectsEventSourceDependencies(['accountId', 'authMode', 'expectedSubscriptionName', 'expectedSubscriptionNames'])).toBe(true);
    expect(respectsEventSourceDependencies(['accountId', 'authMode'])).toBe(true); // a subset
    expect(respectsEventSourceDependencies([])).toBe(true);
  });

  it('…and REFUSES only what the dependencies actually forbid', () => {
    // Asking for the auth mode before the provider that constrains it, or pinning a name before there is
    // anything to pin it to. These are real impossibilities, not layout preferences.
    expect(respectsEventSourceDependencies(['authMode', 'accountId'])).toBe(false);
    expect(respectsEventSourceDependencies(['accountId', 'expectedSubscriptionName'])).toBe(false);
    expect(respectsEventSourceDependencies(['nonsense'])).toBe(false);
  });

  it('the dependency graph is ACYCLIC — a cycle would forbid every order, silently', () => {
    // A partial order that admits nothing is indistinguishable from a broken screen.
    expect(respectsEventSourceDependencies([...EVENT_SOURCE_KEYS])).toBe(true);
  });
});
