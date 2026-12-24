/**
 * PURE domain — AWS caller attribution (design §3.2 codex F4). A state-change event carries NO caller; the WHO is
 * resolved from a correlated `AWS API Call via CloudTrail` event's `userIdentity`. The existing
 * `NormalizedProviderEvent` has no `callerKind` field (that is the un-landed v2 generalization), so the AWS adapter
 * carries the resolved caller in the standard `callerAppId` slot using these stable MARKERS, and the AWS lifecycle
 * classifier maps the marker → the canonical `CallerKind`. This mirrors how the Azure pipeline carries the
 * Activity-Log caller app id in `callerAppId` and resolves it downstream — one mechanism, no new contract field.
 *
 * FAIL-CLOSED: an absent CloudTrail correlation leaves `callerAppId=null` → `awsCallerKind(null)` is `unknown`,
 * and the classifier degrades a plain stop to `unknown-platform-deallocate` — NEVER guessed as externally-stopped.
 */
import type { CallerKind } from '../../mt-events/event-classify';

/** The marker stamped in `callerAppId` when a CloudTrail event attributes the action to OUR assumed-role session. */
export const AWS_CALLER_TOOL = 'aws:tool-sp';
/** The marker stamped when a CloudTrail event attributes the action to a NON-tool (customer) principal. */
export const AWS_CALLER_CUSTOMER = 'aws:customer';

/** Map an AWS caller marker (carried in `callerAppId`) → the canonical `CallerKind`. Absent/unknown → unknown. */
export function awsCallerKind(callerAppId: string | null | undefined): CallerKind {
  if (callerAppId === AWS_CALLER_TOOL) return 'tool-sp';
  if (callerAppId === AWS_CALLER_CUSTOMER) return 'customer';
  return 'unknown'; // fail-closed: no CloudTrail correlation → unattributed, never guessed
}

/** A safe string read — only a real string. */
function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

/** A safe object read — only a real, non-array object. */
function obj(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

/**
 * The two AWS ARN shapes that carry OUR role identity, anchored on the role-NAME segment (not arbitrary substring):
 *  - the assumed-role session principal: `arn:aws:sts::<acct>:assumed-role/<role-name>/<session-name>`
 *  - the session issuer (the role itself):  `arn:aws:iam::<acct>:role/<role-name>`
 * The role name is bounded to `/` so a customer principal whose name merely CONTAINS the marker (e.g. a user named
 * `spot-gatekeeper-evil`) is NOT misclassified as the tool (codex MEDIUM — non-secret marker, no substring trust).
 */
function arnRoleName(arn: string): string | null {
  // assumed-role session principal: EXACTLY `…:assumed-role/<role-name>/<session-name>` — anchored after the
  // session so a spoofed extra segment (`…/<role>/<session>/extra`) does NOT match (codex LOW — grammar tightening).
  const assumed = /^arn:aws:sts::\d{12}:assumed-role\/([^/]+)\/[^/]+$/.exec(arn);
  if (assumed) return assumed[1];
  // the role issuer itself: `…:role/<optional/path/>/<role-name>` — the role name is the LAST path segment.
  const role = /^arn:aws:iam::\d{12}:role\/(?:.+\/)?([^/]+)$/.exec(arn);
  return role ? role[1] : null;
}

/**
 * Resolve a CloudTrail `userIdentity` to a caller MARKER (design §3.2). Our assumed-role SESSION (its principal/issuer
 * ARN's ROLE-NAME segment EQUALS `toolRoleMarker`) → the tool marker; any other identified principal → the customer
 * marker; an absent/unidentified principal → null (unattributed). The match is the EXACT role-name segment of a
 * well-formed AWS role/assumed-role ARN — never substring containment, so a crafted principal name cannot forge tool-sp.
 *
 * FAIL-CLOSED when we CANNOT recognize our own session: if `toolRoleMarker` is null (the onboarding role name is not
 * configured), we cannot distinguish OUR stop from a customer stop, so attribution is UNKNOWN (null) — NEVER blindly
 * `customer`. Returning `customer` here would let the classifier emit a FALSE `externally-stopped` for a stop that
 * was in fact ours (codex MEDIUM). Unknown degrades to `unknown-platform-deallocate` (needs-review), the safe default.
 */
export function callerMarkerFromCloudTrail(
  detail: Record<string, unknown>,
  toolRoleMarker: string | null,
): string | null {
  // Without the tool marker we cannot tell our own session from a customer's → unattributed (never a false customer).
  if (!toolRoleMarker) return null;
  const userIdentity = obj(detail.userIdentity);
  const arn = str(userIdentity.arn);
  const sessionContext = obj(userIdentity.sessionContext);
  const sessionIssuer = obj(sessionContext.sessionIssuer);
  const issuerArn = str(sessionIssuer.arn);
  if (!arn && !issuerArn) return null; // unidentified → unattributed (fail-closed)
  if (arnRoleName(arn) === toolRoleMarker || arnRoleName(issuerArn) === toolRoleMarker) {
    return AWS_CALLER_TOOL;
  }
  return AWS_CALLER_CUSTOMER;
}
