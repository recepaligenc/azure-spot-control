/**
 * The Azure Inventory adapter — the Azure realization of the shared `InventoryV1` seam (BLOCKER #2,
 * seam-rewire-DESIGN §2.2). ADDITIVE & thin: it DELEGATES to the EXISTING
 * `AzureComputeService.listManagedVmRefsWithTags` (unchanged), which returns each managed VM's id/name/rg + the
 * cheap tag snapshot from `listAll()`. It maps that into the cloud-agnostic `ManagedBoxRefV1` the worker's
 * list-level isolation gate reads — so the worker can drop foreign-org boxes BEFORE any fresh per-box read.
 *
 * WHY the row carries `name` AND `tags` (not a locator-only list): the worker's cheap list-level gate
 * (`selectOrgVms` → `vmBelongsToOrgAccount`) reads `tags` for the `spotOrg` nonce and `name` for the optional
 * `MANAGED_NAME_PREFIX` gate. On Azure `loc.name` IS the VM display name, but the seam carries `name` explicitly so
 * the contract holds cross-cloud (on AWS `loc.name` is the instance-id, which would break the prefix gate). ZERO
 * live Azure here (live = GATE-D); read-only — no power/intent method.
 */
import { resolveEffectivePermissions, type EffectivePermissionSet } from '../../org/capabilities/effective-permissions';
import { armFetch, assertArmUrl } from '../../azure/arm-fetch';
import { Injectable, Optional } from '@nestjs/common';
import type { AccountRefV1, InventoryV1, ManagedBoxRefV1, ProviderCredentialV1, TagMap } from '../provider-seam';
import { ARM_SCOPE, credentialFor, type AccountRef } from '../../azure/azure-credential';
import { accountRefV1ToAzureAccountRef, toAzureAccountRefWithCred } from './azure-locator';

/** The credential SOURCE the inventory mints through (= `IdentityModelV1.credentialFor`). See AzurePowerControl. */
export type AzureCredentialSource = (acct: AccountRefV1) => Promise<ProviderCredentialV1>;

/** The narrow surface of the existing AzureComputeService this adapter delegates to (§3.6 named seam). */
export interface AzureInventoryPort {
  listManagedVmRefsWithTags(
    account: AccountRef,
  ): Promise<Array<{ azureId: string; name: string; resourceGroup: string; tags: Record<string, string> }>>;
}

@Injectable()
export class AzureInventory implements InventoryV1 {
  /**
   * @param compute the EXISTING AzureComputeService (an `AzureInventoryPort`). In tests a fake; in a future wiring
   *        the real service. Optional default throws loudly so an unwired inventory never silently returns []
   *        (an empty list would make the worker think the account has NO managed boxes — a dangerous silent no-op).
   */
  constructor(
    @Optional()
    private readonly compute: AzureInventoryPort = {
      listManagedVmRefsWithTags: () => {
        throw new Error('AzureComputeService not wired (inject it; live = GATE-D)');
      },
    },
    /**
     * The credential SOURCE (= `IdentityModelV1.credentialFor`). @Optional default returns null so an UNWIRED
     * inventory derives the bare secretless ref exactly as before (no behavior change this pass); a wired source mints
     * + attaches the credential adapter-side before delegating (seam-rewire-DESIGN §1.3 Option A). Mocked-only here.
     */
    @Optional()
    private readonly credentialFor: AzureCredentialSource = async () => null as unknown as ProviderCredentialV1,
  ) {}

  async listManagedBoxes(acct: AccountRefV1): Promise<ManagedBoxRefV1[]> {
    let account = accountRefV1ToAzureAccountRef(acct); // throws on a non-azure / unscopeable account, before any call
    const cred = await this.credentialFor(acct); // credential-bearing port: mint + attach when a source is wired
    if (cred) account = toAzureAccountRefWithCred(account, cred);
    const refs = await this.compute.listManagedVmRefsWithTags(account);
    return refs.map((r) => ({
      // the locator the per-box getManagedBox takes — the canonical ARM id (azureId) + parsed coordinates.
      loc: { resourceId: r.azureId, name: r.name, groupOrName: r.resourceGroup },
      name: r.name, // the canonical DISPLAY name (on Azure == loc.name; carried explicitly for cross-cloud parity)
      tags: r.tags as TagMap,
    }));
  }

