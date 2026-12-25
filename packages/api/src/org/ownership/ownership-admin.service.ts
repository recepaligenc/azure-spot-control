/**
 * ABANDON and OVERRIDE (design/MULTI-TENANT-DESIGN.md §13.6.7, build step 4).
 *
 * ABANDON — an org-admin ends an UNFINISHED operation of their own organization when it has no unresolved write and no
 * attempt running. It does not delete blindly: it takes the operation over like any successor, READS Azure, and settles
 * the operation to what Azure shows (the table of §13.6.7), with an audit row naming the actor.
 *
 * OVERRIDE — a PLATFORM operator resolves a write that can never resolve (its cloud account is deleted or unusable) to
 * `unknown-abandoned`, with the account's state as evidence; the operation then becomes abandonable by the org-admin.
 * Without it such a write would block the VM for every organization.
 *
 * Neither writes anything to Azure. Both are mutating routes: CSRF, role, an audit row, and the §2 core 1 negative tests
 * (`test/ownership-admin-adversarial.e2e-spec.ts`). A document of another organization is NEVER distinguishable from an
 * absent one (404, nothing disclosed).
 */
import { ConflictException, Inject, Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import type { ClientSession } from 'mongodb';
import type { OwnershipAbandonResultV1, OwnershipOverrideResultV1 } from '@idlezero/contracts';
import { BillingAdmissionService } from '../../billing/billing-admission.service';
import { AzureComputeService } from '../../azure/azure-compute.service';
import { safeAzureMessage } from '../../azure/azure-error';
import { TAG, resourceGroupFromId } from '../../azure/vm-tags';
import { isBlankTagValue, tagValues, vmBelongsToOrgAccount } from '../../azure/spot-org-gate';
import { MongoAccountsRepo } from '../repos/accounts.repo';
import { MongoAuditRepo } from '../repos/audit.repo';
import { MongoVmsRepo } from '../repos/vms.repo';
import { MtAzureCredentialFactory } from '../mt-reconcile/mt-azure-credential.factory';
import { classifyMtAccountHealth } from '../mt-accounts/mt-account-health';
import { trustedScopeFromContext } from '../trusted-org-scope';
import type { OrgContext } from '../org.service';
import { OrgStore } from '../org-store';
import { OwnershipRepo } from './ownership.repo';
import { OperationLostError } from './ownership-fence';
import { UNRESOLVED_WRITE_STATES, isUnresolvedWrite, leaseIsLive, type ClaimView, type OpRecord } from './ownership-record';
import { OwnershipOperationsService, observeVm, requestWords } from './ownership-operations.service';
import { sessionOf, updateEntryStage } from './ownership-ledger';
import { BOX_ADDRESS_PORT, releaseDeletedBoxAddresses, type BoxAddressPort } from '../mt-domains/box-address.port';

/** The VM grammar of an abandon / override path parameter — the same one adopt enforces (400 otherwise). */
export const VM_ARM_ID = /^\/subscriptions\/[^/]+\/resourceGroups\/[^/]+\/providers\/Microsoft\.Compute\/virtualMachines\/[^/]+$/i;

@Injectable()
export class OwnershipAdminService {
  private readonly log = new Logger(OwnershipAdminService.name);

  constructor(
    private readonly repo: OwnershipRepo,
    private readonly ops: OwnershipOperationsService,
    private readonly accounts: MongoAccountsRepo,
    private readonly creds: MtAzureCredentialFactory,
    private readonly compute: AzureComputeService,
    private readonly vms: MongoVmsRepo,
    private readonly audit: MongoAuditRepo,
    private readonly admissions: BillingAdmissionService,
    private readonly stores: OrgStore,
    /**
     * UI-F-012: a release that an abandon finishes gives up the box's wake addresses (`BOX_ADDRESS_PORT`, the @Global
     * MtBoxAddressModule — OwnershipModule never imports MtDomainsModule, see box-address.port.ts). @Optional and LAST, so a
     * hand-built instance keeps compiling; without it the abandon still finishes and says so in a warning.
     */
    @Optional() @Inject(BOX_ADDRESS_PORT) private readonly boxAddress?: BoxAddressPort,
  ) {}

  // ── abandon (org-admin) ─────────────────────────────────────────────────────────────────────────────────────────────

  async abandon(ctx: OrgContext, azureId: string, actor: string): Promise<OwnershipAbandonResultV1> {
    if (!VM_ARM_ID.test(azureId)) throw new NotFoundException('no unfinished operation for this VM'); // the controller's pipe answers 400 first; this guards a direct caller
    const doc = await this.repo.get(azureId);
    // another organization's document, an absent one and one with no operation all read the same: nothing to abandon
    if (!doc || doc.orgId !== ctx.orgId || doc.state !== 'op' || !doc.op) throw new NotFoundException('no unfinished operation for this VM');
    if (doc.legacy) throw this.ops.conflict('ownership-write-unconfirmed', 'this operation was left by an older version of the app — retry the adoption once so the app can take it over; it cannot be abandoned before that', { id: doc.op.id, request: doc.op.request }, null);
    const op = doc.op;
    const held = { id: op.id, request: op.request };
    if (leaseIsLive(op, new Date())) throw this.ops.conflict('ownership-op-in-progress', `${requestWords(op.request)} is running for this VM (operation ${op.id}) — it cannot be abandoned while an attempt works on it`, held);
    if (op.writes.some(isUnresolvedWrite)) throw this.ops.unconfirmed(held);

    const acct = await this.accounts.get(ctx, doc.accountId ?? '');
    // take the operation over like any successor: from here on this request holds the attempt
    const taken = await this.repo.takeover({ orgId: ctx.orgId, accountId: doc.accountId ?? '', attempt: `att-abandon-${op.id}-${Date.now().toString(36)}` }, { action: 'takeover', observed: { ...doc, op } });
    if (!taken?.op) throw this.ops.conflict('ownership-op-in-progress', `the operation changed while it was being abandoned (operation ${op.id}) — retry`, held);
    const session = sessionOf(taken);
    const key = () => ({ id: session.id, orgId: session.orgId, opId: session.opId, attempt: session.attempt, step: session.step });
    await this.audit.prepare(ctx);
    await this.admissions.prepare(ctx.orgId);
    const rg = resourceGroupFromId(doc.azure.resourceId);
    const name = doc.azure.name;
    const azureIdLc = doc.azure.resourceId;
    const shownId = (await this.vms.getByAzureIdAnyCase(ctx, azureId))?.azureId ?? azureId; // the audit rows spell the id the way the box timeline does
    const fact = (detail: string) => async (s: ClientSession) => { await this.audit.append(ctx, { actorUserId: actor, action: 'ownership-abandon', detail, vmAzureId: shownId, providerEventId: `op:${op.id}:abandon` }, s); };
    const endAttempt = async () => { // leave the operation unfinished and takeover-able, as it was
      try { const o = await this.repo.fencedStep(key(), { kind: 'step', update: { $set: { 'op.attempt': 'none' } } }); session.step = o.step; } catch (e) { if (!(e instanceof OperationLostError)) throw e; }
    };
    const finish = async (to: 'confirmed' | 'released', outcome: string, ...writes: Array<(s: ClientSession) => Promise<void>>) => {
      await this.repo.terminal(key(), to, outcome, async (s) => { for (const w of writes) await w(s); });
    };
    const restore = async (reason: string, ...writes: Array<(s: ClientSession) => Promise<void>>) => {
      await this.repo.fail(key(), reason, async (s) => { for (const w of writes) await w(s); });
    };
    const refuse = async (why: string): Promise<never> => {
      await endAttempt();
      throw this.ops.conflict('ownership-op-in-progress', `${why} (operation ${op.id})`, held);
    };

    // READ Azure; an unreadable VM is a distinct case in the table
    let account: Awaited<ReturnType<MongoAccountsRepo['list']>>[number] | null = acct;
    let ref: Awaited<ReturnType<MtAzureCredentialFactory['toAccountRef']>> | null = null;
    if (account) {
      try { ref = await this.creds.toAccountRef(trustedScopeFromContext(ctx), account); } catch (e) { this.log.warn(`abandon ${azureIdLc}: the account credential could not be built: ${safeAzureMessage(e)}`); ref = null; }
    } else { account = null; }

    if (op.request === 'release') return this.abandonRelease({ ctx, doc, op, ref, account, rg, name, shownId, fact, finish, restore, refuse });

    // adopt / readopt / repair
    let fresh: Awaited<ReturnType<typeof observeVm>> | null = null;
    if (ref && account) {
      try { fresh = await observeVm(this.compute, ref, rg, name, account.spOrgNonce); } catch (e) { this.log.warn(`abandon ${azureIdLc}: Azure could not be read: ${safeAzureMessage(e)}`); }
    }
    if (!fresh) return refuse('Azure cannot be read for this VM right now, so the operation cannot be settled to what Azure shows');
    const claimLanded = op.writes.some((w) => w.kind === 'vm-tags-merge' && (w.state === 'landed' || w.state === 'verified' || (w.state === 'resolved-settled' && (w.evidence as { observed?: string } | undefined)?.observed === 'ours')));
    const unstamped = op.writes.filter((w) => (w.kind === 'disk-tags' || w.kind === 'ip-tags') && w.state !== 'verified' && w.state !== 'landed')
      .map((w) => w.resourceId.split('/').pop()).filter((x): x is string => !!x);
    const kind = op.kind ?? 'adopt';
    if (fresh.observed === 'ours') {
      const note = unstamped.length ? `; not stamped (a later adopt request repairs them): ${[...new Set(unstamped)].join(', ')}` : '';
      await finish('confirmed', 'abandoned',
        fact(`${requestWords(op.request)} of ${name} abandoned by an org-admin — Azure shows the VM as ours, so it is confirmed${note}`),
        async (s) => { await this.admissions.discovered(ctx.orgId, azureIdLc, undefined, s); });
      return { operationId: op.id, settledTo: 'confirmed' };
    }
    if (kind === 'repair' || !claimLanded) {
      await restore('abandoned by an org-admin',
        fact(`${requestWords(op.request)} of ${name} abandoned by an org-admin — Azure shows ${fresh.observed === 'unmanaged' ? 'the VM unmanaged' : 'the VM is not ours'} and no claim landed, so the record is back to what it was`),
        ...(kind === 'adopt' && op.admissionId ? [async (s: ClientSession) => { await this.admissions.finishResource(ctx.orgId, 'adopt', azureIdLc, 'definitely-not-created', s); }] : []));
      return { operationId: op.id, settledTo: 'prior-shape' };
    }
    return refuse('a claim write landed earlier but Azure no longer shows the VM as ours — the app cannot settle that by itself; contact support');
  }

  private async abandonRelease(a: {
    ctx: OrgContext; doc: ClaimView; op: OpRecord; ref: Awaited<ReturnType<MtAzureCredentialFactory['toAccountRef']>> | null;
    account: { spOrgNonce: string } | null; rg: string; name: string; shownId: string;
    fact: (detail: string) => (s: ClientSession) => Promise<void>;
    finish: (to: 'confirmed' | 'released', outcome: string, ...w: Array<(s: ClientSession) => Promise<void>>) => Promise<void>;
    restore: (reason: string, ...w: Array<(s: ClientSession) => Promise<void>>) => Promise<void>;
    refuse: (why: string) => Promise<never>;
  }): Promise<OwnershipAbandonResultV1> {
    const { ctx, doc, op, ref, account, rg, name } = a;
    const mirrorId = op.target.mirrorId;
    const removeMirror = async (s: ClientSession) => { if (mirrorId) await this.vms.removeInSession(ctx, mirrorId, s); };
    // UI-F-012: once the release's terminal step (with the mirror removal) has committed, the box has left management and its
    // wake addresses go with it — with the ctx the abandon audits with, under the id spelled as the box row spelled it. Never throws.
    const releaseAddresses = () => releaseDeletedBoxAddresses(this.boxAddress, ctx, a.shownId, `abandon release ${op.id}`, this.log);
    let live: Awaited<ReturnType<AzureComputeService['getVmIdentityTags']>> | undefined;
    if (ref) {
      try { live = await this.compute.getVmIdentityTags(ref, rg, name); } catch (e) { this.log.warn(`abandon release ${doc._id}: Azure could not be read: ${safeAzureMessage(e)}`); }
    }
    if (live === undefined) {
      // unreadable (account gone, no permission): a release finishes locally; Azure is NOT changed
      await a.finish('released', 'released-azure-not-changed', a.fact(`release of ${name} abandoned by an org-admin — Azure could not be read, so it was released locally and Azure was not changed; its tags may remain`), removeMirror);
      await releaseAddresses();
      return { operationId: op.id, settledTo: 'released-azure-not-changed' };
    }
    const recorded = doc.azure.instanceId;
    const replaced = !!live && (live.azureId.toLowerCase() !== doc.azure.resourceId.toLowerCase() || (!!recorded && !!live.instanceId && recorded.toLowerCase() !== live.instanceId.toLowerCase()));
    const managedBy = live ? tagValues(live.tags, TAG.managedBy).some((v) => !isBlankTagValue(v)) : false;
    if (!live || replaced || !managedBy) {
      const what = !live ? 'the VM is gone' : replaced ? 'a different machine lives at this address (it was not touched)' : 'its managedBy tag is gone';
      await a.finish('released', !live ? 'vm-gone' : replaced ? 'vm-replaced' : 'released', a.fact(`release of ${name} abandoned by an org-admin — ${what}, so it finished as a release`), removeMirror);
      await releaseAddresses();
      return { operationId: op.id, settledTo: 'released' };
    }
    // still managed
    if (account && live && vmBelongsToOrgAccount({ name, tags: live.tags }, account.spOrgNonce).ok) {
      await a.finish('confirmed', 'abandoned', a.fact(`release of ${name} abandoned by an org-admin — the VM is still managed, so it stays as it was and the box record is kept`));
      return { operationId: op.id, settledTo: 'confirmed' };
    }
    return a.refuse('the VM carries a managedBy tag that is not this organization\'s — the app cannot settle the release by itself; contact support');
  }

  // ── override (platform operator) ────────────────────────────────────────────────────────────────────────────────────

  /**
   * Resolve the unresolvable writes of one operation to `unknown-abandoned`, evidence = the account's stored state.
   * Allowed only when the operation's account is deleted or unusable (stored credential health `token-error` /
   * `secret-expired` / `role-blocked`) and no attempt is running. No Azure call, no credential built: the evidence is
   * what the app has recorded about the account. The audit row goes into the owning organization's log and names the operator.
   */
  async override(operatorUserId: string, azureId: string): Promise<OwnershipOverrideResultV1> {
    if (!VM_ARM_ID.test(azureId)) throw new NotFoundException('no unresolved ownership write for this VM');
    const doc = await this.repo.get(azureId);
    if (!doc || doc.state !== 'op' || !doc.op) throw new NotFoundException('no unresolved ownership write for this VM');
    if (doc.legacy) throw new ConflictException('this operation was left by an older version of the app and carries no stored write to resolve');
    const op = doc.op;
    const unresolved = op.writes.filter((w) => UNRESOLVED_WRITE_STATES.includes(w.state));
    if (unresolved.length === 0) throw new NotFoundException('no unresolved ownership write for this VM');
    if (leaseIsLive(op, new Date())) throw this.ops.conflict('ownership-op-in-progress', `an attempt is running for operation ${op.id}`, op);
    const stored = await this.stores.for(doc.orgId).collection('accounts').findOne({ _id: doc.accountId } as never) as
      { source: 'wif' | 'sp-cert' | 'sp-secret' | 'express-app'; lastError: string | null; lastTokenOkAt: Date | null; secretExpiresAt: Date | null; lastRoleError?: string | null } | null;
    let evidence: { account: 'deleted' | 'unusable'; health?: string };
    if (!stored) evidence = { account: 'deleted' };
    else {
      const health = classifyMtAccountHealth({ source: stored.source, lastError: stored.lastError ?? null, lastTokenOkAt: stored.lastTokenOkAt ?? null, secretExpiresAt: stored.secretExpiresAt ?? null, lastRoleError: stored.lastRoleError ?? null }, Date.now());
      if (health.status !== 'token-error' && health.status !== 'secret-expired' && health.status !== 'role-blocked') {
        throw new ConflictException('the cloud account of this VM is available — the write resolves by itself after its quiet window, so the override is refused');
      }
      evidence = { account: 'unusable', health: health.status };
    }
    const session = sessionOf(doc);
    const inUnresolved = { $in: ['$$w.state', [...UNRESOLVED_WRITE_STATES]] };
    const orgCtx: OrgContext = { userId: operatorUserId, orgId: doc.orgId, role: 'platform', subtreeIds: [doc.orgId] };
    await this.audit.prepare(orgCtx);
    try {
      for (const w of unresolved) {
        const out = await this.repo.fencedStep(
          { id: session.id, orgId: session.orgId, opId: session.opId, attempt: session.attempt, step: session.step },
          { kind: 'step', requireStaleLeaseAt: op.renewedAt, update: [updateEntryStage(w.seq, { state: 'unknown-abandoned', resolvedAt: '$$NOW', evidence: { $literal: evidence } }, inUnresolved)] },
          async (s) => {
            // The earlier health read is only preflight. A recovery before this transaction
            // must roll back both the ledger change and audit; an existing account is also
            // WRITTEN so concurrent health repair conflicts with this same transaction.
            const current = await this.stores.for(doc.orgId).collection('accounts').findOne({ _id: doc.accountId } as never, { session: s }) as typeof stored;
            const health = current ? classifyMtAccountHealth({ source: current.source, lastError: current.lastError ?? null,
              lastTokenOkAt: current.lastTokenOkAt ?? null, secretExpiresAt: current.secretExpiresAt ?? null,
              lastRoleError: current.lastRoleError ?? null }, Date.now()).status : undefined;
            if (current ? evidence.account !== 'unusable' || health !== evidence.health : evidence.account !== 'deleted') {
              throw new ConflictException('the cloud account state changed while override was being checked — retry');
            }
            if (current) {
              const accountFence = await this.stores.for(doc.orgId).collection('accounts').updateOne({ _id: doc.accountId } as never,
                { $currentDate: { ownershipOverrideCheckedAt: true } }, { session: s });
              if (accountFence.matchedCount !== 1) throw new ConflictException('the cloud account changed while override was being checked — retry');
            }
            await this.audit.append(orgCtx, {
              actorUserId: `platform:${operatorUserId}`, action: 'ownership-override', vmAzureId: azureId,
              detail: `a platform operator resolved the unresolvable tag write #${w.seq} (${w.kind}) of operation ${op.id} to "unknown-abandoned" — the cloud account is ${evidence.account === 'deleted' ? 'deleted' : `unusable (${evidence.health})`}; Azure was not changed`,
              providerEventId: `op:${op.id}:override:${w.seq}`,
            }, s);
          },
        );
        session.step = out.step;
      }
    } catch (err) {
      if (err instanceof OperationLostError) throw this.ops.conflict('ownership-op-in-progress', `operation ${op.id} changed or renewed while override was being checked`, op);
      throw err;
    }
    return { operationId: op.id, abandonedWrites: unresolved.length };
  }
}
