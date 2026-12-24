import { BoxActivityRegistry } from '../org/mt-vms/box-activity-registry';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { MongoVmsRepo } from '../org/repos/vms.repo';
import { MongoAccountsRepo } from '../org/repos/accounts.repo';
import { MongoAuditRepo } from '../org/repos/audit.repo';
import { TAG } from '../azure/vm-tags';
import { accountRefFromAccountDoc } from '../providers/account-ref';
import type { ProviderSeamFactory, VmLocatorV1 } from '../providers/provider-seam';
import type { OrgContext } from '../org/org.service';
import { WakeIntentsRepo } from './wake-intents.repo';
import { ACTIVATOR_SEAMS } from './mt-activator.service';

/**
 * WakeExpiryService (design §2.1/§2 authority boundary) — the SOLE clearer of a wake-override tag. It is NOT the
 * reconcile worker and NOT the idle worker (those stay READ-ONLY on intent). It runs as a small control-plane
 * timer: for each open wake whose TTL has elapsed, it clears the override it itself set, via the §2.1 LIVE-tag
 * compare-and-set on `actionId` — so a fresher wake OR a manual stop/run/clear that re-stamped the tag makes the
 * expiry a NO-OP (never clobbers a fresh action). Idle/M9 supplies the expiry CONDITION (a measured idle fact);
 * it never performs the tag write — that is this service's job, keyed on the actionId the expiring wake set.
 *
 * SEAM REWIRE (seam-rewire-DESIGN Step 4): the override-clear CAS goes through the multi-cloud provider seam
 * (`PowerControlV1.casOverrideTag`), whose Azure adapter DELEGATES to the SAME unchanged `casOverrideTag` — so the
 * CAS semantics (the conditional `expectActionId` precondition + the `{written}` lost-race signal) are byte-identical.
 * This is a distinct timer-driven sweeper that runs the USER's wake expiry, legitimately on the activator side of the
 * §4 boundary (NOT a worker intent write). The secretless `AccountRefV1` is minted via `accountRefFromAccountDoc`
 * (§5.3); the credential is minted+attached INSIDE the adapter (the module no longer decrypts a credential-bearing ref).
 *
 * ⛔ The LIVE tag clear is GATE-D (owner-run on a real box). The CAS logic + the no-op-on-conflict path are
 * built + tested here with the Azure SDK seam MOCKED — ZERO live cloud calls.
 */
@Injectable()
export class WakeExpiryService {
  private readonly logger = new Logger(WakeExpiryService.name);

  constructor(
    private readonly intents: WakeIntentsRepo,
    private readonly vms: MongoVmsRepo,
    private readonly accounts: MongoAccountsRepo,
    private readonly audit: MongoAuditRepo,
    // The per-context provider seam factory the override-clear CAS goes through (Step 4) — DELEGATES to the SAME
    // unchanged AzureComputeService.casOverrideTag, and mints the credential INSIDE the adapter (§5.3 secretless input).
    @Inject(ACTIVATOR_SEAMS) private readonly seams: ProviderSeamFactory<OrgContext>,
    // LIFE-1: the shared in-process box registry (BoxOperationsModule, one provider)
    private readonly boxActivity: BoxActivityRegistry,
  ) {}

  /** The seam locator for a VM — the mirror's canonical ARM id (`vm.azureId`); the Azure adapter re-parses {rg,name}
   *  from it with the grammar gate, so the clear stops passing rg/name separately (seam-rewire-DESIGN §3). */
  private locatorFor(vm: { azureId: string; name: string }): VmLocatorV1 {
    return { resourceId: vm.azureId, name: vm.name };
  }

  /**
   * Sweep ONE org's expired wakes (the timer calls this per active org). Returns a summary for diagnosability.
   * For each expired open wake: CAS-clear the override iff the live actionId still equals the one this wake set;
   * on a CAS conflict the expiry is a no-op (a fresher action won) and the wake is reconciled, not clobbered.
   */
  async sweepOrg(ctx: OrgContext, nowMs = Date.now()): Promise<{ cleared: number; skipped: number }> {
    const expired = await this.intents.listExpired(ctx, nowMs);
    let cleared = 0;
    let skipped = 0;
    for (const intent of expired) {
      const vm = await this.vms.getByAzureId(ctx, intent.boxAzureId);
      const account = vm ? await this.accounts.get(ctx, vm.accountId) : null;
      if (!vm || !account) {
        // the box/account vanished — mark the orphaned intent expired so it leaves the active set (no tag write).
        await this.intents.transition(ctx, intent._id, { state: 'expired' });
        skipped++;
        continue;
      }
      // LIFE-1 (plan A2/A4): no tag write on a box a delete is running on or has fenced. The intent is LEFT OPEN, not
      // retired: if the delete fails the box stays, and its override must still be cleared by a later sweep (a stale
      // 'run' override would keep it running and billing); if the delete succeeds the row goes and the next sweep
      // retires the intent through the "box vanished" branch above.
      if (!this.boxActivity.tryBeginAction(vm._id)) { skipped++; continue; }
      try {
        const fresh = await this.vms.get(ctx, vm._id);
        if (!fresh || fresh.deleting) { skipped++; continue; } // gone or fenced: no tag write; a later sweep settles it
        if (await this.clearOverride(ctx, intent, vm, account)) cleared++;
        else skipped++;
      } finally {
        this.boxActivity.endAction(vm._id);
      }
    }
    return { cleared, skipped };
  }

  /** CAS-clear one expired wake's override; true when it was cleared, false when a fresher action had won. */
  private async clearOverride(ctx: OrgContext, intent: Awaited<ReturnType<WakeIntentsRepo['listExpired']>>[number],
    vm: { azureId: string; name: string }, account: Parameters<typeof accountRefFromAccountDoc>[1]): Promise<boolean> {
    {
      // SEAM REWIRE (Step 4): the override-clear CAS goes through `PowerControlV1.casOverrideTag` (the Azure adapter
      // delegates to the SAME unchanged `casOverrideTag`). PER-CONTEXT seam (ctx-bound resolver, IDOR defense) + the
      // SECRETLESS ref (the credential is minted+attached inside the adapter, §5.3).
      const ref = accountRefFromAccountDoc(ctx, account);
      // §2.1 CAS: clear the override ONLY if the live actionId still equals the one THIS wake stamped.
      const res = await this.seams.forContext(ctx).power.casOverrideTag(ref, this.locatorFor(vm), intent.actionId, {
        [TAG.manualOverride]: 'none',
        [TAG.manualOverrideUntil]: '',
        [TAG.manualOverrideMeta]: '',
      });
      if (res.written) {
        await this.intents.transition(ctx, intent._id, { state: 'expired' });
        await this.audit.append(ctx, { actorUserId: 'system', action: 'wake-expired', detail: 'ttl', vmAzureId: intent.boxAzureId });
        return true;
      }
      // a fresher wake / manual action re-stamped the tag → the expiry is a NO-OP. Reconcile the doc: this
      // stale intent is no longer the live one, so retire it WITHOUT touching the (fresh) override tag.
      this.logger.debug(`wake-expiry no-op (actionId conflict) box=${intent.boxAzureId} — fresher action won, override untouched`);
      await this.intents.transition(ctx, intent._id, { state: 'expired' });
      return false;
    }
  }
}
