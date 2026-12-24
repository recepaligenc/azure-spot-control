/**
 * The Azure EventSource adapter under `providers/azure` — the Azure realization of the shared `ProviderEventAdapter`
 * seam, ADDITIVE & thin: it WRAPS the EXISTING, real `mt-events/azure-event-adapter.ts` normalization (unchanged) by
 * COMPOSITION, so a seam consumer reaches the whole provider seam from `providers/azure/*` exactly as it reaches the
 * AWS/GCP adapters — one EventSource contract across all three clouds, with Azure's the real reference body.
 *
 * It adds NO normalization logic of its own: every guarantee (hostile-safe on a garbage body, mark a grammar-invalid
 * id malformed, never follow a `validationUrl`/`data.url` — T6 SSRF, never let `__proto__` pollute, surface the
 * subscription-validation handshake code) lives in the wrapped adapter and is preserved verbatim. Wrapping (not
 * re-declaring) is what keeps the single source of truth — the existing adapter is the body, this is the seam handle.
 */
import { AzureEventAdapter } from '../../mt-events/azure-event-adapter';
import type { NormalizedProviderEvent, ProviderEventAdapter } from '../../mt-events/provider-event-adapter';

export class AzureEventSource implements ProviderEventAdapter {
  // compose the existing real adapter (no app-internal mutation; the wrapped body is the single source of truth).
  private readonly inner = new AzureEventAdapter();

  normalizeBatch(rawBatch: unknown): NormalizedProviderEvent[] {
    return this.inner.normalizeBatch(rawBatch);
  }

  extractValidationCode(rawBatch: unknown): string | null {
    return this.inner.extractValidationCode(rawBatch);
  }
}
