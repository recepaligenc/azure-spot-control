import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';

/**
 * PURE (§3.6) — what a shared Azure grant IS, and the one name every workspace must compute identically.
 *
 * WHY THIS EXISTS AT ALL. The owner decided on 2026-09-08 that two of our customers MAY connect the same Azure
 * subscription at once (`PAYLASIMLI`). With ONE automation service principal in the customer's tenant, that means
 * two workspaces cannot each own a role assignment at the same scope: Azure refuses a second assignment with the
 * same principal, role and scope. So they SHARE one, and the assignment's name has to be a function of the grant
 * rather than of whoever happened to deploy it — otherwise the second workspace's deployment fails with
 * `RoleAssignmentExists` and the shared model does not work at all.
 *
 * WHAT GOES INTO THE NAME, and each term is there because leaving it out was shown to break something (review,
 * 2026-09-08 R6-01):
 *   · `tenantId` and `scope` — the grant's location.
 *   · `principalObjectId` — the customer-tenant object id of our automation identity. WITHOUT it, a service
 *     principal that is deleted and recreated (a new object id, same application) collides with the old name,
 *     and an assignment's principal cannot be updated in place.
 *   · `roleDefinitionId` — WITHOUT it, replacing the role with a different definition collides the same way.
 * The attempt and the workspace are deliberately ABSENT. Including either would give each workspace its own name
 * for one grant, which is precisely the duplicate Azure refuses.
 *
 * AND THE NAME IS NOT THE PROOF. A deterministic name says which assignment a deployment converges on; it says
 * nothing about who was entitled to create it. That authority is established separately, by reading the
 * deployment's own operation record — the one artifact a customer cannot author.
 */

/** A scope this product will act at: a whole subscription, or one resource group inside it. */
export type GrantScope = `/subscriptions/${string}`;

/**
 * The grant's coordinates. Every field is part of the identity; none is decoration.
 */
export interface GrantCoordinates {
  readonly tenantId: string;
  readonly scope: string;
  /** The automation identity's object id IN THE CUSTOMER'S TENANT — not our application id, not our home-tenant SP. */
  readonly principalObjectId: string;
  /** The full ARM id of the role definition, so replacing the role produces a different grant rather than a clash. */
  readonly roleDefinitionId: string;
}

/**
 * An ASCII literal matched case-insensitively WITHOUT the regex `i` flag — and that distinction is the fix, not
 * pedantry (review R14-02, which I re-executed before accepting).
 *
 * With `i` AND `u` together, JavaScript applies UNICODE case folding, so `[A-Za-z]` matches the Kelvin sign `K`
 * (U+212A) and the long s `ſ` (U+017F). The structural segments of an ARM id are ASCII, so under `iu` the string
 * `/ſubscriptions/<guid>` parsed as a subscription scope — a spelling Azure never produced, canonicalised into
 * one we would then hash. Lowercasing first does not help: `'K'.toLowerCase()` is ASCII `k`.
 *
 * Explicit per-character classes carry the case-insensitivity that these segments genuinely need, and nothing
 * else. The `u` flag stays, because the NAME classes need Unicode categories; only `i` goes.
 */
function ci(literal: string): string {
  return [...literal].map((c) => (/[a-z]/i.test(c) ? `[${c.toUpperCase()}${c.toLowerCase()}]` : c.replace(/[.]/g, '\\.'))).join('');
}

/** An ARM subscription or resource-group scope, anchored so nothing may follow it. */
/**
 * `\p{Nd}`, NOT `\p{N}` (review R13-03, executed). `\p{N}` also admits OtherNumber and LetterNumber — `x²` and
 * `xⅣ` both passed — while Azure documents letters and DECIMAL DIGITS. A name Azure would refuse still hashes
 * here, to a different grant identity, which is the false-absence route again one category along.
 */
const RG_CHAR = '[\\p{L}\\p{Nd}_\\-.()]';
/**
 * A resource group as AZURE defines it, not as a Latin-1 range approximates it.
 *
 * My first version used `[A-Za-z0-9._()\\-À-ɏЀ-ӿ]`, and a review executed three counterexamples against it:
 * it ACCEPTED `prod.` (Azure forbids a trailing period) and `×` / `÷` (which sit inside À-ɏ and are not
 * letters at all), and REJECTED `中文` and `Δοκιμή`, which are perfectly valid. A hand-drawn character
 * range is a guess about somebody else's grammar; the Unicode categories are the grammar.
 */
const SCOPE = new RegExp(
  '^\\/' + ci('subscriptions') + '\\/([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})'
  + '(?:\\/' + ci('resourceGroups') + '\\/(' + RG_CHAR + '{0,89}[\\p{L}\\p{Nd}_\\-()]))?$',
  'u',
);

