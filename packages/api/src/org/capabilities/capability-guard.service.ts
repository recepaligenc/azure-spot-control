/**
 * The capability GATE (design §6a.2 / §6b.3) — the transport-neutral seam every capability-gated consumer calls
 * before touching a customer's cloud.
 *
 * WHAT LIVES HERE vs IN `capability-decision.ts`: the pure module decides; this one owns the things a decision
 * cannot — resolving the account through the org-bound resolver, running the recheck once per logical operation,
 * consuming the one-shot token atomically, and auditing a refusal so a refused attempt is never invisible.
 *
 * THE ORDER IS THE POINT (§6b.3's four steps). It is written out rather than assumed, because the three rules it
 * reconciles pull in different directions: §6a.2 wants refusal before any credential exists, the live recheck
 * cannot happen without one, and the permit is taken lazily at the first real mutation.
 */
import { Inject, Injectable, Logger } from '@nestjs/common';
import type { OrgContext } from '../org.service';
import { MongoAccountsRepo } from '../repos/accounts.repo';
import { MongoAuditRepo } from '../repos/audit.repo';
import type { AzureCapabilityBundleKey } from '../../../../contracts/src/azure-permission-model';
import { isToggleableCapability, type ToggleableCapabilityKey } from '../../../../contracts/src/capability-intent';
import {
  preliminaryGate, decideAfterRecheck, gatePassedOnRetryGrant,
  type CapabilityBinding, type CapabilityDecision, type RecheckOutcome,
} from './capability-decision';
import type { CapabilityEvidence } from './capability-status';

/** Performs the live authorization recheck. Injected so the gate is testable without Azure (§3.6). */
export const CAPABILITY_RECHECK = Symbol('CAPABILITY_RECHECK');
export interface CapabilityRecheck {
  /** Ask Azure whether this account may still perform the bundle's actions. Never throws — errors are `inconclusive`. */
  run(ctx: OrgContext, accountId: string, capability: AzureCapabilityBundleKey): Promise<RecheckOutcome>;
}

@Injectable()
export class CapabilityGuardService {
  private readonly log = new Logger(CapabilityGuardService.name);
  /**
   * SINGLE-FLIGHT, keyed on the full binding (§6b.0). Two concurrent operations on the same account+capability
   * share ONE recheck rather than each spending an ARM call — and, more importantly, rather than racing to write
   * contradictory `writeCheckAt`/`writeCheckDenied` markers from responses observed microseconds apart.
   */
  private readonly inFlight = new Map<string, Promise<RecheckOutcome>>();

  constructor(
    private readonly accounts: MongoAccountsRepo,
    private readonly audit: MongoAuditRepo,
    @Inject(CAPABILITY_RECHECK) private readonly recheck: CapabilityRecheck,
  ) {}

