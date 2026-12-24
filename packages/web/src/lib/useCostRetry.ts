import { useEffect, useState } from 'react';
import { costRetryPending } from '../ui-model/connectionState';

/** Only unlocks a manual check. Reaching the provider deadline neither probes Azure nor creates evidence. */
export function useCostRetry(lastCostRetryAt?: string | null): boolean {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const delay = Date.parse(lastCostRetryAt ?? '') - Date.now();
    if (!(delay > 0)) return;
    const timer = window.setTimeout(() => setNow(Date.now()), Math.min(delay + 1, 2_147_483_647));
    return () => window.clearTimeout(timer);
  }, [lastCostRetryAt, now]);
  return costRetryPending({ lastCostRetryAt });
}