/** A GUID in the shape Entra and ARM both use. */
const GUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/**
 * Put a scope into the ONE form every workspace will compute from.
 *
 * This is the whole reason a shared name works. ARM treats a scope's segments case-insensitively and tolerates a
 * trailing slash, so `/subscriptions/ABC.../resourcegroups/Dev` and `/Subscriptions/abc.../resourceGroups/dev/`
 * are the SAME place — but hashed as typed they are two different names, and the second workspace's deployment
 * would then try to create a duplicate assignment at a scope that already has one. Canonicalising is what stops
 * a difference in typing becoming a failure in Azure.
 *
 * The SUBSCRIPTION id is lowercased because it is a GUID and its case carries nothing. The RESOURCE GROUP name is
 * NOT lowercased — Azure preserves the case a customer chose and shows it back to them, so folding it would make
 * our stored scope disagree with what they see in their portal. Case-insensitive MATCHING is handled by comparing
 * canonical forms, which fold the group name only for that comparison.
 *
 * Returns `null` for anything that is not one of the two shapes. A scope we cannot parse is refused rather than
 * passed through, because a name computed from an unparsed string is a name nobody else will reproduce.
 */
export function canonicalScope(scope: unknown): string | null {
  if (typeof scope !== 'string') return null;
  const trimmed = scope.trim().replace(/\/+$/, '');
  const m = SCOPE.exec(trimmed);
  if (!m) return null;
  const subscription = m[1].toLowerCase();
  return m[2] ? `/subscriptions/${subscription}/resourceGroups/${m[2]}` : `/subscriptions/${subscription}`;
}

/**
 * Whether two scopes name the same place, ignoring the case Azure itself ignores.
 *
 * Separate from `canonicalScope` on purpose: canonicalisation PRESERVES the resource group's case because the
 * customer sees it, and comparison must NOT, because Azure does not. Folding in one function would have made the
 * stored value disagree with the portal; folding in neither would have made two spellings of one group look like
 * two different grants.
 */
export function sameScope(a: unknown, b: unknown): boolean {
  const ca = canonicalScope(a);
  const cb = canonicalScope(b);
  return ca !== null && cb !== null && ca.toLowerCase() === cb.toLowerCase();
}

/** The subscription a scope belongs to, or `null` when the scope is not one we recognise. */
export function subscriptionOf(scope: unknown): string | null {
  const c = canonicalScope(scope);
  return c ? c.slice('/subscriptions/'.length, '/subscriptions/'.length + 36) : null;
}

/**
 * The role assignment's NAME — a GUID derived from the grant, identical for every workspace that reaches it.
 *
 * RFC 4122 version 5 in shape: a SHA-1 over a fixed namespace and the canonical coordinates, with the version and
 * variant bits set. The namespace is a constant of ours so that our names cannot collide with a name derived the
 * same way somewhere else, and the separator is a character that cannot appear in any coordinate, so two
 * different coordinate sets cannot produce one concatenation.
 *
 * SHA-1 is used because that is what version 5 specifies and what makes the name reproducible by anyone reading
 * this file. It is a NAMING function here, never a security one: the name is public, guessing it grants nothing,
 * and the authority to create the assignment is established by ARM refusing the write to anyone who lacks it.
 *
 * Throws on coordinates it cannot use. A silently-wrong name is the failure this whole module exists to prevent,
 * so an unusable input is refused loudly rather than hashed into something reproducible-but-meaningless.
 */
const NAMESPACE = 'a8f3c2e1-5b7d-4e9a-8c6f-2d1b4a9e7c30'; // constant of ours; changing it renames every grant

/**
 * The shape ARM gives a role definition id — its SCOPE, then the provider path, then a GUID.
 *
 * REWRITTEN after a second round found the first version wrong in BOTH directions (review R12-03, executed).
 * It rejected the resource-group-scoped form that Microsoft documents on real assignments, and it accepted a
 * management-group segment containing spaces or an embedded NUL, because `[^/]{1,90}` is not a name grammar. The
 * broad half was the dangerous one: a malformed id still hashed to a different name, so it caused the FALSE
 * absence R11-05 was supposed to close.
 *
 * So the scope half is DERIVED from the same grammar the rest of this module uses rather than hand-drawn again,
 * and the management-group segment carries Azure's documented charset. A role definition may also live at tenant
 * root, where the scope is empty.
 */
/**
 * A management group's name is NARROWER than a resource group's (review R13-02, executed): Azure documents an
 * ASCII-alphanumeric FIRST character, no trailing period, and an ASCII alphanumeric set — my first version
 * accepted `-mg`, `_`, `mg.` and `中文`, each of which still hashed to a grant identity Azure could never have
 * issued, and therefore still produced a false absence of the real grant.
 */
