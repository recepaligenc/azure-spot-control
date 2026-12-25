import { Injectable, Logger } from '@nestjs/common';
import type {
  DiscoveryResultV1, ExpressGrantEvidenceV1, ExpressGrantJournalEntryV2, ExpressProviderJournalEntryV1,
  ExpressProviderResultV1, ProviderObservedStateV1,
} from '../../../../contracts/src/m7-express-connect';
import { EXPRESS_PROVIDER_NAMESPACES } from '../../../../contracts/src/express-manifest';
import type { ExpressArmPort, ExpressProviderStep } from './express-connect.service';
import { ProviderCheckpointUncertain, ProviderStepDeadline, classifyRegisterAnswer, observedStateOf } from './express-provider-registration';
/**
 * EVERY ARM call goes through the ONE sink, and this adapter learned that the hard way.
 *
 * It was first written with a plain `fetch` and its own `authorization` header, and the repository's own gate
 * refused it: "ARM bearer tokens are BUILT and SENT in exactly one place". That gate exists because a reviewer
 * found paged readers following a `nextLink` FROM THE RESPONSE BODY while carrying a customer's token, and three
 * successive fixes each missed a sibling. `armFetch` validates the destination immediately before dispatch and
 * attaches the token itself, so the destination check and the header are one decision that cannot drift apart.
 *
 * Worth saying plainly: this was not bureaucracy catching a harmless shortcut. My version had NO destination
 * validation at all — it would have sent a customer's administrator token wherever a URL happened to point.
 */
import { armFetch } from '../../azure/arm-fetch';
import { isActionAllowed, type EffectivePermissionSet } from '../capabilities/effective-permissions';
import { ExpressGrantError, type ExpressGrantStage } from './express-grant-error';
import { assertExpressGrantAllowed, expressGrantAllowed } from './express-grant-gate';
import { assignmentIdFor, grantMatches, readGrantResponse, type GrantVerdict } from './express-grant-writer';
import {
  expressCostRoleDefinition, expressRoleDefinition, type RoleDefinitionSpec,
} from './express-role-definition';
import type { NameGeneration } from '../../azure/ownership-names';

/**
 * The REAL ARM adapter for express connect — and the file where "the live Azure call" stops being one thing.
 *
 * IT IS TWO THINGS, AND THEY ARE NOT ALIKE.
 *
 * `discover` READS. It lists the subscriptions and resource groups the customer's administrator can already see,
 * using a token that administrator personally granted us. It changes nothing in their cloud, creates nothing,
 * and costs nothing — Azure does not bill a management-plane read. So it is not the owner's money gate and not an
 * irreversible action: it is ordinary code that happens to talk to Microsoft, and it is wired here.
 *
 * `grant` WRITES role definitions and role assignments into a customer's subscription. That is an external
 * mutation of somebody else's authorization state — permanent objects in their directory, under our name, that we
 * cannot remove afterwards.
 *
 * It used to be refused for TWO reasons. One has since been answered: the owner settled the write's shape on
 * 2026-09-10 (`D5` — a role WE author, at RG scope for the machines and subscription scope for cost, with no way
 * to run code inside a machine). The other stands and is not going anywhere: the write is the gated class, so the
 * whole path below is BUILT and TESTED while the two PUTs themselves sit behind a default-OFF per-run consent
 * (`express-grant-gate.ts`). Everything up to the dispatch — the role we author, the ids we derive, how each ARM
 * answer is read, what is written down — runs with the gate off.
 *
 * WHAT I CANNOT DO, said plainly rather than implied (§1.3). This workspace has no Azure credential and no
 * `az login`, so I have NOT executed `discover` against real Azure and am not claiming to have. What is verified
 * is the shape: the request built, the response read, every failure classified. The live exercise happens on the
 * owner's tenant, and until it does, this adapter is code that has never met the thing it talks to.
 */
/** A register POST is not started with less than this left: it would be cut off before Azure answers. */
const POST_MIN_MS = 5_000;
/**
 * The record of a register request ALREADY SENT may run this long past the step deadline (review R6A1-B3): losing it
 * would hide a dispatch from reconciliation, which costs more than a few seconds of latency. Bounded, never open.
 */
