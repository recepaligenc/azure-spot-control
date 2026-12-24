import { ConflictException, Injectable, Logger } from '@nestjs/common';
import type { ClientSession } from 'mongodb';
import { BillingService } from './billing.service';
import { OrgService } from '../org/org.service';
import { OrgStore } from '../org/org-store';
import { BillingAdmissionRepo, type BillingAdmissionRoot, type ManagedAdmission } from './billing-admission.repo';

export const MANAGED_USAGE_ACTIONS = [
  'vm.create', 'clone', 'adopt', 'adopt-repair', 'start', 'stop', 'deallocate', 'delete', 'release',
  'power.start', 'power.stop', 'reconcile-start', 'reconcile-stop',
  'schedule-change', 'run-command', 'set-project', 'quota-increase', 'evicted', 'recovered',
  'quarantined', 'unquarantined', 'external-resize', 'power-failed', 'capacity-blocked', 'quota-blocked',
  // Taking a quarantined box back into management is use, exactly as adopt/unquarantined are (ownership protocol, 2026-10-27).
  're-adopt',
] as const;
export const OBSERVE_ACTIONS = ['observe.start', 'observe.reactivate', 'observe.stop', 'observe.release', 'observe.scope'];
/**
 * Ownership-protocol BOOKKEEPING rows (design §13): a refusal, an unconfirmed/settled tag write, an abandon or an
 * override records what the app did about a claim, never that the organization used the box — so they neither count as
 * use nor push the usage verdict to `unknown` (the success rows adopt / adopt-repair / re-adopt / release carry the use).
 */
export const OWNERSHIP_BOOKKEEPING_ACTIONS = [
  'adopt-refused', 'release-refused', 're-adopt-refused', 'ownership-write-unconfirmed', 'ownership-write-settled',
  'ownership-abandon', 'ownership-override',
] as const;
export type ManagedUsage = 'used' | 'unused' | 'pending' | 'unknown';
export interface AdmissionRef { rootOrgId: string; admissionId: string }