  /**
   * List ALL resource-group names the account's credential can read (real ARM `resourcegroups` list) — the create-grant
   * helper's RG discovery. Uses the SAME ARM token path the compute service uses (`credentialFor(account).getToken`),
   * so no new dependency. Read-only. THROWS on any failure (HTTP non-2xx incl. a `resourceGroups/read` forbidden, or a
   * token failure) — the caller (mt-accounts.listResourceGroups) catches it and falls back to the managed-box-derived
   * list (fail-open). Live ARM is GATE-D (unverifiable without `az login` — verify on the owner's Azure); mocked here.
   *
   * NOT called for an express account bound to a resource group (GRANT-1, 2026-10-08): the picker answers with the
   * bound group from the account record (`listingPolicyFor`), because that role holds no subscription-level group
   * read. This seam carries no route (`AccountRefV1` is cloud-agnostic), so the decision is made where the account
   * record is — the caller — and this method keeps its one meaning: the whole subscription's groups.
   */
  async listAllResourceGroups(acct: AccountRefV1): Promise<string[]> {
    let account = accountRefV1ToAzureAccountRef(acct);
    const cred = await this.credentialFor(acct);
    if (cred) account = toAzureAccountRefWithCred(account, cred);
    const token = (await credentialFor(account).getToken(ARM_SCOPE))?.token;
    if (!token) throw new Error('could not acquire a management token for resource-groups list');
    const names: string[] = [];
    let url: string | null = `https://management.azure.com/subscriptions/${account.subscriptionId}/resourcegroups?api-version=2021-04-01`;
    /**
     * Follow nextLink defensively with a hard page cap (a huge subscription must never spin the request forever), and
     * through `continuationLink` — this loop fetches the link WITH THE CUSTOMER'S ARM BEARER TOKEN, so an unvalidated
     * one is a credential-exfiltration vector, not a correctness nit (review round 10, 2026-08-29).
     *
     * This was the THIRD paging path in this file and the one I missed: I fixed the two readers a round-9 finding
     * named and did not sweep the file for every consumer of the class. The sweep is what closes a finding; fixing
     * the named instance only closes the instance.
     */
    for (let page = 0; url && page < 20; page++) {
      const res: Response = await armFetch(url, token, { signal: AbortSignal.timeout(15_000) });
      if (!res.ok) throw new Error(`resource-groups list HTTP ${res.status}`);
      const body = (await res.json()) as { value?: Array<{ name?: string }>; nextLink?: unknown };
      for (const g of body.value ?? []) if (g.name) names.push(g.name);
      // Absent = the last page (the pin itself returns null for absent); present-but-unusable THROWS, which this
      // reader's caller already treats as fail-open. ONE read, deliberately: the null-check I first wrote here read
      // the property a second time outside the pin, which the sink gate flagged. It was harmless, but "harmless
      // reads are fine" is not a rule a check can hold — and the single call is simpler anyway.
      url = continuationLink(body.nextLink);
    }
    return names;
  }