const DISPATCH_RECORD_FLOOR_MS = 3_000;

@Injectable()
export class EntraExpressArmPort implements ExpressArmPort {
  private readonly log = new Logger(EntraExpressArmPort.name);
  grantReadiness(): 'ready' | 'permission-grants-disabled' { return expressGrantAllowed() ? 'ready' : 'permission-grants-disabled'; }

  /**
   * The caller supplies the bearer token, deliberately.
   *
   * This adapter never reads the attempt record and never decrypts anything: it is handed a token and uses it.
   * Keeping decryption out of here means the number of places that can turn ciphertext back into a credential
   * stays at one, and this file — the one that talks to the network — is not among them.
   */
  constructor(
    private readonly bearerFor: (orgId: string, accountId: string) => Promise<string>,
    /**
     * OUR service principal's object id in the customer's directory, supplied the same way the bearer is: this
     * adapter is handed identities, it does not go and derive them. Keeping that out of here is what stops this
     * file — the one that talks to the network — from also being a place that turns ciphertext into credentials.
     *
     * REQUIRED, deliberately, and this replaced a defaulted version that threw when called. That default looked
     * like a safety net and was not one: `grant` fetches the bearer first, so an unwired principal would never
     * have reached its own error — it would have surfaced as some unrelated failure, and only for a customer who
     * had got all the way to the last step with a valid token. Making the parameter required moves the check to
     * the compiler, where it cannot be missed at all.
     */
    private readonly principalFor: (orgId: string, accountId: string) => Promise<string>,
  ) {}

  async discover(orgId: string, accountId: string, selected?: string): Promise<DiscoveryResultV1> {
    const token = await this.bearerFor(orgId, accountId);
    const subs = await this.pages<{ subscriptionId?: string; displayName?: string; state?: string }>(
      'https://management.azure.com/subscriptions?api-version=2022-12-01', token);
    const subscriptions = subs.filter(s => s.subscriptionId && s.state !== 'Disabled')
      .map(s => ({ subscriptionId: s.subscriptionId!, displayName: s.displayName || s.subscriptionId! }));
    if (!subscriptions.length) throw new Error('the signed-in administrator can see no enabled subscription');
    const subscriptionId = selected || (subscriptions.length === 1 ? subscriptions[0].subscriptionId : '');
    if (subscriptionId && !subscriptions.some(s => s.subscriptionId === subscriptionId)) throw new Error('choose a subscription from the discovered list');
    const groups = subscriptionId ? await this.pages<{ name?: string }>(
      `https://management.azure.com/subscriptions/${subscriptionId}/resourcegroups?api-version=2021-04-01`, token) : [];
    const rows = subscriptionId ? await this.permissionRows(subscriptionId, token) : null;
    const grantPermissionStatus = rows === null ? 'unknown'
      : ['Microsoft.Authorization/roleDefinitions/write', 'Microsoft.Authorization/roleAssignments/write']
        .every(action => isActionAllowed(rows, action)) ? 'ready' : 'admin-required';
    return { v: 1, subscriptionId, subscriptions,
      visibleResourceGroups: groups.map(g => g.name).filter((n): n is string => !!n),
      signerCanAssignRoles: grantPermissionStatus === 'ready', grantPermissionStatus,
      ...(subscriptionId ? { providerRegistration: await this.providerAdvisory(subscriptionId, token, rows) } : {}),
      observedAt: new Date().toISOString() };
  }

  /**
   * GRANT-1 W3 — ADVISORY only: each provider's state and whether this signer may register it. Kept SEPARATE from
   * `grantPermissionStatus`, which alone blocks the grant: folding the register right into it would make "roles
   * granted, registration refused" impossible. A failed read is `unknown`/`unreadable`, never a verdict.
   */
  private async providerAdvisory(subscriptionId: string, token: string, rows: EffectivePermissionSet[] | null):
    Promise<NonNullable<DiscoveryResultV1['providerRegistration']>> {
    const out: NonNullable<DiscoveryResultV1['providerRegistration']> = [];
    for (const namespace of EXPRESS_PROVIDER_NAMESPACES) {
      const observedState = await this.readProviderState(subscriptionId, namespace, token, 8000).then(r => r.state, () => 'unreadable' as const);
      const mayRegister = rows === null ? 'unknown' : isActionAllowed(rows, `${namespace}/register/action`) ? 'yes' : 'no';
      out.push({ namespace, observedState, mayRegister });
    }
    return out;
  }

