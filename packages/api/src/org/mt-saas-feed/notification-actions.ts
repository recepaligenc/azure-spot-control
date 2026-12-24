/** Member-readable notification facts only. Audit-only activity must not leak through stream timing/positions. */
export const NOTIFICATION_ACTIONS = [
  'evicted', 'recovered', 'stop-cause-corrected', 'capacity-blocked', 'quota-blocked', 'budget-over', 'budget-near',
  'cost-anomaly', 'account-access-changed', 'outbox-delivery-failed', 'domain-projection-failed',
] as const;
