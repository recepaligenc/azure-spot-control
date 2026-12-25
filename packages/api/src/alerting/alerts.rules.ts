import type { Alert } from '@idlezero/contracts';

// Pure alerting rules (§3.6 domain-pure): current ground state in → Alert[] out. No DB/HTTP/SDK — so a
// failure is reproducible in a unit test, and the alerting POLICY (which verdict → which severity) lives in
// one place. The underlying VERDICTS are computed upstream by ONE source of truth each: spot-block (shared
// with the VM cards + system-health, review B1) and BudgetService.over/nearLimit (review M1). Categories
// stay DISTINCT (spot gate): eviction ≠ capacity ≠ quota ≠ budget ≠ worker-stalled.

export interface AlertVmState {
  id: string;
  name: string;
  capacityBlocked: boolean; // spot-block verdict (>= threshold failures, not quota) — NOT the raw first-failure
  quotaBlocked: boolean; // spot-block verdict (subscription vCPU quota cap)
  evicted: boolean; // Azure preempted it (evictedAt open) and it has not been seen running since
}

export interface AlertBudgetState {
  over: boolean; // BudgetService's authoritative verdict (billed, same-currency, comparable) — reused, not re-derived
  nearLimit: boolean;
  detail: string; // presentation, built upstream WITH currency (review m1)
}

export interface AlertWorkerState {
  stalled: boolean; // the reconcile loop is not progressing (stale heartbeat)
}

export interface AlertInputs {
  budget: AlertBudgetState | null; // null unless a comparable budget verdict exists — never alert on unknown
  vms: AlertVmState[];
  worker: AlertWorkerState | null;
}

export function evaluateAlerts(input: AlertInputs): Alert[] {
  const alerts: Alert[] = [];

  // ── Budget — reuse BudgetService's verdict verbatim (no duplicated/divergent threshold, review M1) ──
  if (input.budget) {
    if (input.budget.over) {
      alerts.push({ id: 'budget:breach', severity: 'critical', category: 'budget', title: 'Budget exceeded', detail: input.budget.detail });
    } else if (input.budget.nearLimit) {
      alerts.push({ id: 'budget:warn', severity: 'warning', category: 'budget', title: 'Budget nearly spent', detail: input.budget.detail });
    }
  }

  // ── Worker stalled (fleet-wide, critical — nothing is reconciling) ──
  if (input.worker?.stalled) {
    alerts.push({ id: 'worker:stalled', severity: 'critical', category: 'worker-stalled', title: 'Reconcile worker stalled', detail: 'The control loop is not progressing — power state may be drifting from intent.' });
  }

  // ── Per-VM spot signals — DISTINCT categories, exactly ONE per VM (most-actionable first; no double-count) ──
  for (const vm of input.vms) {
    if (vm.quotaBlocked) {
      alerts.push({ id: `quota:${vm.id}`, severity: 'warning', category: 'quota', title: 'vCPU quota reached', detail: `${vm.name} cannot start — the regional spot vCPU quota is exhausted. Request a quota increase or free capacity.`, vmId: vm.id, vmName: vm.name });
    } else if (vm.capacityBlocked) {
      alerts.push({ id: `capacity:${vm.id}`, severity: 'warning', category: 'capacity', title: 'Spot capacity unavailable', detail: `${vm.name} cannot start — no spot capacity in its region/size. The worker keeps retrying; start it manually elsewhere if urgent.`, vmId: vm.id, vmName: vm.name });
    } else if (vm.evicted) {
      // a genuine eviction that is NOT (yet) a capacity/quota block: Azure preempted it, the worker is recovering it.
      // Informational, but a DISTINCT signal — a VM stuck here without recovering is the spot box's key risk (review B2).
      alerts.push({ id: `eviction:${vm.id}`, severity: 'info', category: 'eviction', title: 'Recently preempted', detail: `${vm.name} was evicted by Azure (spot preemption); the worker is bringing it back.`, vmId: vm.id, vmName: vm.name });
    }
  }

  return alerts;
}