  private async pages<T>(url: string, token: string): Promise<T[]> {
    const values: T[] = []; const seen = new Set<string>();
    while (url) {
      if (seen.has(url) || seen.size >= 100) throw new Error('Azure discovery pagination did not complete');
      seen.add(url);
      const page = await this.get<{value?: T[]; nextLink?: string}>(url, token);
      if (!Array.isArray(page.value)) throw new Error('Azure discovery returned an invalid page');
      values.push(...page.value); url = page.nextLink || '';
    }
    return values;
  }

  /**
   * Author our role and assign it — TWICE where the customer chose a resource group.
   *
   * WHY TWO. The machine role lives at the scope the customer picked, which is normally one resource group. Cost
   * and quota cannot: the ARM queries that answer "what is this costing" only exist at subscription level, so a
   * resource-group-scoped cost grant would be a grant that reads nothing. The second role is therefore wider, and
   * it is acceptable ONLY because it is read-only — that is the whole basis of the split, and if anything writable
   * ever appears in `EXPRESS_COST_ACTIONS` the basis is gone (owner decision `SCOPE=RG+SUB`, 2026-09-10).
   *
   * WHY THE READ-BACK. A successful PUT is Azure accepting the request. Reading the assignment afterwards is the
   * difference between "we asked" and "it is so", and it is checked on all three coordinates because a partial
   * match — the right principal at a wider scope, the right scope with a different role — looks like success from
   * any single field.
   */
  async grant(orgId: string, accountId: string, scope: string, progress?: (entry: ExpressGrantJournalEntryV2, beforeWrite: boolean) => Promise<void>,
    providerStep?: ExpressProviderStep, names: NameGeneration = 1): Promise<ExpressGrantEvidenceV1> {
    /**
     * The gate is checked FIRST, before any credential is touched.
     *
     * It used to sit immediately before each PUT, mirroring the live-VM-create gate — and that was the wrong
     * borrowing. That gate guards a billable act with nothing sensitive ahead of it. This one guards a write
     * whose preamble DECRYPTS a customer administrator's token and asks Microsoft for a second one. Doing all of
     * that and then refusing means a call that was never going to be allowed still handled two credentials.
     * A refused call should do nothing at all.
     *
     * The per-PUT checkpoints below are kept anyway: this one covers the entry, those cover the dispatch, and
     * neither is a substitute for the other if the path ever grows another caller.
     */
    assertExpressGrantAllowed(`express grant at ${scope}`);

    const token = await this.bearerFor(orgId, accountId);
    /**
     * WHOSE access this is. Not the administrator's — theirs is the token doing the WRITING. Ours is read from a
     * token our own application obtained for their directory, because the id differs per tenant and exists
     * nowhere we could have configured it.
     */
    const principalId = await this.principalFor(orgId, accountId);

    const machine = await this.grantOne(scope, expressRoleDefinition(scope, names), principalId, token, progress);

    /**
     * Cost/quota uses its own action set even when machine scope is the whole subscription.
     * Equal scope does not make the two role definitions equivalent.
     */
    let cost: ExpressGrantEvidenceV1['cost'];
    {
      const subscriptionId = scope.split('/')[2];
      const subScope = `/subscriptions/${subscriptionId}`;
      const c = await this.grantOne(subScope, expressCostRoleDefinition(subscriptionId, names), principalId, token, progress);
      cost = { roleDefinitionId: c.roleDefinitionId, assignmentId: c.assignmentId, scope: subScope };
    }

    // GRANT-1 W3: providers AFTER the roles and their read-backs, in a short step with an absolute deadline.
    const providers = providerStep ? await this.registerProviders(scope.split('/')[2], token, providerStep) : undefined;

    return {
      v: 1,
      roleDefinitionId: machine.roleDefinitionId,
      assignmentId: machine.assignmentId,
      scope,
      verifiedAt: new Date().toISOString(),
      ...(cost ? { cost } : {}),
      ...(providers ? { providers } : {}),
    };
  }