/** Product-owned usage facts are durable, independent of tenant/audit retention. Observe-only is not managed use. */
@Injectable()
export class BillingAdmissionService {
  private readonly log = new Logger(BillingAdmissionService.name);
  constructor(
    private readonly repo: BillingAdmissionRepo,
    private readonly billing: BillingService,
    private readonly orgs: OrgService,
    private readonly stores: OrgStore,
  ) {}
  async prepare(orgId: string): Promise<string> {
    const root = await this.billing.billingRootId(orgId);
    await this.repo.ensure(root);
    return root;
  }
  async admit(orgId: string, kind: ManagedAdmission['kind'], resourceId: string, session?: ClientSession, preparedRoot?: string): Promise<AdmissionRef> {
    const rootOrgId = preparedRoot ?? await this.prepare(orgId);
    const admissionId = `${orgId}:${kind}:${resourceId.toLowerCase()}`;
    await this.repo.locked(rootOrgId, async (root, s) => {
      if (root.cancel && root.cancel.state !== 'canceled') throw this.conflict('cancellation-in-flight');
      if (root.pending.some((p) => p.id === admissionId)) throw this.conflict('admission-in-flight');
      if (root.pending.length >= 256) throw this.conflict('admission-recovery-required');
      root.pending.push({ id: admissionId, orgId, kind, resourceId, at: new Date() });
      await this.repo.save(root, s);
    }, session);
    return { rootOrgId, admissionId };
  }
  /**
   * Reuse the pending admission of this organization for this VM by its deterministic id, or open it (§13.8, OP-04). A
   * retry after a timed-out claim write (and a takeover, and a legacy pending admission left by today's code) therefore
   * finds the admission it already holds instead of being refused as `admission-in-flight` forever. Reuse needs no
   * cancellation check: a pending admission already blocks the cancellation path, so none can have started since.
   */
  async admitOrReuse(orgId: string, kind: ManagedAdmission['kind'], resourceId: string, session?: ClientSession, preparedRoot?: string): Promise<AdmissionRef> {
    const rootOrgId = preparedRoot ?? await this.prepare(orgId);
    const admissionId = `${orgId}:${kind}:${resourceId.toLowerCase()}`;
    await this.repo.locked(rootOrgId, async (root, s) => {
      if (root.pending.some((p) => p.id === admissionId)) return;
      if (root.cancel && root.cancel.state !== 'canceled') throw this.conflict('cancellation-in-flight');
      if (root.pending.length >= 256) throw this.conflict('admission-recovery-required');
      root.pending.push({ id: admissionId, orgId, kind, resourceId, at: new Date() });
      await this.repo.save(root, s);
    }, session);
    return { rootOrgId, admissionId };
  }
  /**
   * Settle an admission. REPLAY-SAFE both ways (§13.8, OP-27a): a missing admission means an earlier settlement — or the
   * worker's `discovered()` — already removed it, which is a success to repeat, never `admission-not-found`:
   *  · `managed` over a missing admission returns when `everManaged` already holds (unchanged rule);
   *  · `definitely-not-created` over a missing admission returns without touching the root (there is nothing to remove,
   *    and `everManaged` is left exactly as it is — a settle that says "not created" must never set it).
   * A `managed` settle over a missing admission with `everManaged` unset is still a conflict: that is a lost admission.
   * `session` joins the caller's transaction (the fenced operation step that proves the outcome, §13.8).
   */
  async finish(ref: AdmissionRef, outcome: 'managed' | 'definitely-not-created', session?: ClientSession): Promise<void> {
    await this.repo.locked(ref.rootOrgId, async (root, s) => {
      const pending = root.pending.find((p) => p.id === ref.admissionId);
      if (!pending) {
        if (outcome === 'managed' && root.everManaged) return; // replay of an already committed success
        if (outcome === 'definitely-not-created') {
          // Replay-safe (§13.8): already settled, or removed by the worker's discovered(). Nothing is granted by returning
          // (everManaged stays as it is); the line below keeps a LOST admission diagnosable (§3.7) instead of silent.
          this.log.warn(`admission ${ref.admissionId} not found on a not-created settle — treated as already settled`);
          return;
        }
        throw this.conflict('admission-not-found');
      }
      if (outcome === 'managed') root.everManaged = true;
      root.pending = root.pending.filter((p) => p.id !== ref.admissionId);
      await this.repo.save(root, s);
    }, session);
  }
  async finishResource(orgId: string, kind: ManagedAdmission['kind'], resourceId: string, outcome: 'managed' | 'definitely-not-created', session?: ClientSession): Promise<void> {
    await this.finish({ rootOrgId: await this.billing.billingRootId(orgId), admissionId: `${orgId}:${kind}:${resourceId.toLowerCase()}` }, outcome, session);
  }
  /** Must run before the worker mirrors or mutates a newly discovered VM. A cloud tag alone cannot bypass cancel. */
  async discovered(orgId: string, resourceId: string, createId?: string, session?: ClientSession, preparedRoot?: string): Promise<void> {
    const rootId = preparedRoot ?? await this.prepare(orgId);
    await this.repo.locked(rootId, async (root, s) => {
      if (root.cancel && root.cancel.state !== 'canceled') throw this.conflict('cancellation-in-flight');
      root.everManaged = true;
      root.pending = root.pending.filter((p) => !(p.orgId === orgId && (
        (p.kind === 'adopt' && p.resourceId.toLowerCase() === resourceId.toLowerCase())
        || (createId && p.kind === 'create' && p.resourceId === createId)
      )));
      await this.repo.save(root, s);
    }, session);
  }
  /** Reads from a transaction after its shared root write; a current admission cannot slip behind this snapshot. */
  private async usage(root: BillingAdmissionRoot, session: ClientSession): Promise<ManagedUsage> {
    if (root.everManaged) return 'used';
    if (root.pending.length) return 'pending';
    const subtree = new Set([root._id, ...await this.orgs.subtreeIdsIncludingSuspended(root._id, session)]);
    let unknown = false;
    for (const orgId of subtree) {
      const store = this.stores.for(orgId);
      if (await store.collection('vms').countDocuments({ azureId: { $not: /^pending:/ } } as never, { limit: 1, session })) return 'used';
      if (await store.collection('vms').countDocuments({ azureId: /^pending:/ } as never, { limit: 1, session })) return 'pending';
      const box = { vmAzureId: { $exists: true, $ne: null } };
      if (await store.collection('audit').countDocuments({ ...box, action: { $in: [...MANAGED_USAGE_ACTIONS] } } as never, { limit: 1, session })) return 'used';
      if (await store.collection('audit').countDocuments({ ...box, action: { $nin: [...MANAGED_USAGE_ACTIONS, ...OBSERVE_ACTIONS, ...OWNERSHIP_BOOKKEEPING_ACTIONS] } } as never, { limit: 1, session })) unknown = true;
    }
    if (unknown) return 'unknown';
    // Old absence of records is not proof of absence of use (audit retention/deletion may already have run).
    return root.history === 'verified-unused' ? 'unused' : 'unknown';
  }
  async managedUsage(orgId: string): Promise<ManagedUsage> {
    const rootId = await this.prepare(orgId);
    return this.repo.locked(rootId, async (root, s) => {
      const usage = await this.usage(root, s);
      if (usage === 'used') { root.everManaged = true; await this.repo.save(root, s); }
      return usage;
    });
  }
  async claimUnusedCancellation(orgId: string, subscriptionId: string, operationId: string): Promise<void> {
    const rootId = await this.prepare(orgId);
    await this.repo.locked(rootId, async (root, s) => {
      if (root.cancel && root.cancel.state !== 'canceled') {
        const ownerStale = Date.now() - root.cancel.at.getTime() > 5 * 60_000;
        // Taking over a dead worker never removes the business fence; it only resumes the SAME cancellation.
        if (root.cancel.subscriptionId !== subscriptionId || (root.cancel.state !== 'indeterminate' && !ownerStale)) throw this.conflict('cancellation-in-flight');
      }
      if (root.cancel?.subscriptionId === subscriptionId && root.cancel.state === 'canceled') return; // already owed
      const usage = await this.usage(root, s);
      if (usage !== 'unused') throw this.conflict(`usage-${usage}`);
      const at = new Date();
      root.cancel = { subscriptionId, operationId, state: 'claimed', at,
        eligibility: { kind: 'unused-managed', checkedAt: at, history: 'verified-unused' } };
      await this.repo.save(root, s);
    });
  }
  async cancellationOutcome(orgId: string, subscriptionId: string, outcome: 'canceled' | 'indeterminate' | 'definitely-active', operationId?: string): Promise<void> {
    const rootId = await this.prepare(orgId);
    await this.repo.locked(rootId, async (root, s) => {
      if (root.cancel?.subscriptionId !== subscriptionId) return;
      if (operationId && root.cancel.operationId !== operationId) return;
      if (root.cancel.state === 'canceled') return;
      if (outcome === 'definitely-active') root.cancel = null;
      else root.cancel.state = outcome;
      await this.repo.save(root, s);
    });
  }
  private conflict(reason: string): ConflictException {
    return new ConflictException({ code: 'BILLING_ADMISSION_HOLD', reason,
      message: 'Managed-resource admission or refund eligibility needs reconciliation; no new cloud action was authorized.' });
  }
}
