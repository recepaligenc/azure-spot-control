import { BadRequestException, Injectable } from '@nestjs/common';
import type { ProjectBudgets, ScopedBudget } from '@idlezero/contracts';
import { MongoBudgetRepo, type BudgetDoc } from '../repos/budget.repo';
import { MongoVmsRepo, type VmDoc } from '../repos/vms.repo';
import { MongoAuditRepo } from '../repos/audit.repo';
import { MtCostService } from '../mt-cost/mt-cost.service';
import type { OrgContext } from '../org.service';
import type { BudgetView } from '../../cost-shared/cost-types';

const SCOPE = 'all';
const PROJECT_PREFIX = 'project:';
const TAG_PREFIX = 'tag:';
const MAX_TARGET = 1_000_000;
const round = (n: number) => Math.round(n * 100) / 100;

/** A VM's value for a tag key from the mirrored tag map (null/blank → null). */
function tagValueOf(tagsJson: unknown, key: string): string | null {
  if (!tagsJson || typeof tagsJson !== 'object') return null;
  const v = (tagsJson as Record<string, unknown>)[key];
  return typeof v === 'string' && v.trim() ? v.trim() : null;
}

/**
 * Org-scoped budgets (the budget cut-over, full parity): a global budget with a billed-vs-target verdict, plus
 * per-project and per-arbitrary-tag budgets whose spend is the COMPUTE-ONLY estimate grouped from the org's cost
 * summary (Cost-Management billed is whole-subscription, hard to split by tag) → estimate-based, comparable=false
 * (no false over/under), mixed currencies never cross-summed, and untagged spend rolled into an explicit unallocated
 * line (cost gate: no spend silently vanishes). One BudgetDoc per scope WITHIN the org's own collection.
 */
@Injectable()
export class MtBudgetService {
  constructor(
    private readonly repo: MongoBudgetRepo,
    private readonly vms: MongoVmsRepo,
    private readonly audit: MongoAuditRepo,
    private readonly cost: MtCostService,
  ) {}

  /** The global budget + billed-vs-target verdict (estimate fallback disclosed, never $0=under). */
  async get(ctx: OrgContext): Promise<BudgetView> {
    const row = await this.repo.getByScope(ctx, SCOPE);
    const currency = row?.currency ?? 'USD';
    const thresholdPct = row?.thresholdPct ?? 80;
    const target = row ? Number(row.target) : 0;
    const summary = await this.cost.summary(ctx);
    const usingBilled = summary.billed != null;
    const spent = round(usingBilled ? (summary.billed as number) : summary.total);
    const spentCurrency = (usingBilled ? summary.billedCurrency : summary.currency) || currency;
    const currencyMismatch = spentCurrency !== currency;
    // a real verdict needs authoritative billed, same currency, AND a COMPLETE bill — a partial billed total (some
    // accounts forbidden/unavailable/foreign-currency excluded) is an undercount, so it must not yield a confident
    // over/under (codex: never a false green from an incomplete org bill).
    const comparable = usingBilled && !currencyMismatch && !summary.billedPartial;
    const over = comparable && target > 0 && spent > target;
    const nearLimit = comparable && target > 0 && !over && spent >= (target * thresholdPct) / 100;
    return { target, spent, currency, spentCurrency, thresholdPct, spentBasis: usingBilled ? 'billed' : 'estimate', currencyMismatch, comparable, over, nearLimit };
  }

  async set(ctx: OrgContext, input: { target: number; thresholdPct?: number }, actor: string): Promise<BudgetView> {
    this.validate(input.target, input.thresholdPct);
    const existing = await this.repo.getByScope(ctx, SCOPE);
    await this.repo.set(ctx, SCOPE, { target: input.target, thresholdPct: input.thresholdPct ?? existing?.thresholdPct ?? 80, currency: existing?.currency ?? 'USD' });
    await this.audit.append(ctx, { actorUserId: actor, action: 'budget-set', detail: `${input.target}${input.thresholdPct !== undefined ? ` · alert ${input.thresholdPct}%` : ''}` });
    return this.get(ctx);
  }