  /**
   * Register the manifest's provider namespaces with the ADMINISTRATOR's token — never the app's own identity, which
   * must not hold subscription-wide register rights.
   *
   * The step has an ABSOLUTE deadline, `min(stepStart + 20 s, leaseUntil − 15 s)`, covering reads, the POST, its
   * answer and the checkpoints: the claim lease is 120 s and is not renewed, and two role grants (up to 15 s per
   * write, 8 s per read) already ran. A namespace not reached in time is `deferred` and the grant completes. The app
   * never waits for `Registered` (Microsoft advises against blocking on `Registering`).
   *
   * Reconciliation, not exactly-once: every dispatch is preceded by a read and a fenced checkpoint; registering an
   * already registered namespace is harmless. A request whose answer is lost is `sent-outcome-unknown` — it may
   * have been accepted. A checkpoint failure (cancellation, lost lease, superseded target) stops any NEW dispatch;
   * a request already past its last check may still land, and the record says so.
   */
  private async registerProviders(subscriptionId: string, token: string, step: ExpressProviderStep): Promise<ExpressProviderResultV1[]> {
    const deadline = Math.min(Date.now() + 20_000, step.leaseUntil.getTime() - 15_000);
    const results: ExpressProviderResultV1[] = [];
    // Build review R6A1-B3 — the deadline bounds the CHECKPOINTS too: every record is given the time left as its budget
    // (the service enforces it on the fence reads and the database write). Once a record misses its budget, or no time
    // is left, the journal CLOSES: nothing more is recorded, read or sent, and the remaining namespaces are `deferred`.
    // Two records may run past the deadline, each bounded by the same small floor (`DISPATCH_RECORD_FLOOR_MS`): that of a
    // request ALREADY SENT (losing it would hide a dispatch) and that of a request KNOWN NOT SENT after its fenced step
    // (losing it would leave "may have been sent" open for nothing — review R19A-B1).
    let journalOpen = true;
    for (const namespace of step.namespaces) {
      const now = () => new Date().toISOString();
      /**
       * Journal one entry within its budget. `fenced` is the pre-dispatch checkpoint. `dispatched` (a request already
       * sent) and `settle` (a request KNOWN not sent after a fenced step — review R19A-B1) keep a small floor past the
       * deadline and are written even after the journal closed: leaving either unrecorded would misstate what happened.
       * Returns `written`, `skipped` (never attempted: no time left) or `timed-out` (attempted; it MAY have landed).
       */
      const journal = async (entry: ExpressProviderJournalEntryV1, kind: 'plain' | 'fenced' | 'dispatched' | 'settle'): Promise<'written' | 'skipped' | 'timed-out'> => {
        const floored = kind === 'dispatched' || kind === 'settle';
        if (!journalOpen && !floored) return 'skipped';
        const left = deadline - Date.now();
        // R21A-D1: the floor is an ABSOLUTE end (deadline + floor), not a fresh 3 s per record.
        const budget = floored ? deadline + DISPATCH_RECORD_FLOOR_MS - Date.now() : kind === 'fenced' ? left - POST_MIN_MS : left;
        if (budget <= 0) { journalOpen = false; return 'skipped'; }
        try {
          await step.checkpoint(entry, kind === 'fenced', budget);
          return 'written';
        } catch (err) {
          // A fence refusal (cancellation, lease, takeover) still stops the grant. A write that timed out, or that was
          // sent and failed otherwise (R21A-D2), MAY have landed: the journal closes and a fenced step gets settled.
          if (!(err instanceof ProviderStepDeadline) && !(err instanceof ProviderCheckpointUncertain)) throw err;
          journalOpen = false;
          return 'timed-out';
        }
      };
      const entryOf = (over: Partial<ExpressProviderJournalEntryV1>): ExpressProviderJournalEntryV1 => ({ kind: 'provider-registration',
        subscriptionId, namespace, observedState: 'unreadable', observedAt: now(), observedBy: 'administrator', dispatch: 'none',
        outcome: 'unknown', at: now(), ...over });
      const record = async (over: Partial<ExpressProviderJournalEntryV1>, kind: 'plain' | 'dispatched' | 'settle' = 'plain'): Promise<ExpressProviderJournalEntryV1> => {
        const entry = entryOf(over);
        await journal(entry, kind);
        return entry;
      };
      const finish = (e: ExpressProviderJournalEntryV1) => results.push({ namespace, subscriptionId, observedState: e.observedState,
        outcome: e.outcome, dispatch: e.dispatch, observedAt: e.observedAt, observedBy: e.observedBy, asOf: e.at,
        ...(e.retryNotBefore ? { retryNotBefore: e.retryNotBefore } : {}) });

      if (!journalOpen || deadline - Date.now() < 9_000) { finish(await record({ outcome: 'deferred' })); continue; }
      let observed: { state: ProviderObservedStateV1; status: number | null };
      const readAt = now();
      try { observed = await this.readProviderState(subscriptionId, namespace, token, Math.min(8_000, deadline - Date.now())); }
      catch { observed = { state: 'unreadable', status: null }; }
      if (observed.status === 401) { finish(await record({ outcome: 'refused-unauthorized' })); continue; }
      if (observed.state === 'Registered') { finish(await record({ observedState: 'Registered', observedAt: readAt, outcome: 'registered' })); continue; }
      if (observed.state === 'Registering') { finish(await record({ observedState: 'Registering', observedAt: readAt, outcome: 'registering' })); continue; }
      // Someone in Azure is unregistering it: recorded and left alone, never fought.
      if (observed.state === 'Unregistering') { finish(await record({ observedState: 'Unregistering', observedAt: readAt, outcome: 'unknown' })); continue; }
      // No valid read → no dispatch, and the line says "status unavailable", never "not registered".
      if (observed.state === 'unreadable') { finish(await record({ outcome: 'unavailable' })); continue; }

      const seen = { observedState: 'NotRegistered' as const, observedAt: readAt };
      const prior = step.prior[namespace];
      if (prior?.retryNotBefore && Date.parse(prior.retryNotBefore) > Date.now()
        && prior.subscriptionId.toLowerCase() === subscriptionId.toLowerCase()) {
        finish(await record({ ...seen, outcome: 'throttled', retryNotBefore: prior.retryNotBefore }));
        continue;
      }
      if (deadline - Date.now() < POST_MIN_MS) { finish(await record({ ...seen, outcome: 'deferred' })); continue; }

      // Fenced: owner, target lease, cancellation. Not recorded within its budget → nothing is sent.
      // `before-dispatch` (R7A-B3): if nothing is recorded after this step, every reader treats the request as "may have
      // been sent" — so a lost answer, or a lost record of it, never reads as "not sent".
      const fenced = await journal(entryOf({ ...seen, outcome: 'not-registered', stage: 'before-dispatch' }), 'fenced');
      if (fenced !== 'written') {
        // Nothing is sent. If the fenced step was attempted it MAY have landed, so settle it as known-not-sent (R19A-B1).
        finish(await record({ ...seen, outcome: 'deferred', ...(fenced === 'timed-out' ? { stage: 'not-dispatched' as const } : {}) },
          fenced === 'timed-out' ? 'settle' : 'plain'));
        continue;
      }
      // The checkpoint awaited the database: re-derive the remainder AFTER it, so a slow checkpoint can never carry a
      // dispatch past the step's absolute deadline with a timeout computed before it.
      const remaining = deadline - Date.now();
      // Stopped after the fenced step without sending: `not-dispatched` settles it, so readers do not keep "may have
      // been sent" open (R9).
      if (remaining < POST_MIN_MS) { finish(await record({ ...seen, outcome: 'deferred', stage: 'not-dispatched' }, 'settle')); continue; }
      try {
        assertExpressGrantAllowed(`register ${namespace} on subscription ${subscriptionId}`);
      } catch (err) {
        // Known NOT sent (review R18A1-B1): settle the fenced step before the refusal stops the grant, so recovery does
        // not keep "may have been sent" open for a request that never left.
        await record({ ...seen, outcome: 'deferred', stage: 'not-dispatched' }, 'settle');
        throw err;
      }
      let res: Response;
      try {
        res = await armFetch(`https://management.azure.com/subscriptions/${subscriptionId}/providers/${namespace}/register?api-version=2021-04-01`,
          token, { method: 'POST', signal: AbortSignal.timeout(Math.min(15_000, remaining)) });
      } catch {
        // The request may have reached Azure before the answer was lost: it MAY have been accepted.
        finish(await record({ ...seen, dispatch: 'sent-outcome-unknown', outcome: 'unknown' }, 'dispatched'));
        continue;
      }
      const body = await res.json().catch(() => null);
      const answer = classifyRegisterAnswer(res.status, body, res.headers.get('retry-after'), new Date());
      // A readable 2xx state is a NEW observation; an unreadable answer leaves the last valid observation (the read)
      // as it was, with its own time.
      const observation = answer.observedState === 'unreadable' ? seen : { observedState: answer.observedState, observedAt: now() };
      finish(await record({ ...observation, dispatch: 'sent', outcome: answer.outcome,
        ...(answer.retryNotBefore ? { retryNotBefore: answer.retryNotBefore.toISOString() } : {}) }, 'dispatched'));
    }
    return results;
  }

