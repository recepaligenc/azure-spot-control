import { Controller, Get, Injectable, Module, UseGuards } from '@nestjs/common';
import { OrgContextGuard } from '../org-context.guard';
import { OrgRoles, OrgRolesGuard } from '../org-roles.guard';
import { CurrentOrg } from '../current-org.decorator';
import type { OrgContext } from '../org.service';
import { OrgModule } from '../org.module';
import { MtFinanceModule } from '../mt-finance/mt-finance.module';
import { MtFinanceService } from '../mt-finance/mt-finance.module';
import { MtBudgetModule } from '../mt-budget/mt-budget.module';
import { MtBudgetService } from '../mt-budget/mt-budget.service';

// The SaaS dashboard's UI-facing presentation shapes (the contract the web SaaS UI consumes at /mt/financials,
// /mt/budgets). These DELIBERATELY differ from the rich detail endpoints (/mt/finance/accounts, /mt/budget/*):
// they are flattened, per-row-currency dashboard rows. Kept structurally identical to the web api.ts types.
export interface MtFinanceRow {
  account: string;
  cloud: 'azure' | 'aws' | 'gcp';
  wholeSubMtdUsd: number | null;
  managedSliceUsd: number | null;
  currency: string;
  access: 'ok' | 'forbidden' | 'unauthorized' | 'unavailable';
}
export interface MtBudgetRow {
  scope: string;
  budgetUsd: number;
  spentUsd: number;
  thresholdPct: number;
  currency: string;
  // Cost-honesty (carried from the rich service, NOT dropped): scoped spend is the COMPUTE-ONLY estimate, so the
  // budget verdict is advisory — never a false "under budget" green from an undercounted figure.
  spentBasis: 'estimate' | 'billed'; // 'estimate' = compute-only; not the authoritative bill
  comparable: boolean; // false → do not render a hard over/under verdict (estimate undercounts)
  currencyMismatch?: boolean; // spend currency excluded from the sum ⇒ the figure understates; UI shows no verdict
  unbudgeted?: boolean; // no target (the 'Unallocated' untagged row, or a project with spend but no budget)
}

/**
 * The SaaS dashboard PRESENTATION adapter: flattens the rich org-scoped finance/budget services into the simple,
 * per-row-currency rows the web SaaS UI consumes (/mt/financials, /mt/budgets). The honesty rules carry over —
 * forbidden/unavailable access → null spend ('—' in the UI); per-row currency so nothing is cross-summed.
 */
@Injectable()
export class MtDashboardService {
  constructor(
    private readonly finance: MtFinanceService,
    private readonly budget: MtBudgetService,
  ) {}

  async financials(ctx: OrgContext): Promise<MtFinanceRow[]> {
    const o = await this.finance.accountFinancials(ctx);
    return o.accounts.map((a) => ({
      account: a.name,
      cloud: 'azure',
      wholeSubMtdUsd: a.total.status === 'ok' ? a.total.actual : null, // forbidden/unavailable → null ('—'), never $0
      managedSliceUsd: a.managed.status === 'ok' ? a.managed.actual : null,
      currency: (a.total.status === 'ok' && a.total.currency) || (a.managed.status === 'ok' && a.managed.currency) || 'USD',
      // 'ok' ONLY when BOTH reads succeeded — a blocked managed slice must not hide behind a green "ok" (codex). Surface
      // whichever read was blocked so the '—' has a reason.
      access: a.total.status !== 'ok' ? a.total.status : a.managed.status !== 'ok' ? a.managed.status : 'ok',
    }));
  }

  async budgets(ctx: OrgContext): Promise<MtBudgetRow[]> {
    // per-project budget rows (the dashboard's scope rows). Spend is the compute-only estimate (disclosed elsewhere);
    // every project with spend OR a budget gets a row (cost-gate: tagged-but-unbudgeted spend never vanishes).
    const projects = await this.budget.getProjects(ctx);
    const rows: MtBudgetRow[] = projects.budgets.map((b) => ({
      scope: b.label,
      budgetUsd: b.target,
      spentUsd: b.spent,
      thresholdPct: b.thresholdPct ?? 80,
      currency: b.currency,
      spentBasis: b.spentBasis ?? 'estimate', // carried, not dropped (codex: the dashboard was flattening this away)
      comparable: b.comparable ?? false,
      currencyMismatch: b.currencyMismatch,
      unbudgeted: b.target === 0,
    }));
    // Untagged spend must NEVER vanish (cost gate): surface `unallocated` as an explicit unbudgeted, non-comparable row
    // whenever there is any spend OR a currency was excluded from the sum — never silently dropped (codex finding).
    const u = projects.unallocated;
    if (u && (u.amount > 0 || u.currencyMismatch)) {
      rows.push({
        scope: 'Unallocated (untagged)', budgetUsd: 0, spentUsd: u.amount, thresholdPct: 0,
        currency: u.currency, spentBasis: u.basis, comparable: false, currencyMismatch: u.currencyMismatch, unbudgeted: true,
      });
    }
    return rows;
  }
}

@Controller('mt')
@UseGuards(OrgContextGuard, OrgRolesGuard)
export class MtDashboardController {
  constructor(private readonly dash: MtDashboardService) {}

  /** SaaS dashboard: per-account financials (whole-sub vs managed slice, access-honest). Money-viewers only. */
  @Get('financials')
  @OrgRoles('org-admin', 'finops', 'auditor')
  financials(@CurrentOrg() ctx: OrgContext): Promise<MtFinanceRow[]> {
    return this.dash.financials(ctx);
  }

  /** SaaS dashboard: per-scope budget rows — MONEY data, finance + oversight only (codex Phase-4: was any-member). */
  @Get('budgets')
  @OrgRoles('org-admin', 'finops', 'auditor')
  budgets(@CurrentOrg() ctx: OrgContext): Promise<MtBudgetRow[]> {
    return this.dash.budgets(ctx);
  }
}

@Module({
  imports: [OrgModule, MtFinanceModule, MtBudgetModule], // OrgModule → OrgService + the OrgContext/Roles guards the controller uses
  controllers: [MtDashboardController],
  providers: [MtDashboardService],
})
export class MtDashboardModule {}