  /** Per-project budgets (scope "project:<name>") — spend grouped by the VM's project. */
  getProjects(ctx: OrgContext): Promise<ProjectBudgets> {
    return this.computeBudgets(ctx, { keyOf: (v) => (v.project ?? '').trim() || null, prefix: PROJECT_PREFIX, scope: 'project' });
  }

  /** Per-arbitrary-tag budgets (scope "tag:<key>:<value>") — spend grouped by any tag key. */
  async getByTag(ctx: OrgContext, tagKey: string): Promise<ProjectBudgets> {
    const key = tagKey?.trim();
    if (!key) throw new BadRequestException('tag key is required');
    if (!/^[A-Za-z0-9_.-]{1,64}$/.test(key)) throw new BadRequestException('tag key must be a tag name (letters/digits/_.- , ≤64)');
    return this.computeBudgets(ctx, { keyOf: (v) => tagValueOf(v.tagsJson, key), prefix: `${TAG_PREFIX}${key}:`, scope: 'tag', tagKey: key });
  }

  /**
   * Every SAVED tag budget, on every tag key (scope "tag:<key>:<value>"). `getByTag` needs the key, and nothing else
   * names the keys a budget was saved on, so a budget on a key other than the one a caller asks for was saved but never
   * listed (UI-F-006). Each row's spend is the same compute estimate `getByTag` uses for that key and value.
   */
  async listTagBudgets(ctx: OrgContext): Promise<ScopedBudget[]> {
    const rows = await this.repo.listByScopePrefix(ctx, TAG_PREFIX);
    if (rows.length === 0) return [];
    const summary = await this.cost.summary(ctx);
    const vms = await this.vms.list(ctx);
    const tagsOfVm = new Map(vms.map((v) => [v._id, v.tagsJson]));
    const budgets = rows.map((row) => {
      // upsertScoped writes `tag:<key>:<value>` and the key grammar has no ':', so the key ends at the first ':'.
      const rest = row.scope.slice(TAG_PREFIX.length);
      const key = rest.slice(0, rest.indexOf(':'));
      const value = rest.slice(key.length + 1);
      let spent = 0;
      let mismatch = false;
      for (const v of summary.vms) {
        if (tagValueOf(tagsOfVm.get(v.vmId), key) !== value) continue;
        if (v.currency !== summary.currency) { mismatch = true; continue; }
        spent += v.liveEstimate ?? 0;
      }
      return this.scopedBudget(value, row, spent, summary.currency, mismatch, { prefix: `${TAG_PREFIX}${key}:`, scope: 'tag', tagKey: key });
    });
    return budgets.sort((a, b) => (a.tagKey ?? '').localeCompare(b.tagKey ?? '') || a.label.localeCompare(b.label));
  }

  async setProject(ctx: OrgContext, input: { project: string; target: number; thresholdPct?: number }, actor: string): Promise<ScopedBudget> {
    return this.upsertScoped(ctx, input.project, input.target, input.thresholdPct, actor, { prefix: PROJECT_PREFIX, scope: 'project', action: 'project-budget-set', keyOf: (v) => (v.project ?? '').trim() || null });
  }

  async setTagBudget(ctx: OrgContext, input: { tagKey: string; tagValue: string; target: number; thresholdPct?: number }, actor: string): Promise<ScopedBudget> {
    const key = input.tagKey?.trim();
    if (!key) throw new BadRequestException('tag key is required');
    return this.upsertScoped(ctx, input.tagValue, input.target, input.thresholdPct, actor, { prefix: `${TAG_PREFIX}${key}:`, scope: 'tag', tagKey: key, action: 'tag-budget-set', keyOf: (v) => tagValueOf(v.tagsJson, key) });
  }

  // ---- internals ----
  private validate(target: number, thresholdPct?: number): void {
    if (!Number.isFinite(target) || target < 0 || target > MAX_TARGET) throw new BadRequestException('target must be a number between 0 and 1,000,000');
    if (thresholdPct !== undefined && (!Number.isInteger(thresholdPct) || thresholdPct < 1 || thresholdPct > 100)) throw new BadRequestException('thresholdPct must be an integer between 1 and 100');
  }