  /** GET one provider's registration state. Throws on transport failure; a non-2xx is `unreadable` with its status. */
  private async readProviderState(subscriptionId: string, namespace: string, token: string, timeoutMs: number):
    Promise<{ state: ProviderObservedStateV1; status: number | null }> {
    const res = await armFetch(`https://management.azure.com/subscriptions/${subscriptionId}/providers/${namespace}?api-version=2021-04-01`,
      token, { signal: AbortSignal.timeout(Math.max(1_000, timeoutMs)) });
    if (!res.ok) return { state: 'unreadable', status: res.status };
    return { state: observedStateOf(await res.json().catch(() => null)), status: res.status };
  }

  /** One role: author the definition, assign it, then read the assignment back and insist it is the one we meant. */
  private async grantOne(
    scope: string,
    spec: RoleDefinitionSpec,
    principalId: string,
    token: string,
    progress?: (entry: ExpressGrantJournalEntryV2, beforeWrite: boolean) => Promise<void>,
  ): Promise<{ roleDefinitionId: string; assignmentId: string }> {
    /**
     * The definition's GUID is DERIVED from what the role IS, exactly like the assignment's and for the same
     * reason: a fresh GUID would make a retry author a SECOND custom role with the same contents, leaving a
     * duplicate in the customer's directory that neither of us can tell apart afterwards.
     */
    const roleGuid = assignmentIdFor(scope, 'role-definition', spec.roleName);
    const roleDefinitionId = `${scope}/providers/Microsoft.Authorization/roleDefinitions/${roleGuid}`;

    const assignmentId = assignmentIdFor(scope, principalId, roleDefinitionId);
    const asgPath = `${scope}/providers/Microsoft.Authorization/roleAssignments/${assignmentId}`;
    const assignmentUrl = `https://management.azure.com${asgPath}?api-version=2022-04-01`;
    const definitionUrl = `https://management.azure.com${roleDefinitionId}?api-version=2022-04-01`;
    const prior = await this.readOptional<{properties?: {scope?: string;principalId?: string;roleDefinitionId?: string}}>(assignmentUrl, token);
    if (prior && !grantMatches(prior.properties ?? null, {scope, principalId, roleDefinitionId})) throw new ExpressGrantError('refused', 'role-assignment', 'an existing assignment has a different identity', 'grant-identity-mismatch');
    const entry: ExpressGrantJournalEntryV2 = { key: assignmentId, scope, roleDefinitionId, assignmentId, principalId,
      stage: 'planned', ownership: prior ? 'preexisting' : 'unknown', at: new Date().toISOString() };
    const checkpoint = async (stage: ExpressGrantJournalEntryV2['stage'], before: boolean) => {
      await progress?.({...entry, stage, at:new Date().toISOString()}, before);
    };
    await checkpoint('planned', true);
    const def = await this.readOptional<{properties?: {permissions?: Array<{actions?: string[];notActions?: string[];dataActions?:string[];notDataActions?:string[]}>;assignableScopes?: string[]}}>(definitionUrl, token);
    if (def) {
      const p = def.properties;
      const same = (a: readonly string[] = [], b: readonly string[] = []) => JSON.stringify([...a].map(x=>x.toLowerCase()).sort()) === JSON.stringify([...b].map(x=>x.toLowerCase()).sort());
      if (p?.permissions?.length !== 1 || (p.permissions[0].dataActions?.length ?? 0) > 0 || (p.permissions[0].notDataActions?.length ?? 0) > 0 || !same(p.permissions[0].actions, spec.actions) || !same(p.permissions[0].notActions, spec.notActions) || !same(p.assignableScopes, spec.assignableScopes)) {
        throw new ExpressGrantError('refused','role-definition','the existing role definition differs from the approved preview');
      }
    } else {
      // The lookup awaited Azure: cancellation or a lost lease can happen after the earlier checkpoint.
      // Fence again at dispatch so a stale owner cannot start another cloud write after that read.
      await checkpoint('planned', true);
      assertExpressGrantAllowed(`express role definition at ${scope}`);
      this.insist(await this.put(definitionUrl, token, {properties: {roleName:spec.roleName,description:spec.description,
        type:'CustomRole',permissions:[{actions:[...spec.actions],notActions:[...spec.notActions]}],assignableScopes:[...spec.assignableScopes]}}), 'role-definition','authoring the role');
      await checkpoint('definition-written', false);
      const written = await this.get<{properties?:{permissions?:Array<{actions?:string[];notActions?:string[];dataActions?:string[];notDataActions?:string[]}>;assignableScopes?:string[]}}>(definitionUrl,token);
      const same = (a:readonly string[] = [], b:readonly string[] = []) => JSON.stringify([...a].map(x=>x.toLowerCase()).sort())===JSON.stringify([...b].map(x=>x.toLowerCase()).sort());
      if (written.properties?.permissions?.length!==1 || (written.properties.permissions[0].dataActions?.length ?? 0)>0 || (written.properties.permissions[0].notDataActions?.length ?? 0)>0 || !same(written.properties.permissions[0].actions,spec.actions) ||
          !same(written.properties.permissions[0].notActions,spec.notActions) || !same(written.properties.assignableScopes,spec.assignableScopes)) {
        throw new ExpressGrantError('refused','role-definition','role definition read-back differs from the approved actions');
      }
    }
    if (!prior) {
      await checkpoint('planned', true);
      assertExpressGrantAllowed(`express role assignment at ${scope}`);
      const result = await this.put(assignmentUrl, token, {properties:{roleDefinitionId,principalId,principalType:'ServicePrincipal'}});
      this.insist(result,'role-assignment','assigning the role');
      // A 200/409 may have raced a preexisting assignment; never claim ownership without a creation response.
      entry.ownership = result.ok && result.created ? 'created' : 'preexisting';
      await checkpoint('assignment-written', false);
    }
    const observed = await this.get<{properties?: {scope?:string;principalId?:string;roleDefinitionId?:string}}>(assignmentUrl,token);
    if (!grantMatches(observed.properties ?? null,{scope,principalId,roleDefinitionId})) throw new ExpressGrantError('refused','role-assignment','grant read-back did not match the approved identity and scope','grant-identity-mismatch');
    await checkpoint('verified', false);

    return { roleDefinitionId, assignmentId };
  }