  /**
   * Decide whether `capability` may be exercised for `accountId`, and issue a permit if so.
   *
   * A REFUSAL IS AUDITED HERE — after deciding, before returning (§6a.2). If the caller had to remember to audit
   * its own refusals, the ones that matter (a silent worker skip) are exactly the ones nobody would write down.
   */
  async decide(ctx: OrgContext, accountId: string, capability: AzureCapabilityBundleKey): Promise<CapabilityDecision> {
    // The account is resolved through the ORG-BOUND path — a foreign accountId is simply not in this org's
    // collection, so it cannot be gated INTO existence (the U1/IDOR property, preserved rather than re-implemented).
    const account = await this.accounts.get(ctx, accountId);
    if (!account) {
      await this.auditRefusal(ctx, accountId, capability, 'missing', 'account not in this org');
      return { allowed: false, cause: 'missing' };
    }

    const evidence = account as unknown as CapabilityEvidence;
    const binding: CapabilityBinding = {
      orgId: ctx.orgId,
      accountId,
      capability,
      credentialGeneration: (account as { credentialGeneration?: number }).credentialGeneration ?? 0,
      scope: (account as { scopeRg?: string | null }).scopeRg ?? (account as { subscriptionId: string }).subscriptionId,
    };

    // ── STEP 1: recorded state only. Refuses BEFORE any credential mint and before any reservation. ──────────────
    const gate = preliminaryGate(evidence, capability);
    if (gate !== 'proceed') {
      await this.auditRefusal(ctx, accountId, capability, gate.refuse, 'recorded state');
      return { allowed: false, cause: gate.refuse };
    }
    const usedRetryGrant = gatePassedOnRetryGrant(evidence, capability);

    // ── STEP 2: the live recheck, once per logical operation, single-flight on the binding. ──────────────────────
    const outcome = await this.recheckOnce(ctx, binding);

    // ── STEP 3: final decision. An `inconclusive` recheck CHANGED the evidence (it clears `writeCheckAt`), so the
    //    gate is re-evaluated against what is left rather than against what we read a moment ago. ────────────────
    const postGate = outcome === 'inconclusive' ? preliminaryGate(await this.freshEvidence(ctx, accountId), capability) : undefined;
    const decision = decideAfterRecheck(gate, outcome, binding, usedRetryGrant, postGate);
    if (!decision.allowed) {
      await this.auditRefusal(ctx, accountId, capability, decision.cause, `recheck=${outcome}`);
      return decision;
    }

    // ── Consume the one-shot token, atomically and fenced. A consumption that LOSES its race must not mutate. ────
    if (usedRetryGrant && isToggleableCapability(capability)) {
      const nonce = evidence.retryGrant?.[capability as ToggleableCapabilityKey]?.nonce;
      const consumed = nonce
        ? await this.accounts.consumeRetryGrant(ctx, accountId, capability as ToggleableCapabilityKey, nonce, {
            generation: binding.credentialGeneration,
            scopeRg: (account as { scopeRg?: string | null }).scopeRg ?? null,
          })
        : false;
      if (!consumed) {
        // Someone else spent it, or the credential rotated under us. Either way this attempt has no authority.
        await this.auditRefusal(ctx, accountId, capability, 'denied', 'retry grant already consumed or rotated');
        return { allowed: false, cause: 'denied' };
      }
    }

    // ── STEP 4 is the CALLER's: the mutation. The permit carries the whole logical operation, including its
    //    compensation — no second lookup, so a failed saga can still clean up (§6a.1). ────────────────────────────
    return decision;
  }

  /** One recheck per binding at a time. Deliberately NOT cached beyond the flight — this is de-duplication, not a TTL. */
  private async recheckOnce(ctx: OrgContext, b: CapabilityBinding): Promise<RecheckOutcome> {
    const key = `${b.orgId}|${b.accountId}|${b.capability}|${b.credentialGeneration}|${b.scope}`;
    const existing = this.inFlight.get(key);
    if (existing) return existing;
    const flight = this.recheck
      .run(ctx, b.accountId, b.capability)
      .catch((err: unknown) => {
        // A recheck that throws proves nothing either way — it is `inconclusive`, never a denial (§6a.3).
        this.log.warn(`capability recheck failed for ${b.capability}: ${(err as Error).message}`);
        return 'inconclusive' as RecheckOutcome;
      })
      .finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, flight);
    return flight;
  }

  private async freshEvidence(ctx: OrgContext, accountId: string): Promise<CapabilityEvidence> {
    return ((await this.accounts.get(ctx, accountId)) ?? {}) as unknown as CapabilityEvidence;
  }

  /**
   * A refusal leaves a trail. Note what it does NOT say: it never claims the operation happened — that distinction
   * is exactly what §6a.2 protects, and it is why this is a separate action name rather than the operation's own.
   */
  private async auditRefusal(
    ctx: OrgContext,
    accountId: string,
    capability: AzureCapabilityBundleKey,
    cause: string,
    detail: string,
  ): Promise<void> {
    try {
      await this.audit.append(ctx, {
        actorUserId: ctx.userId,
        action: 'capability-refused',
        detail: `${capability}: ${cause} (${detail})`,
        accountId,
      } as never);
    } catch (err) {
      // The refusal itself already stands; failing to record it must not turn a safe refusal into an exception.
      this.log.warn(`could not audit a capability refusal: ${(err as Error).message}`);
    }
  }
}
