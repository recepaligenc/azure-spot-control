/**
 * UI-CONSISTENCY canon — shared ordered field constants (global §4.0, design/UI-CONSISTENCY.md).
 * Forms DERIVE their field/step order from these; the contract is the SUBSEQUENCE rule: a
 * variant may render a SUBSET of a cluster, but never reorder the fields it renders. This is
 * presentation order, so it lives in the web app's ui-model — NOT in @idlezero/contracts.
 */

export interface ClusterField {
  readonly id: string;
  /** Canonical label — cites docs/DOMAIN.md §5 ubiquitous language, single source for copy. */
  readonly label: string;
}

/** azure-connection cluster: the ONE order every connect/fix form follows. */
export const AZURE_CONNECTION_FIELDS: readonly ClusterField[] = [
  { id: 'accountName', label: 'Account name' },
  { id: 'subscriptionId', label: 'Subscription ID' },
  { id: 'tenantId', label: 'Tenant id — “Directory (tenant) ID”' },
  { id: 'clientId', label: 'Client id — “Application (client) ID”' },
  { id: 'credential', label: 'Credential' },
  { id: 'resourceGroup', label: 'Resource group' },
  { id: 'grant', label: 'Grant & register' },
] as const;

export const AZURE_CONNECTION_ORDER: readonly string[] = AZURE_CONNECTION_FIELDS.map((f) => f.id);

/**
 * The SP wizard variant: one field per step, tenantId+clientId share a step (a DECLARED
 * split — first-class per the canon, not a violation). Flattened, the field sequence must
 * remain a subsequence of AZURE_CONNECTION_ORDER (kept test: clusters.test.ts).
 */
export const SP_WIZARD_STEPS: readonly { readonly label: string; readonly fields: readonly string[] }[] = [
  { label: 'Account name', fields: ['accountName'] },
  { label: 'Subscription ID', fields: ['subscriptionId'] },
  { label: 'Tenant + Client id', fields: ['tenantId', 'clientId'] },
  { label: 'Credential', fields: ['credential'] },
  { label: 'Resource group', fields: ['resourceGroup'] },
  { label: 'Grant & register', fields: ['grant'] },
] as const;

/** auth-login cluster: the ONE order every auth form follows (canon §1 row 2; extracted with
 *  the first wave to touch Login/Register — divergence-debt item 3). */
export const AUTH_LOGIN_FIELDS: readonly ClusterField[] = [
  { id: 'username', label: 'Username' },
  { id: 'password', label: 'Password' },
] as const;
export const AUTH_LOGIN_ORDER: readonly string[] = AUTH_LOGIN_FIELDS.map((f) => f.id);

/** True when `seq` preserves the relative order of `canon` (subset allowed, reorder not). */
export function isSubsequenceOf(seq: readonly string[], canon: readonly string[]): boolean {
  let i = 0;
  for (const item of seq) {
    const at = canon.indexOf(item, i);
    if (at === -1) return false;
    i = at + 1;
  }
  return true;
}

/**
 * event-source — the KEY SET and the DEPENDENCIES, deliberately NOT a presentation order.
 *
 * The first version of this exported one ordered array and called it alternative-invariant. It was not: the right
 * B1 test is not "does this help every concept?" but "would any reasonable winning concept have to UNDO it?" — and
 * a fixed order fails that (review, 2026-08-31). A provider-first flow could filter the account list to compatible
 * accounts; an account-first flow could derive the provider and drop the question entirely; a wizard could split
 * authentication from subscription pinning. Each is a legitimate concept, and each wants a different sequence.
 * Prescribing one before the pick is a design decision wearing a neutral name.
 *
 * What IS invariant, and is all that lives here:
 *   • the KEY SET — every concept sends the same request, so a field added to the wire and not to a form is a
 *     defect whatever the layout;
 *   • the DEPENDENCIES — a value cannot be asked for, or validated, before the one it depends on is known. That is
 *     a partial order, not a sequence: it forbids some arrangements without choosing among the rest.
 * Presentation order is concept-local and belongs to the screen once the owner has picked one.
 *
 * `provider` IS NOT HERE — it left the request entirely (2026-08-31). It was a required create field accepted
 * from the caller and stored unchecked while the service read the account's Azure identity, so a source could
 * claim `aws` and be an Azure one. The first fix refused the impossible values and left the contract still
 * saying the client owned the field, which is incoherent with "derived"; the review said so. The server assigns
 * it now — from a constant today, from the account once the deferred `AccountDoc` v2 lands. No concept should
 * build a picker around a value the client does not supply.
 *
 * The labels cite `docs/DOMAIN.md` §12, which is where these words are defined — the canon's rule is that a
 * label names a domain concept rather than inventing a synonym for it.
 *
 * A NOTE ON LABELS, which live here and not in the shared contract: presentation copy varies by concept,
 * validation state and locale, so only the semantic field IDENTITY is cross-surface. This file is the web app's
 * own ui-model, which is the right side of that line.
 */
export const EVENT_SOURCE_KEYS = ['accountId', 'authMode', 'expectedSubscriptionName', 'expectedSubscriptionNames'] as const;

export type EventSourceKey = (typeof EVENT_SOURCE_KEYS)[number];

/** `field → what must be known first`. A partial order: it forbids arrangements, it does not pick one. */
export const EVENT_SOURCE_DEPENDENCIES: Readonly<Record<EventSourceKey, readonly EventSourceKey[]>> = {
  accountId: [],
  // Which auth modes are legal follows from the account's provider, which the SERVER derives — so the dependency
  // is on the account, not on a field the form asks for.
  authMode: ['accountId'],
  // Pinning a subscription name only means anything once there is something to pin it to.
  expectedSubscriptionName: ['accountId', 'authMode'],
  expectedSubscriptionNames: ['accountId', 'authMode'],
} as const;

/** Canonical labels — copy lives in ONE place even though the sequence does not. */
export const EVENT_SOURCE_LABELS: Readonly<Record<EventSourceKey, string>> = {
  accountId: 'Cloud account',
  authMode: 'Authentication',
  expectedSubscriptionName: 'Pin to a subscription name (optional)',
  expectedSubscriptionNames: 'Additional accepted subscription names (optional)',
} as const;

/**
 * Whether a concept's chosen order respects the dependencies — the check a screen calls, whatever layout it picks.
 *
 * IT ENFORCES NOTHING YET, and saying so matters: no concept exists to call it, so its existence is not
 * protection (review, 2026-08-31 — the same shape as a counter nobody reads). It becomes real when the picked
 * concept registers its order and is tested through this. Until then it is documentation with a signature.
 */
export function respectsEventSourceDependencies(order: readonly string[]): boolean {
  const seen = new Set<string>();
  for (const key of order) {
    const deps = EVENT_SOURCE_DEPENDENCIES[key as EventSourceKey];
    if (!deps) return false;
    if (deps.some((d) => !seen.has(d))) return false;
    seen.add(key);
  }
  return true;
}