const MG_NAME = '[A-Za-z0-9][A-Za-z0-9_\\-.()]{0,88}[A-Za-z0-9_\\-()]|[A-Za-z0-9]';
const ROLE_DEFINITION_ID = new RegExp(
  '^(?:'
  + '\\/' + ci('subscriptions') + '\\/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}'
  + '(?:\\/' + ci('resourceGroups') + '\\/' + RG_CHAR + '{0,89}[\\p{L}\\p{Nd}_\\-()])?'
  + '|\\/' + ci('providers') + '\\/' + ci('Microsoft.Management') + '\\/' + ci('managementGroups') + '\\/(?:' + MG_NAME + ')'
  + '|)'
  + '\\/' + ci('providers') + '\\/' + ci('Microsoft.Authorization') + '\\/' + ci('roleDefinitions')
  + '\\/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$',
  'u',
);

/** True iff this is an ARM role-definition id we can reproduce. Exported so a caller can refuse before hashing. */
export function isRoleDefinitionId(v: unknown): v is string {
  return typeof v === 'string' && ROLE_DEFINITION_ID.test(v.trim());
}

/**
 * THE LOOKUP KEY — the exact strings the name is hashed FROM, and therefore the only strings a query may use.
 *
 * WHY THIS EXISTS (review R11-04, executed). `canonicalScope` deliberately PRESERVES a resource group's case,
 * because the customer reads it in their own portal. `grantAssignmentName` deliberately FOLDS it, because Azure
 * treats `Dev` and `dev` as one place. Both are right, and storing the preserved form while querying it exactly
 * put them in conflict: two spellings produced ONE grant id and TWO different stored strings, so a later
 * observation at `dev` could not find the row written at `Dev` — and then marked it absent, or bound nothing.
 *
 * So the row carries BOTH: the display spelling the customer recognises, and these keys, which are what every
 * query and every uniqueness rule uses. They come from here rather than from each call site, so the key and the
 * hash cannot drift apart the way they just did.
 */
export interface GrantKey {
  readonly tenantKey: string;
  readonly scopeKey: string;
}

export function grantKeyOf(tenantId: unknown, scope: unknown): GrantKey | null {
  const canonical = canonicalScope(scope);
  if (canonical === null || !GUID.test(typeof tenantId === 'string' ? tenantId : '')) return null;
  return { tenantKey: (tenantId as string).toLowerCase(), scopeKey: canonical.toLowerCase() };
}

export function grantAssignmentName(c: GrantCoordinates): string {
  const scope = canonicalScope(c.scope);
  if (scope === null) throw new Error('grant identity refused: the scope is not a subscription or resource group');
  if (!GUID.test(c.tenantId ?? '')) throw new Error('grant identity refused: tenantId must be a GUID');
  if (!GUID.test(c.principalObjectId ?? '')) throw new Error('grant identity refused: principalObjectId must be a GUID');
  if (!isRoleDefinitionId(c.roleDefinitionId)) {
    throw new Error('grant identity refused: roleDefinitionId must be an ARM role-definition id');
  }

  /**
   * The scope is folded HERE and only here. Two spellings of one resource group are one grant, so they must hash
   * to one name — while `canonicalScope` keeps the customer's own casing for everything they will read.
   */
  /**
   * RFC 9562 §5.5 takes the namespace as 16 RAW BYTES followed by the name's bytes. My first version hashed the
   * namespace's ASCII TEXT and still stamped the version-5 bits — deterministic and collision-resistant, but an
   * identifier ADVERTISING a standard it did not follow, which is the same defect class as a comment claiming
   * more than the code does (review 2026-09-08, R8-03).
   */
  const key = grantKeyOf(c.tenantId, c.scope);
  /* istanbul ignore next — unreachable: the validations above already established both halves. */
  if (key === null) throw new Error('grant identity refused: coordinates are not keyable');
  const name = [
    key.tenantKey,
    key.scopeKey,
    c.principalObjectId.toLowerCase(),
    c.roleDefinitionId.trim().toLowerCase(),
    // A NUL separator: it cannot occur in a GUID, an ARM id or a resource group name, so no two coordinate sets
    // concatenate to one name. Written as an ESCAPE — an earlier edit put a literal NUL in the source, invisible
    // in a diff. It is defence in depth: the validators above already exclude whitespace and control characters.
  ].join('\u0000');

  const h = createHash('sha1')
    .update(Buffer.from(NAMESPACE.replace(/-/g, ''), 'hex')) // the namespace's 16 bytes, per RFC 9562
    .update(Buffer.from(name, 'utf8'))
    .digest();
  h[6] = (h[6] & 0x0f) | 0x50; // version 5
  h[8] = (h[8] & 0x3f) | 0x80; // RFC 4122 variant
  const hex = h.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}
