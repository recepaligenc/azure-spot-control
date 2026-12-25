import { useEffect, useRef, useState } from 'react';
import type { ExpressAvailabilityV1 } from '@idlezero/contracts';
import { api } from '../api';
import { readExpressAvailability } from '../ui-model/expressAvailability';

/**
 * Reads the server's express-connect readiness ONCE for the screen that calls it (not once per row) and shares it with
 * every express control below. `null` means UNKNOWN: still loading, the request failed, or the answer was not the
 * contract's shape. Unknown never disables anything — only an explicit `ready: false` from the server does; the
 * connect wizard still checks the same endpoint when the person starts it.
 */
export function useExpressAvailability(enabled: boolean): ExpressAvailabilityV1 | null {
  const [availability, setAvailability] = useState<ExpressAvailabilityV1 | null>(null);
  const requested = useRef(false);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => {
    if (!enabled || requested.current) return;
    requested.current = true;
    void (async () => {
      try {
        const answer = readExpressAvailability(await api.mt.express.availability());
        if (mounted.current && answer) setAvailability(answer);
      } catch {
        // A failed read leaves the state UNKNOWN on purpose (never claim "off" without the server saying so);
        // the wizard repeats the check and reports the real failure when the person starts it.
      }
    })();
  }, [enabled]);
  return availability;
}
