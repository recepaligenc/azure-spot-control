import { BadRequestException, ForbiddenException, Inject, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
// VALUE import via the relative contract file (repo convention — @idlezero/contracts is raw-TS ESM, so a runtime
// bare-specifier require of a VALUE would fail native module resolution; types are erased, so they stay bare).
import { OBSERVED_COST_DISCLOSURE } from '../../../../contracts/src/m14-observe';
import type { AttachedResourceV1, DiscoveredVmV1, ObservedCostV1, ObservedVmListV1, ObservedVmV1 } from '@idlezero/contracts';
import type { OrgContext } from '../org.service';
import { MongoAccountsRepo } from '../repos/accounts.repo';
import { MongoAuditRepo } from '../repos/audit.repo';
import { ObservedVmsRepo } from './observed-vms.repo';
import {
  OBSERVE_INVENTORY, OBSERVED_COST, ObserveGateDError,
  type ObservationInventoryPort, type ObservedCostReader,
} from './observe-ports';

/**
 * BEYOND-SPOT C2 — READ-ONLY cost tracking of an EXISTING VM the org already owns (owner GATE-A 2026-07-10). This
 * service NEVER powers, schedules, tags, or otherwise mutates an observed VM: the only cloud capabilities it can
 * reach are the two READ ports (inventory + cost) — the write capability does not exist in this bounded context.
 *
 * Isolation + cost-honesty invariants (codex design blockers, C2 review 2026-07-11):
 *  - EXCLUSIVE SCOPE ONLY, AND STILL exclusive. An observed VM carries no spotOrg nonce, so its cost can be
 *    attributed ONLY while the account's scope stays dedicated to this org (observationScope === 'exclusive').
 *    Declaring the account 'shared' finalizes its active observed rows; cost never accrues past that instant.
 *  - SERVER-RESOLVED, RE-VERIFIED IDENTITY. The caller's azureVmId is never trusted. Before EVERY cost read the VM
 *    is re-resolved within the exclusive scope and its IMMUTABLE vmId UUID re-compared — a delete/same-path-recreate
 *    finalizes the row (observed-not-found) so cost can never cross the identity boundary (codex R2/C2-BLOCKER-2).
 *  - WHOLE COST, or NONE. The cost set is the VM COMPUTE meter PLUS its attached disks/IPs; `total` is null whenever
 *    ANY component is unknown, the identity/attachment can't be verified, or the reader is unwired — never a silent
 *    short-sum or a fabricated $0 (codex C2-BLOCKER-1 / MAJOR-2).
 */
@Injectable()
export class MtObserveService {
  constructor(
    private readonly repo: ObservedVmsRepo,
    private readonly accounts: MongoAccountsRepo,
    private readonly audit: MongoAuditRepo,
    @Inject(OBSERVE_INVENTORY) private readonly inventory: ObservationInventoryPort,
    @Inject(OBSERVED_COST) private readonly cost: ObservedCostReader,
  ) {}

  /** Overridable clock (spied in unit tests; NOT a global Date mock — §4.6). */
  protected nowIso(): string { return new Date().toISOString(); }

  private canManage(ctx: OrgContext): boolean { return ctx.role === 'org-admin'; }
  private assertManage(ctx: OrgContext): void {
    if (!this.canManage(ctx)) throw new ForbiddenException('only an org-admin may observe or release a VM (cost data)');
  }
  private isDuplicateKey(e: unknown): boolean {
    return !!e && typeof e === 'object' && (e as { code?: number }).code === 11000;
  }

  private async requireExclusiveAccount(ctx: OrgContext, accountId: string): Promise<{ subscriptionId: string; scopeRg: string | null }> {
    if (typeof accountId !== 'string' || accountId.length === 0 || accountId.length > 64) {
      throw new BadRequestException('accountId is required');
    }
    const acct = await this.accounts.get(ctx, accountId);
    if (!acct) throw new NotFoundException('account not found');
    if (acct.observationScope !== 'exclusive') {
      // fail CLOSED — never observe on a shared/undeclared scope (codex B1).
      throw new ForbiddenException(
        'this account is not marked as an EXCLUSIVE (dedicated) scope — observing an untagged VM is only safe when the ' +
        'subscription or resource group belongs to this org alone. Set the account observation scope to exclusive first.',
      );
    }
    return { subscriptionId: acct.subscriptionId, scopeRg: acct.scopeRg ?? null };
  }

  /** The org's observed rows + whether the caller may manage (org-admin). Read-gated at the controller (cost = money). */
  async list(ctx: OrgContext): Promise<ObservedVmListV1> {
    return { v: 1, observed: await this.repo.listV1(ctx), canManage: this.canManage(ctx) };
  }

  /**
   * DECLARE an account's observation scope (org-admin, audited — a trust-sensitive claim, §5). 'exclusive' asserts
   * the subscription/RG is dedicated to this org alone, unlocking observation. Setting anything OTHER than exclusive
   * FINALIZES the account's active observed rows at that instant (codex C2-BLOCKER-3: cost may not accrue on a scope
   * the org no longer claims exclusively). Historical (already-accrued) cost stays readable via the closed window.
   */
  async setScope(ctx: OrgContext, accountId: string, scope: 'exclusive' | 'shared'): Promise<{ ok: true; scope: 'exclusive' | 'shared' }> {
    this.assertManage(ctx);
    if (scope !== 'exclusive' && scope !== 'shared') throw new BadRequestException('scope must be exclusive or shared');
    if (typeof accountId !== 'string' || accountId.length === 0 || accountId.length > 64) throw new BadRequestException('accountId is required');
    const acct = await this.accounts.get(ctx, accountId);
    if (!acct) throw new NotFoundException('account not found');
    // capture the revocation instant BEFORE any write; store it so the cost path can finalize at THIS timestamp even
    // if the bulk finalize below crashes/partially fails (codex round-5 MAJOR — scope revocation isn't a transaction).
    const changedAt = new Date();
    await this.accounts.update(ctx, accountId, { observationScope: scope, observationScopeChangedAt: changedAt });
    if (scope !== 'exclusive') {
      const iso = changedAt.toISOString();
      const active = await this.repo.listActiveByAccount(ctx, accountId);
      for (const row of active) {
        await this.repo.patch(ctx, row.id, { state: 'released', finalizedAt: iso });
      }
    }
    await this.audit.append(ctx, { actorUserId: ctx.userId, action: 'observe.scope', detail: `${accountId}:${scope}` });
    return { ok: true, scope };
  }

  /**
   * Candidate VMs in the account's exclusive scope, MINUS the ones already managed by this org (adopt those via the
   * normal path, not observe) and any that somehow carry another org's nonce (never observable — cross-tenant). The
   * inventory is READ-ONLY. GATE-D (no live creds here) surfaces as 503 with an honest reason — never a fake list.
   */
  async discover(ctx: OrgContext, accountId: string, pageToken?: string): Promise<{ candidates: DiscoveredVmV1[]; nextPageToken?: string }> {
    const { subscriptionId, scopeRg } = await this.requireExclusiveAccount(ctx, accountId);
    try {
      const { vms, nextPageToken } = await this.inventory.listObservableVms({ accountId, subscriptionId, scopeRg, pageToken });
      const candidates = vms.filter((v) => !v.managedByThisOrg && !v.managedByOtherOrg);
      return { candidates, nextPageToken };
    } catch (e) {
      if (e instanceof ObserveGateDError) throw new ServiceUnavailableException('live cloud inventory is not wired in this environment (GATE-D)');
      throw e;
    }
  }

  /**
   * Start observing ONE VM (org-admin). Idempotent on the immutable vmInstanceId (a unique index makes this atomic —
   * a concurrent double-observe returns the existing row, never a duplicate). The VM is server-re-resolved within the
   * exclusive scope; a caller string that doesn't resolve there is a 404. The stored cost set ALWAYS includes the VM
   * COMPUTE meter plus its attached disks/IPs (codex C2-BLOCKER-1).
   */
  async observe(ctx: OrgContext, input: { accountId: string; azureVmId: string }): Promise<ObservedVmV1> {
    this.assertManage(ctx);
    const { accountId, azureVmId } = input;
    if (typeof azureVmId !== 'string' || azureVmId.length === 0 || azureVmId.length > 512) {
      throw new BadRequestException('azureVmId is required');
    }
    const { subscriptionId, scopeRg } = await this.requireExclusiveAccount(ctx, accountId);

    let resolved;
    try {
      resolved = await this.inventory.resolveVm({ accountId, subscriptionId, scopeRg, azureVmId });
    } catch (e) {
      if (e instanceof ObserveGateDError) throw new ServiceUnavailableException('live cloud inventory is not wired in this environment (GATE-D)');
      throw e;
    }
    if (!resolved) throw new NotFoundException('VM not found in this account’s exclusive scope');

    const now = this.nowIso();
    const resolvedVm = resolved; // narrowed non-null
    const existing = await this.repo.findByInstanceId(ctx, resolvedVm.vmInstanceId);
    if (existing) return this.handleExisting(ctx, existing, resolvedVm, accountId, now);

    try {
      const created = await this.repo.create(ctx, {
        accountId,
        canonicalResourceId: resolvedVm.canonicalResourceId,
        vmInstanceId: resolvedVm.vmInstanceId,
        attachedResources: this.costSet(resolvedVm, now),
        observeStartAt: now,
        lastVerifiedMatchAt: now,
        name: resolvedVm.name,
        size: resolvedVm.size,
        region: resolvedVm.region,
        priorityAsSeen: resolvedVm.priorityAsSeen,
        state: 'observed-active',
        lastSeenAt: now,
      });
      await this.audit.append(ctx, { actorUserId: ctx.userId, action: 'observe.start', detail: resolvedVm.canonicalResourceId, vmAzureId: resolvedVm.canonicalResourceId });
      return created;
    } catch (e) {
      if (!this.isDuplicateKey(e)) throw e;
      // lost an atomic race on the unique vmInstanceId index — reconcile with the row the other request created.
      const row = await this.repo.findByInstanceId(ctx, resolvedVm.vmInstanceId);
      if (row) return this.handleExisting(ctx, row, resolvedVm, accountId, now);
      throw e;
    }
  }

  /** The cost set = the VM COMPUTE meter (resourceId = the canonical VM id) + its attached disks/IPs, all interval-open. */
  private costSet(resolved: { canonicalResourceId: string; attached: Array<Omit<AttachedResourceV1, 'attachedFrom' | 'attachedTo'>> }, now: string): AttachedResourceV1[] {
    return [
      { resourceId: resolved.canonicalResourceId, kind: 'vm-compute', attachedFrom: now },
      ...resolved.attached.map((a) => ({ ...a, attachedFrom: now })),
    ];
  }

  /**
   * Reconcile an observe request against an EXISTING row for the same immutable UUID. A FINALIZED row (released /
   * not-found — `finalizedAt` set) starts a genuinely NEW observation window: observeStartAt/attachments are RESET to
   * now (codex C2 round-2 BLOCKER — reopening the old window would attribute the released/non-exclusive gap). A still-
   * open row is returned idempotently. The reactivation key is `finalizedAt`, NOT `state` (a cost-unavailable ACTIVE
   * row must stay active, not be reset), which also fixes the terminal-state-clobber interaction (codex MAJOR).
   */
  private async handleExisting(ctx: OrgContext, existing: { _id: string; finalizedAt?: string }, resolved: { canonicalResourceId: string; name: string; size: string; region: string; priorityAsSeen: 'spot' | 'on-demand' | 'unknown'; attached: Array<Omit<AttachedResourceV1, 'attachedFrom' | 'attachedTo'>> }, accountId: string, now: string): Promise<ObservedVmV1> {
    if (existing.finalizedAt) {
      const row = await this.repo.reactivate(ctx, existing._id, {
        accountId, // the fresh observation may run under a DIFFERENT (replacement) exclusive account (codex round-3 MAJOR)
        canonicalResourceId: resolved.canonicalResourceId,
        attachedResources: this.costSet(resolved, now),
        observeStartAt: now, // a fresh window — the prior (closed) window's period is never re-attributed
        lastVerifiedMatchAt: now,
        name: resolved.name, size: resolved.size, region: resolved.region, priorityAsSeen: resolved.priorityAsSeen,
        state: 'observed-active', lastSeenAt: now,
      });
      await this.audit.append(ctx, { actorUserId: ctx.userId, action: 'observe.reactivate', detail: resolved.canonicalResourceId, vmAzureId: resolved.canonicalResourceId });
      return row!;
    }
    return this.repo.getV1(ctx, existing._id) as Promise<ObservedVmV1>; // still open → idempotent, no dup
  }

  /** Stop observing (org-admin). Soft-finalize: cost stops accruing after finalizedAt; the row + its cost history stay. */
  async release(ctx: OrgContext, id: string): Promise<{ ok: true }> {
    this.assertManage(ctx);
    const row = await this.repo.getV1(ctx, id);
    if (!row) throw new NotFoundException('observed VM not found');
    const now = this.nowIso();
    await this.repo.patch(ctx, id, { state: 'released', finalizedAt: row.finalizedAt ?? now });
    await this.audit.append(ctx, { actorUserId: ctx.userId, action: 'observe.release', detail: row.canonicalResourceId, vmAzureId: row.canonicalResourceId });
    return { ok: true };
  }

  /**
   * Re-resolve a still-open observed row within its account's CURRENT exclusive scope and reconcile identity +
   * attachments (codex C2-BLOCKER-2/3, MAJOR-3). Returns the up-to-date row and whether cost may be attributed now:
   *  - account gone / no longer exclusive → FINALIZE the row (released); attribute only the closed historical window.
   *  - inventory unwired (GATE-D) → CANNOT verify → { verified:false } (caller degrades cost to unavailable).
   *  - VM gone / vmInstanceId changed → FINALIZE (observed-not-found); attribute only up to finalizedAt.
   *  - match → close detached resources, open newly-attached ones, refresh lastVerifiedMatchAt → { verified:true }.
   */
  private async verifyAndReconcile(ctx: OrgContext, row: ObservedVmV1): Promise<{ row: ObservedVmV1; verified: boolean }> {
    if (row.finalizedAt) return { row, verified: true }; // already closed — the historical window is authoritative

    const acct = await this.accounts.get(ctx, row.accountId);
    if (!acct || acct.observationScope !== 'exclusive') {
      // exclusivity was lost (or the account is gone) — finalize at the AUTHORITATIVE moment it was lost, NOT at this
      // read time, so a crashed/partial setScope finalize can't let cost accrue past the revocation (codex round-5).
      const finalizeAt = acct?.observationScopeChangedAt ? new Date(acct.observationScopeChangedAt).toISOString() : this.nowIso();
      const patched = await this.repo.patch(ctx, row.id, { state: 'released', finalizedAt: finalizeAt });
      return { row: patched ?? row, verified: true };
    }
    const exclusive = { subscriptionId: acct.subscriptionId, scopeRg: acct.scopeRg ?? null };

    let resolved;
    try {
      resolved = await this.inventory.resolveVm({ accountId: row.accountId, subscriptionId: exclusive.subscriptionId, scopeRg: exclusive.scopeRg, azureVmId: row.canonicalResourceId });
    } catch (e) {
      if (e instanceof ObserveGateDError) return { row, verified: false }; // can't verify → cost unavailable
      throw e;
    }

    const now = this.nowIso();
    if (!resolved || resolved.vmInstanceId !== row.vmInstanceId) {
      // the VM at this path is gone or is a DIFFERENT VM (recreate) — close the window at the last verified match.
      const patched = await this.repo.patch(ctx, row.id, { state: 'observed-not-found', finalizedAt: row.lastVerifiedMatchAt });
      return { row: patched ?? row, verified: true };
    }

    // identity confirmed — reconcile the attachment set (keep the vm-compute meter, drift the disks/IPs).
    const liveKeys = new Set<string>([`vm-compute:${resolved.canonicalResourceId}`, ...resolved.attached.map((a) => `${a.kind}:${a.resourceId}`)]);
    const next: AttachedResourceV1[] = row.attachedResources.map((r) => {
      const key = `${r.kind}:${r.resourceId}`;
      if (!r.attachedTo && !liveKeys.has(key)) return { ...r, attachedTo: now }; // detached since last check → close it
      return r;
    });
    const openKeys = new Set(next.filter((r) => !r.attachedTo).map((r) => `${r.kind}:${r.resourceId}`));
    for (const a of resolved.attached) {
      const key = `${a.kind}:${a.resourceId}`;
      if (!openKeys.has(key)) next.push({ resourceId: a.resourceId, kind: a.kind, attachedFrom: now }); // newly attached
    }
    const patched = await this.repo.patch(ctx, row.id, { attachedResources: next, lastVerifiedMatchAt: now, state: 'observed-active' });
    return { row: patched ?? { ...row, attachedResources: next, lastVerifiedMatchAt: now, state: 'observed-active' }, verified: true };
  }

  /**
   * Real Cost-Management actuals for the observed VM's cost set (VM compute + attached disks/IPs), bounded by
   * [observeStartAt, finalizedAt|now]. Re-verifies identity/attachments FIRST (codex C2). `total` is null (never $0
   * or a short-sum) whenever the identity/attachment can't be verified, the reader is unwired, OR any single
   * component is unknown — the honesty is ENFORCED here, not delegated to the adapter.
   */
  async costOf(ctx: OrgContext, id: string): Promise<ObservedCostV1> {
    const initial = await this.repo.getV1(ctx, id);
    if (!initial) throw new NotFoundException('observed VM not found');
    const now = this.nowIso();
    // preserve a TERMINAL lifecycle state (released / observed-not-found) — cost-availability lives in the null
    // total, not in the lifecycle state, so a later re-observe still sees the row as finalized (codex round-2 MAJOR).
    const markState = (row: { finalizedAt?: string; state: string }, costable: boolean): { lastCostAt: string; state?: string } =>
      row.finalizedAt ? { lastCostAt: now } : { lastCostAt: now, state: costable ? 'observed-active' : 'observed-cost-unavailable' };
    const unavailable = async (row: { finalizedAt?: string; state: string }): Promise<ObservedCostV1> => {
      await this.repo.patch(ctx, id, markState(row, false));
      return { v: 1, observedVmId: id, currency: null, components: [], totalMonthToDate: null, disclosure: OBSERVED_COST_DISCLOSURE };
    };

    const { row, verified } = await this.verifyAndReconcile(ctx, initial);
    if (!verified) return unavailable(row); // couldn't confirm the VM is still the same VM → never attribute

    const subscriptionId = (await this.accounts.get(ctx, row.accountId))?.subscriptionId;
    if (!subscriptionId) return unavailable(row);

    try {
      // DEDUPE the priced set by (kind, resourceId): the reader prices a resource over [observeStartAt, finalizedAt],
      // so a resource that detached-then-reattached (two stored intervals with the same key) must be priced ONCE,
      // not per-interval — otherwise the `${kind}:${resourceId}` map would double-count or corrupt the total (codex
      // round-4 MAJOR). The interval history stays in storage (audit trail); pricing uses the unique resource set.
      const uniqueResources: AttachedResourceV1[] = [];
      const seen = new Set<string>();
      for (const rsc of row.attachedResources) {
        const key = `${rsc.kind}:${rsc.resourceId}`;
        if (!seen.has(key)) { seen.add(key); uniqueResources.push(rsc); }
      }
      const r = await this.cost.costFor({
        accountId: row.accountId,
        subscriptionId,
        resources: uniqueResources,
        windowStart: row.observeStartAt,
        windowEnd: row.finalizedAt,
      });
      // ENFORCE whole-cost-or-none in the SERVICE (never trust the adapter's total). Build the canonical component
      // list from the unique SENT cost set: every resource must be priced. A MISSING slice (the adapter omitted it,
      // e.g. returned only the disk and dropped VM-compute) is synthesized as unknown — so an omitted component can
      // never launder into a short-sum (codex round-2 BLOCKER). Any unknown/missing component ⇒ total null.
      const returned = new Map(r.components.map((c) => [`${c.kind}:${c.resourceId}`, c] as const));
      const components = uniqueResources.map((e) => returned.get(`${e.kind}:${e.resourceId}`) ?? { resourceId: e.resourceId, kind: e.kind, monthToDateUsd: null });
      const anyUnknown = components.some((c) => c.monthToDateUsd === null);
      // total is summed from the CANONICAL (unique, sent) components ONLY — never the adapter's aggregate, which
      // could include an EXTRA unrelated component and inflate the sum past what we show (codex round-3 BLOCKER).
      const total = anyUnknown ? null : Math.round(components.reduce((s, c) => s + (c.monthToDateUsd ?? 0), 0) * 100) / 100;
      await this.repo.patch(ctx, id, markState(row, total !== null));
      return { v: 1, observedVmId: id, currency: r.currency, components, totalMonthToDate: total, disclosure: OBSERVED_COST_DISCLOSURE };
    } catch (e) {
      if (!(e instanceof ObserveGateDError)) throw e;
      return unavailable(row); // reader not wired (no creds) — NEVER report $0
    }
  }
}
