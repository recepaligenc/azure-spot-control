import { generationOf, namesFor } from './ownership-names';
import { isBlankTagValue, managedByApp, markedGeneration, tagHoldsExactly, tagValues } from './spot-org-gate';

/**
 * WHAT THE APP CREATED — the owner's rule "nothing the app did not create may be deleted" (owner, 2026-10-07; plan
 * LIFE-1 Part P, design/BOX-LIFECYCLE-PLAN.md).
 *
 * The isolation tags cannot answer it: adoption stamps `managedBy` + `spotOrg` onto VMs, disks and public IPs the app
 * never made (spot-org-gate.ts `orgClaimTags`, azure-disk.service.ts `stampOrgOnVmDisks`, azure-network.service.ts
 * `stampOrgOnPublicIp`). So a resource counts as created by the app only if it carries a CREATION MARKER, written in
 * the same call that created it and never by any other code:
 *  (a) `spotCreatedBy = <org nonce>` — every app creation from 2026-10-07 on;
 *  (b) `spotCreateId` with this org's `spotOrg` — the create-box path's provenance tag, which adoption never writes
 *      (it predates (a), so boxes made by the wizard before (a) are still provable).
 * Both also require `managedBy`, which every app creation writes. A resource that was REUSED by a creation path (an
 * upsert that found one) never receives a marker.
 *
 * The names are those of the connection's generation (ownership-names.ts; `spot…` above is generation 1). A resource
 * whose marks are of another generation than the code, or of both, is not proven.
 *
 * Boundary, stated: tags in the owner's own subscription can be edited by hand in the Azure portal. A person who writes
 * the marker there can make the app treat a resource as its own; the app cannot prevent that.
 */

/** The marker a creation call adds to the resource it creates. Never spread onto a resource that already existed. */
export function creationMarkerTags(orgNonce: string | undefined): Record<string, string> {
  return orgNonce ? { [namesFor(orgNonce).createdBy]: orgNonce } : {}; // a malformed code throws
}

export type CreationProof = { createdByApp: true } | { createdByApp: false; reason: string };

/**
 * Does this resource carry proof that the app created it for THIS org? `expectedCreateId`, when given, also binds a
 * create-box marker to one box (a NIC made for box A is not box B's).
 */
export function provenCreatedByApp(
  tags: Record<string, string> | undefined | null,
  orgNonce: string | undefined,
  expectedCreateId?: string,
): CreationProof {
  const t = tags ?? {};
  const generation = generationOf(orgNonce);
  if (!orgNonce || generation === null) return { createdByApp: false, reason: 'no organization to prove it against' };
  if (!managedByApp(t)) return { createdByApp: false, reason: 'not created by the app' };
  if (markedGeneration(t) !== generation) return { createdByApp: false, reason: 'not created by the app (conflicting ownership or creation claims)' };
  const names = namesFor(orgNonce);
  // A resource with ANY competing claim is not provably ours, WHICHEVER marker below it also carries — decided once,
  // before either marker is considered (code review 2026-10-23 OCT-R1-01: the markers are alternatives, so refusing a
  // conflict inside one branch let the other branch prove it): another organization under any spelling of `spotOrg` or
  // `spotCreatedBy`, or a create id that two spellings disagree on or that is not a string.
  if ([names.owner, names.createdBy].some((k) => tagValues(t, k).some((v) => !isBlankTagValue(v) && v !== orgNonce))) {
    return { createdByApp: false, reason: 'not created by the app (conflicting ownership or creation claims)' };
  }
  // the create-box marker counts only as a non-blank STRING under its canonical spelling (OCT-R1-02: a blank or numeric
  // id passed a truthiness test); any other non-blank value under any spelling is a second, disagreeing marker
  const rawId = t[names.createId];
  const createId = typeof rawId === 'string' && rawId.trim() !== '' ? rawId : undefined;
  if (tagValues(t, names.createId).some((v) => !isBlankTagValue(v) && v !== createId)) {
    return { createdByApp: false, reason: 'not created by the app (conflicting creation markers)' };
  }
  // a resource made by ANOTHER box's create never counts for this one, whichever marker it also carries (W23-03)
  if (expectedCreateId !== undefined && createId !== undefined && createId !== expectedCreateId) {
    return { createdByApp: false, reason: 'created by the app for a different box' };
  }
  if (tagHoldsExactly(t, names.createdBy, orgNonce)) return { createdByApp: true };
  if (createId !== undefined && tagHoldsExactly(t, names.owner, orgNonce)) return { createdByApp: true };
  return { createdByApp: false, reason: 'not created by the app (no creation marker)' };
}

/**
 * A DATA disk the app created for this org, inside the account's granted scope — the ONE rule a box delete applies to
 * decide delete-or-keep, and the rule the delete dialog uses to group the disks before the person chooses (LIFE-1 W6).
 * No create-id binding: a kept disk re-used by a box carries the create id of the box it came from.
 */
export function isAppDataDisk(
  tags: Record<string, string> | undefined | null,
  id: string,
  orgNonce: string | undefined,
  scope: { subscriptionId: string; rg: string },
): boolean {
  const m = /^\/subscriptions\/([^/]+)\/resourceGroups\/([^/]+)\//i.exec(id);
  const inScope = !!m && m[1].toLowerCase() === scope.subscriptionId.toLowerCase() && m[2].toLowerCase() === scope.rg.toLowerCase();
  return inScope && provenCreatedByApp(tags, orgNonce).createdByApp;
}

/** The sentence the API and UI use when the app refuses to delete something it cannot prove it created. */
export const NOT_CREATED_BY_APP = 'not created by the app — it was left in place; delete it in Azure if you want it gone';