  private async computeBudgets(ctx: OrgContext, opts: { keyOf: (v: VmDoc) => string | null; prefix: string; scope: 'project' | 'tag'; tagKey?: string }): Promise<ProjectBudgets> {
    const summary = await this.cost.summary(ctx);
    const vms = await this.vms.list(ctx);
    const keyOfVm = new Map(vms.map((v) => [v._id, opts.keyOf(v)]));
    const spendByKey = new Map<string, number>();
    const mixedCurrency = new Set<string>();
    let untagged = 0;
    let untaggedCount = 0;
    let untaggedForeign = false;
    for (const v of summary.vms) {
      const k = keyOfVm.get(v.vmId) ?? null;
      const amt = v.liveEstimate ?? 0;
      const sameCurrency = v.currency === summary.currency;
      if (k) {
        if (!sameCurrency) { mixedCurrency.add(k); continue; }
        spendByKey.set(k, (spendByKey.get(k) ?? 0) + amt);
      } else {
        untaggedCount++;
        if (sameCurrency) untagged += amt;
        else untaggedForeign = true;
      }
    }
    const rows = await this.repo.listByScopePrefix(ctx, opts.prefix);
    const budgetOf = new Map(rows.map((r) => [r.scope.slice(opts.prefix.length), r]));
    const allKeys = [...new Set([...spendByKey.keys(), ...budgetOf.keys(), ...mixedCurrency])].sort();
    const budgets = allKeys.map((k) => this.scopedBudget(k, budgetOf.get(k), spendByKey.get(k) ?? 0, summary.currency, mixedCurrency.has(k), opts));
    return {
      budgets,
      unallocated: untaggedCount > 0 ? { amount: round(untagged), currency: summary.currency, basis: 'estimate', currencyMismatch: untaggedForeign } : null,
      asOf: summary.asOf,
    };
  }

  private async upsertScoped(
    ctx: OrgContext,
    rawValue: string,
    target: number,
    thresholdPct: number | undefined,
    actor: string,
    opts: { prefix: string; scope: 'project' | 'tag'; tagKey?: string; action: string; keyOf: (v: VmDoc) => string | null },
  ): Promise<ScopedBudget> {
    const value = rawValue?.trim();
    if (!value) throw new BadRequestException(`${opts.scope === 'tag' ? 'tag value' : 'project'} is required`);
    this.validate(target, thresholdPct);
    const scope = `${opts.prefix}${value}`;
    const existing = await this.repo.getByScope(ctx, scope);
    await this.repo.set(ctx, scope, { target, thresholdPct: thresholdPct ?? existing?.thresholdPct ?? 80, currency: existing?.currency ?? 'USD' });
    const label = opts.tagKey ? `${opts.tagKey}=${value}` : value;
    await this.audit.append(ctx, { actorUserId: actor, action: opts.action, detail: `${label}: ${target}${thresholdPct !== undefined ? ` · alert ${thresholdPct}%` : ''}` });
    const row = await this.repo.getByScope(ctx, scope);
    const summary = await this.cost.summary(ctx);
    const vms = await this.vms.list(ctx);
    const keyOfVm = new Map(vms.map((v) => [v._id, opts.keyOf(v)]));
    let spent = 0;
    let mismatch = false;
    for (const v of summary.vms) {
      if (keyOfVm.get(v.vmId) !== value) continue;
      if (v.currency !== summary.currency) { mismatch = true; continue; }
      spent += v.liveEstimate ?? 0;
    }
    return this.scopedBudget(value, row ?? undefined, spent, summary.currency, mismatch, opts);
  }

  private scopedBudget(value: string, row: BudgetDoc | undefined, spent: number, currency: string, currencyMismatch: boolean, opts: { prefix: string; scope: 'project' | 'tag'; tagKey?: string }): ScopedBudget {
    return {
      id: `${opts.prefix}${value}`,
      scope: opts.scope,
      project: value,
      tagKey: opts.tagKey ?? null,
      label: value,
      target: row ? Number(row.target) : 0,
      spent: round(spent),
      currency,
      spentCurrency: currency,
      thresholdPct: row?.thresholdPct ?? 80,
      spentBasis: 'estimate',
      currencyMismatch,
      comparable: false, // estimate undercount → no false green verdict (cost gate)
      over: false,
      nearLimit: false,
    };
  }
}
