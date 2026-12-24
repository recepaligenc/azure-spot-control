/**
 * PURE (§3.6) — is an Azure resource inside the scope an account's grant was issued at?
 *
 * THE ESCAPE THIS CLOSES (codex, 2026-07-27). `adopt` validates the VM's resource group and then propagates the
 * org-ownership tags to that VM's CHILDREN — but `stampOrgOnVmDisks` derives each disk's own RG from the disk id
 * (`resourceGroupFromId(d.id)`), and the public-IP stamp reaches the PIP through the NIC. A managed disk or a
 * public IP can legitimately live in a DIFFERENT resource group from its VM. So with a credential broader than the
 * VM's RG — a subscription-scoped service principal, which is common — a VM-scoped operation could mutate a
 * resource in a resource group the operator never put in scope. Nothing in the flow noticed, because every
 * individual call was authorised: Azure was asked to do something the credential really was allowed to do.
 *
 * That is the shape of a scope escape rather than a permission bug, and it is why the check belongs HERE rather
 * than in the Azure client: the client asks "may I?", and Azure answers about the CREDENTIAL. Only we know what the
 * operator actually consented to.
 */

/** The scope an account's grant was issued at, as recorded on the account. */
export interface GrantScope {
  readonly subscriptionId: string;
  /** The resource group the grant was narrowed to, or null for a subscription-wide grant. */
  readonly resourceGroup: string | null;
}

/**
 * Azure resource ids are case-insensitive and the segment casing is not stable across APIs, so every comparison
 * here folds case. Trailing slashes and empty segments are tolerated because ids arrive from several SDK shapes.
 */
const norm = (s: string): string => s.trim().toLowerCase().replace(/\/+$/, '');

/** Pull `{subscriptionId, resourceGroup}` out of an ARM resource id. Returns null when the id is not one. */
export function parseResourceId(id: string): { subscriptionId: string; resourceGroup: string | null } | null {
  const m = /^\/subscriptions\/([^/]+)(?:\/resource[Gg]roups\/([^/]+))?/i.exec(norm(id));
  if (!m) return null;
  return { subscriptionId: m[1], resourceGroup: m[2] ?? null };
}

/**
 * Is `resourceId` inside `scope`?
 *
 * FAIL-CLOSED in every ambiguous case, and each `false` below is a deliberate refusal rather than an oversight:
 *  - an id we cannot parse is NOT in scope (an unparseable id is not a safe id);
 *  - a different subscription is never in scope, whatever the resource group is called — resource-group names are
 *    not unique across subscriptions, so comparing them alone would let `rg-prod` in subscription B pass a grant
 *    scoped to `rg-prod` in subscription A;
 *  - a resource with NO resource group (a subscription-level resource) is in scope only for a subscription-wide grant.
 */
export function resourceInGrantScope(resourceId: string, scope: GrantScope): boolean {
  const parsed = parseResourceId(resourceId);
  if (!parsed) return false;
  if (parsed.subscriptionId !== norm(scope.subscriptionId)) return false;
  if (scope.resourceGroup === null) return true; // subscription-wide grant covers every RG in THIS subscription
  if (parsed.resourceGroup === null) return false; // a subscription-level resource is outside an RG-scoped grant
  return parsed.resourceGroup === norm(scope.resourceGroup);
}

/** Thrown when a child resource would be mutated outside the operator's granted scope. */
export class OutOfGrantScopeError extends Error {
  constructor(
    readonly resourceId: string,
    readonly scope: GrantScope,
  ) {
    // The message carries NO resource id or subscription — a thrown error can reach a client, and the id names
    // another tenant's or another group's resource. The identifiers ride the non-enumerable properties above for
    // the operator log (§3.7 keeps the trail; §5.4 keeps it out of the response).
    super('resource is outside the granted scope');
    this.name = 'OutOfGrantScopeError';
  }
}

/** Assert-and-throw form, for a mutation path that must stop rather than skip. */
export function assertInGrantScope(resourceId: string, scope: GrantScope): void {
  if (!resourceInGrantScope(resourceId, scope)) throw new OutOfGrantScopeError(resourceId, scope);
}