  /**
   * Azure `checkAccess` (authorization introspection) — does the account's OWN SP have each `action` at `scopeRg`
   * (when set) else the subscription? A NON-mutating READ that proves a WRITE grant (capability-mgmt §15R). Same ARM
   * token path as above (no new dependency). THROWS on any HTTP/token failure — the caller catches (fail-open: the
   * write bundle stays `declared`/`provenAt`, never a false grant). Returns raw rows; the caller runs the strict F3
   * bijection. Live = GATE-D (unverifiable without `az login`; verify on the owner's Azure; mocked here).
   */
  async checkAccess(acct: AccountRefV1, actions: string[], scopeRg?: string | null): Promise<Array<{ actionId?: string; accessDecision?: string }>> {
    let account = accountRefV1ToAzureAccountRef(acct);
    const cred = await this.credentialFor(acct);
    if (cred) account = toAzureAccountRefWithCred(account, cred);
    const token = (await credentialFor(account).getToken(ARM_SCOPE))?.token;
    if (!token) throw new Error('could not acquire a management token for checkAccess');
    const scope = scopeRg
      ? `/subscriptions/${account.subscriptionId}/resourceGroups/${scopeRg}`
      : `/subscriptions/${account.subscriptionId}`;
    /**
     * EFFECTIVE PERMISSIONS, not `checkAccess` — replaced 2026-07-27 after measuring both against live Azure.
     *
     * `checkAccess` failed twice: without a `Subject` it answered 400 on every call (and since a non-2xx maps to
     * `inconclusive`, the whole probe was inert while looking merely unproven); with a correct `Subject` it
     * answered `NotAllowed` to an action the identity DEMONSTRABLY held. It did not discriminate.
     *
     * This endpoint returns the caller's effective role definitions and their action patterns, and the match is
     * then made locally by `resolveEffectivePermissions` — which is also what makes the wildcard rules testable
     * instead of trusted.
     */
    const url = `https://management.azure.com${scope}/providers/Microsoft.Authorization/permissions?api-version=2022-04-01`;
    const res: Response = await armFetch(url, token, {
      method: 'GET',
      signal: AbortSignal.timeout(15_000), // bounded: an unresponsive ARM must abort→caught→inconclusive, never hang
    });
    if (!res.ok) throw new Error(`permissions HTTP ${res.status}`);
    /**
     * FOLLOW `nextLink` — the response is PAGED, and evaluating only the first page is a FALSE DENIAL waiting to
     * happen (codex): an account whose granting role definition sits on page two would derive as `denied`, which
     * §6a.2 makes un-clearable by the owner's retry token. Bounded so a pathological or looping `nextLink` cannot
     * hang the recheck.
     */
    let payload = (await res.json()) as { value?: unknown; nextLink?: unknown };
    // `?? []` used to turn a NON-ARRAY `value` into an empty page — silently losing grants, which on THIS path
    // produces a false denial (swept with the deny reader, 2026-08-29: same shape, opposite harm).
    const sets: EffectivePermissionSet[] = [...permissionPage(payload.value)];
    let permsNext = continuationLink(payload.nextLink);
    for (let page = 0; permsNext && page < 20; page += 1) {
      const next: Response = await armFetch(permsNext, token, { signal: AbortSignal.timeout(15_000) });
      if (!next.ok) throw new Error(`permissions page HTTP ${next.status}`); // a partial read must not become a denial
      payload = (await next.json()) as { value?: unknown; nextLink?: unknown };
      sets.push(...permissionPage(payload.value));
      permsNext = continuationLink(payload.nextLink);
    }
    /**
     * THE BOUND IS NOT AN ANSWER (review round 7, 2026-08-29). I added exactly this guard to the deny reader and
     * did not mirror it here — the same "fixed the instance, not the class" trap, inside my own class sweep.
     *
     * Exhausting the page bound leaves an INCOMPLETE grant list, and an incomplete list here reads as "the grant is
     * absent" and answers a confident `NotAllowed`. A reviewer reproduced it: 21 pages of unrelated grants with the
     * required one on page 22 produced a false denial. Throwing sends it to the caller's catch, which is fail-open,
     * so an unprovable answer stays unproven instead of becoming a wrong one.
     */
    if (permsNext) throw new Error('permissions paging exceeded its bound — the grant list is incomplete');
    /**
     * PER-ACTION decisions — an earlier version resolved the whole bundle and stamped EVERY row with that one
     * verdict, so a single denied action made all of them read `NotAllowed` (codex). That is not merely imprecise:
     * §15R's strict bijection exists so each requested action carries its OWN answer, and collapsing them made the
     * row shape a lie — an operator debugging "which permission is missing?" would be told "all of them".
     *
     * An unusable response (no role sets at all) is still `Inconclusive` for every row, because that is a fact
     * about the RESPONSE rather than about any individual action.
     */
    if (sets.length === 0) return actions.map((id) => ({ actionId: id, accessDecision: 'Inconclusive' }));

    const denies = await readDenyAssignments(scope, token);

    return actions.map((id) => ({
      actionId: id,
      // `Inconclusive` is a real answer on this path now: a deny we cannot evaluate — an ABAC condition, an
      // unresolvable management-group scope, an unknown group closure, or a failed read — must not be reported
      // as `Allowed`.
      accessDecision: decisionWord(resolveEffectivePermissions([id], sets, false, denies)),
    }));
  }
}

/**
 * ARM's three words for our three verdicts, in one place so a caller cannot invent a fourth.
 *
 * EXPORTED so the row-mapping spec can use the real mapping instead of its own copy: that copy silently drifted the
 * moment production gained a third outcome (`Inconclusive` from a deny), which is what a duplicated mapping always
 * eventually does.
 */
export function decisionWord(v: ReturnType<typeof resolveEffectivePermissions>): string {
  return v === 'allowed' ? 'Allowed' : v === 'inconclusive' ? 'Inconclusive' : 'NotAllowed';
}

/**
 * The `oid` claim of OUR OWN token — the object id of the identity the deny question is about.
 *
 * Read for identification, never trusted for authorization. (Earlier wording here said the token was "minted by
 * us" — inaccurate: Azure issues it from our credential. The reason the claim is safe to READ is that the same
 * token is what we present to ARM, so it identifies the very principal the deny question is about; it is still
 * never treated as an authorization decision.) A malformed token yields `null`, which makes a covering deny
 * `uncertain` rather than silently inapplicable.
 */