  /**
   * Turn a verdict into either a return or a TYPED failure.
   *
   * Typed, not merely worded, because the caller has to tell "Azure said no" from "we could not reach Azure" and
   * those go to different places: a refusal is something the customer must act on, an outage is something they
   * should retry. That decision used to be made by matching substrings in the message — and the moment this
   * adapter started producing real messages, two of them missed: `roleassignment` does not appear in "role
   * assignments", so a genuine permission refusal would have been reported to the customer as an outage. A
   * classification that depends on how a sentence happens to be phrased is not a classification.
   */
  private insist(v: GrantVerdict, stage: ExpressGrantStage, what: string): void {
    if (v.ok) return;
    if (v.kind === 'throttled') {
      throw new ExpressGrantError('throttled', stage, `Azure asked us to slow down while ${what} (retry in ${Math.round(v.retryAfterMs / 1000)}s)`);
    }
    if (v.kind === 'forbidden') {
      throw new ExpressGrantError('refused', stage, `the administrator is not allowed to write here — ${what} was refused`);
    }
    throw new ExpressGrantError(v.status >= 500 ? 'unreachable' : 'refused', stage, `Azure refused ${what} (${v.status})`);
  }

  private async put(url: string, token: string, body: unknown): Promise<GrantVerdict> {
    let res: Response;
    try {
      res = await armFetch(url, token, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15_000), // longer than a read: ARM's authorization plane is slower
      });
    } catch (err) {
      // By KIND, never by message — the same rule the reads follow: the text carries the URL and whatever the far
      // end put in it, and this string reaches a log a token must never reach.
      throw new ExpressGrantError(
        'unreachable', 'transport',
        `could not reach Azure to write the grant (${(err as Error)?.name === 'TimeoutError' ? 'timed out' : 'failed'})`,
      );
    }
    // The body is read ONLY to tell `RoleAssignmentExists` from a real conflict; nothing else in it is trusted.
    const parsed = res.ok ? null : await res.json().catch(() => null);
    return readGrantResponse(res.status, parsed, res.headers.get('retry-after'));
  }

  /**
   * The signer's effective permission rows at subscription scope, or null when they cannot be read confidently.
   * Both answers derived from them — "may write roles" (blocking) and "may register a provider" (advisory) — are
   * ADVISORY to Azure, which still enforces conditions and denies on every write. NotActions subtracts only from its
   * own row; another role may legitimately grant the same operation.
   */
  private async permissionRows(subscriptionId: string, token: string): Promise<EffectivePermissionSet[] | null> {
    try {
      const permissions = await this.pages<EffectivePermissionSet>(
        `https://management.azure.com/subscriptions/${subscriptionId}/providers/Microsoft.Authorization/permissions?api-version=2022-04-01`,
        token,
      );
      if (!permissions.length || permissions.some(row => !row ||
        ['actions', 'notActions', 'dataActions', 'notDataActions'].some(key => {
          const values = row[key as keyof EffectivePermissionSet];
          return values !== undefined && (!Array.isArray(values) || values.some(value => typeof value !== 'string' || !value.trim()));
        }))) return null;
      return permissions;
    } catch {
      return null;
    }
  }

  private async readOptional<T>(url: string, token: string): Promise<T | null> {
    let response: Response;
    try { response = await armFetch(url, token, {signal:AbortSignal.timeout(8000)}); }
    catch (err) { throw new ExpressGrantError('unreachable','transport',`Azure reconciliation ${(err as Error)?.name === 'TimeoutError' ? 'timed out' : 'is unavailable'}`); }
    if (response.status === 404) return null;
    if (!response.ok) throw new ExpressGrantError(response.status >= 500 ? 'unreachable' : 'refused','transport','Azure could not reconcile the existing grant');
    return await response.json() as T;
  }

  private async get<T>(url: string, token: string): Promise<T> {
    let res: Response;
    try {
      res = await armFetch(url, token, {
        signal: AbortSignal.timeout(8000), // never hang a customer's browser on Azure's edge (§3.4)
      });
    } catch (err) {
      // By KIND, never by message: a fetch error's text carries the URL and whatever the far end put in it, and
      // this string reaches a log a token must never reach.
      throw new Error(`could not reach Azure (${(err as Error)?.name === 'TimeoutError' ? 'timed out' : 'failed'})`);
    }
    if (!res.ok) {
      /**
       * Classified, not echoed. Azure's error bodies are verbose and can quote the request — including headers in
       * some shapes — so only the status becomes a message, and the three that mean different things to an
       * operator are named. 401 in particular is the token having expired mid-wizard, which is a recoverable
       * situation rather than a failure of the customer's setup.
       */
      const kind = res.status === 401 ? 'the administrator\'s authorisation has expired'
        : res.status === 403 ? 'the administrator does not have permission to read this'
          : `Azure refused the read (${res.status})`;
      throw new Error(kind);
    }
    return await res.json() as T;
  }
}
