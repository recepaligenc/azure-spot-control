import { Controller, Get, Injectable, Module, UseGuards } from '@nestjs/common';
import { OrgContextGuard } from '../org-context.guard';
import { OrgRoles, OrgRolesGuard } from '../org-roles.guard';
import { CurrentOrg } from '../current-org.decorator';
import type { OrgContext } from '../org.service';
import { OrgModule } from '../org.module';
import { BillingModule } from '../../billing/billing.module';
import { BillingService } from '../../billing/billing.service';
import { EntitlementService } from '../../billing/entitlement.service';
import { PLAN_CATALOG, PLAN_TIERS } from '../../billing/plans';

// The SaaS "Subscription & seats" screen contract (web api.ts MtBilling). The org's subscription WITH US
// (separate from its cloud bill). Read-only — plan changes go through the Stripe portal (a mutation, not here).
export interface MtBilling {
  plan: string; // display label (Free / Standard / Professional / Enterprise)
  planTier: string;
  seatsUsed: number;
  seatsTotal: number | null; // null = unlimited (Enterprise)
  managedBoxes: number;
  boxesTotal: number | null; // the server cap for the tier; null = unlimited — so the operator sees box headroom, not just usage
  canGrow: boolean; // can another box be created right now? (the entitlement verdict — past-due/over-cap → false)
  renews: string | null; // ISO; null for Free / no active subscription
  pendingDowngradeTier: string | null; // §4b scheduled downgrade target (applies at period end); null = none
  changeEffectiveAt: string | null; // ISO date the scheduled downgrade applies (the current period end)
  // The period the paid plan is billed on. ADDITIVE (2026-09-24): the screen offers a Monthly/Yearly choice,
  // and since the owner's rule a yearly plan may not move to monthly — so the screen must be able to SEE the
  // current period, or it keeps offering a button the server now refuses. null = free, or never recorded.
  billingInterval: 'month' | 'year' | null;
}

/**
 * Org-scoped billing view (the SaaS Subscription & seats screen). The ORG (its billing root) is the subject:
 * plan tier + renewal come from the root's Stripe-fed subscription; seat usage + managed-box count come from the
 * entitlement service (counted across the billing-root subtree, §2a). Per-seat PRICE is owned by Stripe, not
 * modelled here, so it is intentionally NOT in the contract (no fabricated currency/amount — DOMAIN §3 honesty).
 * Read-only; finance + oversight roles (org-admin/finops/auditor).
 */
@Injectable()
export class MtBillingService {
  constructor(
    private readonly billing: BillingService,
    private readonly entitlement: EntitlementService,
  ) {}

  async get(ctx: OrgContext): Promise<MtBilling> {
    const rootId = await this.billing.billingRootId(ctx.orgId);
    const sub = await this.billing.getSubscription(rootId);
    const access = await this.billing.resolveAccess(ctx.orgId);
    const [seatsUsed, managedBoxes] = await Promise.all([
      this.entitlement.countMembers(ctx.orgId),
      this.entitlement.countServers(ctx.orgId),
    ]);
    // Derive the EFFECTIVE tier from the entitlement (resolveAccess applies §4a: past-due/canceled-after-period →
    // Free), so the plan label + the seat cap NEVER disagree (codex). The bands have distinct maxUsers, so the
    // entitlement round-trips to a unique tier.
    const maxUsers = access.entitlement.maxUsers;
    const effTier = PLAN_TIERS.find((t) => PLAN_CATALOG[t].maxUsers === maxUsers) ?? 'free';
    return {
      plan: PLAN_CATALOG[effTier].label,
      planTier: effTier,
      seatsUsed,
      seatsTotal: Number.isFinite(maxUsers) ? maxUsers : null,
      managedBoxes,
      boxesTotal: Number.isFinite(access.entitlement.maxServers) ? access.entitlement.maxServers : null,
      canGrow: access.canGrow, // so the UI shows "next box will fit / blocked" BEFORE the operator tries (codex finding #6)
      // Only a still-paid (not reverted-to-Free) subscription "renews"; a canceled/past-due period-end is an END
      // date, not a renewal — so don't mislabel it (codex).
      renews: effTier !== 'free' && sub?.currentPeriodEnd ? new Date(sub.currentPeriodEnd).toISOString() : null,
      // Scheduled §4b downgrade — only meaningful while still on a paid tier (a lapsed sub has nothing pending)
      pendingDowngradeTier: effTier !== 'free' ? (sub?.pendingDowngradeTier ?? null) : null,
      changeEffectiveAt: effTier !== 'free' && sub?.pendingDowngradeTier && sub?.currentPeriodEnd ? new Date(sub.currentPeriodEnd).toISOString() : null,
      billingInterval: effTier !== 'free' ? (sub?.billingInterval ?? null) : null,
    };
  }
}

@Controller('mt/billing')
@UseGuards(OrgContextGuard, OrgRolesGuard)
export class MtBillingController {
  constructor(private readonly billing: MtBillingService) {}

  /** Read the org subscription view — finance + oversight (matches the SaaS nav: admin/finops/auditor). */
  @Get()
  @OrgRoles('org-admin', 'finops', 'auditor')
  get(@CurrentOrg() ctx: OrgContext): Promise<MtBilling> {
    return this.billing.get(ctx);
  }
}

@Module({
  imports: [OrgModule, BillingModule],
  controllers: [MtBillingController],
  providers: [MtBillingService],
})
export class MtBillingModule {}
