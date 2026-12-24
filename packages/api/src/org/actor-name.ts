/**
 * Resolving an audit row's stored ACTOR to something a person can read.
 *
 * This lived inside `mt-saas-feed.module.ts` while the org activity feed was its only consumer. The per-VM
 * timeline (`mt-vms.service.audit`) became the second on 2026-09-19, and a pure rule with two consumers does not
 * belong inside a Nest module file: importing that module to reach one function drags its controller, decorators
 * and providers into the importer's graph, and the two readers would drift apart the first time either was
 * corrected (§1.4, §3.6 — one source of truth, behind a small named seam).
 */

/**
 * The user id an audit row's stored actor refers to, or the stored value itself when it names no user.
 *
 * Writers store a user in TWO forms: most write the bare id (`u3f9c…`), the budget and adopt routes write `user:<id>`.
 * Rows of both shapes are already in every org's log, so the reader accepts both rather than the writers being
 * changed — changing them would leave the older rows unresolved. Anything else (`system:reconcile`,
 * `activator:<account>`) is looked up as-is and, finding no user, is shown as recorded.
 */
export function actorLookupId(stored: string): string {
  return stored.startsWith('user:') ? stored.slice('user:'.length) : stored;
}