function principalOidOf(token: string): string | null {
  try {
    const payload = token.split('.')[1];
    if (!payload) return null;
    const json = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { oid?: unknown };
    return typeof json.oid === 'string' && json.oid.trim() ? json.oid.trim() : null;
  } catch {
    return null;
  }
}

/**
 * A PERMISSION PAGE, validated ELEMENT BY ELEMENT (review round 8, 2026-08-29).
 *
 * `Array.isArray(value)` only says the container is a list. `{ value: ["unreadable"] }` passed that check, and the
 * matcher then saw an entry with no `actions` — reading as "the grant is absent" and answering a confident
 * `NotAllowed`. A malformed page must be unreadable, not empty-handed; on this path the harm is a FALSE DENIAL.
 *
 * The deny reader never had this hole because an unreadable row there becomes `uncertain`. This is the same rule,
 * stated where the permissions reader can use it.
 */
export function permissionPage(value: unknown): EffectivePermissionSet[] {
  if (!Array.isArray(value)) throw new Error('permissions returned no readable value array');
  const stringList = (v: unknown): boolean => v === undefined || (Array.isArray(v) && v.every((x) => typeof x === 'string'));
  for (const row of value) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error('permissions returned an unreadable entry');
    const r = row as EffectivePermissionSet;
    if (!stringList(r.actions) || !stringList(r.notActions) || !stringList(r.dataActions) || !stringList(r.notDataActions)) {
      throw new Error('permissions returned an entry whose action lists are unreadable');
    }
  }
  return value as EffectivePermissionSet[];
}

/** The only host a continuation may point at. A page link is a pointer INTO ARM, never out of it. */
export const ARM_HOST = 'management.azure.com';

/**
 * A CONTINUATION LINK IS ABSENT, OR AN HTTPS URL ON ARM'S OWN HOST — nothing else.
 *
 * THE HOLE THIS CLOSES IS A CREDENTIAL LEAK, not a correctness nit (review round 9, 2026-08-29). Both paged readers
 * follow `nextLink` **with the customer's ARM bearer token in the Authorization header**. Accepting any non-empty
 * string meant a response body could name ANY host and we would send that token to it. A reviewer reproduced it
 * with `nextLink: "https://evil.example/page2"`: the read completed, returned a confident answer, and the token
 * left for a third party.
 *
 * Input is hostile until proven otherwise (§5.1) — and a URL that ARRIVES INSIDE a trusted response is still input.
 * So the link is parsed, not pattern-matched: `new URL` resolves the userinfo, host and scheme tricks that a
 * `startsWith` check waves through (`https://management.azure.com@evil.example/`,
 * `https://management.azure.com.evil.example/`, `http://…`, protocol-relative `//evil.example`).
 *
 * A rejected link throws, which every reader turns into its fail-open answer — `unavailable`/`Inconclusive` for
 * denies, the caller's catch for permissions and resource groups. Refusing to follow a suspicious page is never
 * worse than following it.
 *
 * THE PIN IS THE ORIGIN, NOT THE HOSTNAME (review round 11). Matching only the hostname accepted
 * `https://management.azure.com:4443/page2` — an ARM-named host on a port nothing in this system talks to, which is
 * a different server. Origin folds scheme, host and port into the one comparison that actually names a destination.
 * `:443` still passes because it IS ARM's origin: the default port normalises away rather than being special-cased.
 */
export function continuationLink(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'string' || !v.trim()) throw new Error('paged response returned an unreadable nextLink');
  // ONE validity rule per contract (§1.6): the destination check lives in `assertArmUrl` beside the sink that
  // enforces it, and this function adds only the paging-specific part — absent means "last page", unreadable does
  // not. A second copy of the origin logic here would be the thing that goes stale when the first one is corrected.
  return assertArmUrl(v.trim()).toString();
}

/** What the deny read hands the resolver: a real list, or an explicit "we could not read it". */
export type DenyInput = Parameters<typeof resolveEffectivePermissions>[3];

/**
 * Read the deny assignments at a scope — EXTRACTED so it can be tested (2026-08-29).
 *
 * It was an inline block, and a reviewer found a paging over-grant in it that no test could have caught, because
 * nothing could reach the block without a live ARM call and a minted token. Code that cannot be exercised does not
 * get exercised; that is the actual defect behind the defect.
 *
 * EVERY failure — non-2xx, unreadable body, a continuation that fails or runs past the bound, a timeout, a throw —
 * returns `unavailable`, which the resolver turns into `Inconclusive`. What must never happen is a partial or failed
 * read presenting itself as "Azure returned no denies", because that reads as `Allowed`.
 */
export async function readDenyAssignments(
  scope: string,
  token: string,
): Promise<DenyInput> {
  const oid = principalOidOf(token);
  /**
   * ASK AZURE TO RESOLVE THE GROUP MEMBERSHIP, and fall back to today's behaviour if it will not (2026-08-30).
   *
   * Until now every group-targeted deny answered `uncertain`, because computing this identity's transitive group
   * closure needs a Microsoft Graph permission the product deliberately does not ask a customer for. ARM's own
   * filter answers it: `assignedTo('{objectId}')` returns the assignments where that principal is the target OR is
   * a member of a group that is the target. The question is answered by Azure, about Azure.
   *
   * TWO PROPERTIES MAKE THIS SAFE TO TRY. It is attempted FIRST and, on any failure — an unsupported filter, a 400,
   * a malformed page, anything — the unfiltered read runs and the answer is exactly what it was before. So the
   * change is an improvement or a no-op, never a regression. And the flag it sets closes only the TARGETING half
   * of the question: an unresolvable group EXCLUSION still makes a would-be deny uncertain, because nothing we can
   * verify says the filter accounts for `excludePrincipals`, and assuming it does would manufacture a false deny.
   *
   * NOT VERIFIED AGAINST LIVE AZURE from here (§1.3 — no `az` in this workspace). The filter's behaviour is
   * Microsoft's documented contract, and the fallback is what makes trusting it survivable if it is not.
   */
  if (oid) {
    const filtered = await readDenyPages(scope, token, `atScope() and assignedTo('${encodeURIComponent(oid)}')`);
    if (filtered) return { status: 'read', assignments: filtered, scope, principalObjectId: oid, principalGroupIds: null, principalResolvedByAzure: true };
  }
  const all = await readDenyPages(scope, token, 'atScope()');
  if (!all) return { status: 'unavailable' };
  return { status: 'read', assignments: all, scope, principalObjectId: oid, principalGroupIds: null };
}

/**
 * One paged read of the deny-assignment list under `filter`. Returns the COMPLETE list, or `null` when it could not
 * be completed — a partial read must never reach the caller, because here a missing page loses a DENY.
 */
async function readDenyPages(scope: string, token: string, filter: string): Promise<unknown[] | null> {
  try {
    const res: Response = await armFetch(
      `https://management.azure.com${scope}/providers/Microsoft.Authorization/denyAssignments`
        + `?api-version=2022-04-01&$filter=${encodeURIComponent(filter)}`,
      token,
      { signal: AbortSignal.timeout(15_000) },
    );
    if (!res.ok) throw new Error(`denyAssignments HTTP ${res.status}`);
    let body = (await res.json()) as { value?: unknown; nextLink?: unknown };
    if (!Array.isArray(body.value)) throw new Error('denyAssignments returned no readable value array');
    const assignments: unknown[] = [...body.value];
    /**
     * A CONTINUATION LINK IS ABSENT OR A NON-EMPTY STRING — nothing else (review round 6, 2026-08-29).
     *
     * This is the THIRD time this exact shape has bitten: a falsy malformed value (`0`, `false`, `''`) read as
     * "absent" and produced a confident answer. It was `condition` last week and `nextLink` here, and I should have
     * swept the class when I fixed the first one instead of the instance. `nextLink: 0` made a first page look
     * COMPLETE, so an empty page one answered `Allowed` while the denies sat on page two.
     */
    let nextLink = continuationLink(body.nextLink);
    /**
     * FOLLOW `nextLink`, and note the failure direction is the OPPOSITE of the permissions read in this file.
     *
     * There a missed page loses a GRANT and produces a false denial. Here a missed page loses a DENY: page one can
     * be `{ value: [], nextLink }` with the covering deny on page two, and stopping early classifies that as
     * "Azure returned none" and answers `Allowed`. A reviewer reproduced exactly that.
     */
    for (let page = 0; nextLink && page < 20; page += 1) {
      const next: Response = await armFetch(nextLink, token, { signal: AbortSignal.timeout(15_000) });
      if (!next.ok) throw new Error(`denyAssignments page HTTP ${next.status}`);
      body = (await next.json()) as { value?: unknown; nextLink?: unknown };
      if (!Array.isArray(body.value)) throw new Error('denyAssignments page returned no readable value array');
      assignments.push(...body.value);
      nextLink = continuationLink(body.nextLink);
    }
    if (nextLink) throw new Error('denyAssignments paging exceeded its bound — the list is incomplete');
    return assignments;
  } catch {
    return null;
  }
}
