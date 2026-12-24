/**
 * The REAL Azure provider adapter (design §3). Turns a raw Event Grid / Activity-Log batch body into N normalized
 * events. PURE + hostile-safe: it never throws on a garbage body, never follows a URL field (`validationUrl`/`data.url`
 * — T6 SSRF), and never lets a `__proto__` key in the payload pollute the prototype. The subscription id is parsed
 * ONLY from the Azure resource-id grammar of `subject`/resourceId (not a free-form payload field).
 */
import { NormalizedProviderEvent, ProviderEventAdapter } from './provider-event-adapter';
import { createHash } from 'node:crypto';

/** A loose view of a single raw Event Grid event (we read only the fields we trust + validate). */
interface RawAzureEvent {
  id?: unknown;
  eventType?: unknown;
  eventTime?: unknown;
  subject?: unknown;
  resourceId?: unknown;
  data?: Record<string, unknown> | null;
}

/** Azure resource-id grammar — extract the subscription id from `/subscriptions/<sub>/...`. Returns '' if absent. */
function subscriptionFromResourceId(id: string): string {
  const m = /\/subscriptions\/([^/]+)\//i.exec(id);
  return m ? m[1] : '';
}

/**
 * The full Azure VM resource-id grammar (T6 — design §5): a usable `vmAzureId` MUST be a well-formed
 * `/subscriptions/<sub>/resourceGroups/<rg>/providers/Microsoft.Compute/virtualMachines/<name>` id. A free-form /
 * traversal-shaped / injected string (e.g. `../../etc`, a bare word, an arbitrary URL) does NOT match and is marked
 * malformed BEFORE any record/dedupe write or collection-name build — so a grammar-invalid id never reaches the store.
 */
const VM_RESOURCE_ID =
  /^\/subscriptions\/[^/]+\/resourceGroups\/[^/]+\/providers\/Microsoft\.Compute\/virtualMachines\/[^/]+$/i;
function isWellFormedVmId(id: string): boolean {
  return VM_RESOURCE_ID.test(id);
}

/** A safe string read — coerces only real strings, never an object/array (defends against injected shapes). */
function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

export class AzureEventAdapter implements ProviderEventAdapter {
  normalizeBatch(rawBatch: unknown): NormalizedProviderEvent[] {
    if (!Array.isArray(rawBatch)) return []; // a non-array body is malformed transport → nothing to process
    const out: NormalizedProviderEvent[] = [];
    for (const raw of rawBatch as RawAzureEvent[]) {
      out.push(this.normalizeOne(raw ?? {}));
    }
    return out;
  }

  /**
   * The Event-Grid-schema subscription-validation handshake (design §4.1): if the batch carries a
   * SubscriptionValidationEvent, return its validationCode to echo. We NEVER touch `validationUrl` (T6 — no fetch).
   */
  extractValidationCode(rawBatch: unknown): string | null {
    if (!Array.isArray(rawBatch)) return null;
    for (const raw of rawBatch as RawAzureEvent[]) {
      if (str(raw?.eventType).endsWith('SubscriptionValidationEvent')) {
        const data = (raw?.data ?? {}) as Record<string, unknown>;
        const code = str(data.validationCode);
        if (code) return code;
      }
    }
    return null;
  }

  private normalizeOne(raw: RawAzureEvent): NormalizedProviderEvent {
    const id = str(raw.id);
    const data = (raw.data && typeof raw.data === 'object' ? raw.data : {}) as Record<string, unknown>;
    const claims = (data.claims && typeof data.claims === 'object' ? data.claims : {}) as Record<string, unknown>;

    /**
     * TWO DIFFERENT AZURE ENVELOPES REACH THIS ADAPTER, and only one of them was handled (measured against Azure's
     * own topic-type registry, 2026-08-08).
     *
     * Azure publishes NO `Microsoft.Compute` system topic at all. What actually arrives is:
     *
     *   1. `Microsoft.Resources.Resource{Write,Delete,Action}{Success,Failure,Cancel}` — the Activity-Log envelope.
     *      `subject` IS the VM's ARM id and the VM operation is in `data.operationName`. This is the shape the
     *      adapter was written for, and for this shape it is correct.
     *
     *   2. `Microsoft.ResourceNotifications.HealthResources.AvailabilityStatusChanged` — a SEPARATE topic type,
     *      and the ONLY one that reports WHY a machine became unavailable. Its `subject` is NOT the VM: it points at
     *      `<vm-id>/providers/Microsoft.ResourceHealth/availabilityStatuses/current`. The VM is in
     *      `data.resourceInfo.properties.targetResourceId`, and the health fields are nested there too.
     *
     * Why this mattered more than it looked: the id grammar check below rejects anything that is not a well-formed
     * VM id, so shape 2 was marked MALFORMED and discarded before any classification ran. The health envelope is
     * exactly the one carrying preemption evidence, so eviction detection over webhooks could never have fired —
     * and it would have failed SILENTLY, since a discarded event looks the same as no event.
     */
    const health = (data.resourceInfo && typeof data.resourceInfo === 'object'
      ? ((data.resourceInfo as Record<string, unknown>).properties as Record<string, unknown> | undefined)
      : undefined) ?? {};

    // Prefer the health envelope's explicit target: for shape 2 the `subject` is the availability-status path, not
    // the machine. For shape 1 `targetResourceId` is absent and `subject` is already correct.
    const vmAzureId = str(health.targetResourceId) || str(raw.subject) || str(raw.resourceId);

    const subscriptionId = subscriptionFromResourceId(vmAzureId);
    const healthText = (value: unknown, reason = true): string | null => {
      const text = str(value);
      if (!text) return null;
      const clean = Array.from(text).map(c => c.charCodeAt(0) >= 32 && c.charCodeAt(0) !== 127 ? c : '�').join('');
      return clean.length > 256 && reason ? clean.slice(0, 255) + '�' : clean.slice(0, 256);
    };
    const hasHealth = typeof data.resourceHealthReason === 'string' ||
      ['reason', 'reasonType', 'summary', 'availabilityState', 'previousAvailabilityState'].some(key => Object.hasOwn(health, key)) ||
      str(raw.eventType).toLowerCase() === 'microsoft.resourcenotifications.healthresources.availabilitystatuschanged';
    const base: NormalizedProviderEvent = {
      providerEventId: id,
      // v2 cloud-agnostic fields + the v1 Azure aliases (design F1) — Azure's realization is the ARM id / subscription.
      boxResourceId: vmAzureId,
      accountScopeId: subscriptionId,
      vmAzureId,
      subscriptionId,
      operation: str(data.operationName),
      status: str(data.status),
      /**
       * The preemption evidence, read from EITHER envelope.
       *
       * `data.resourceHealthReason` is the flat field the adapter already expected. The health envelope carries the
       * same information nested and under different names, so those are read too — most specific first.
       *
       * HONEST LIMIT (§1.2): which exact STRING Azure emits for a spot preemption has NOT been observed against a
       * real eviction — that needs a live evicted VM, which is owner-gated spend. Until then the classifier's
       * allowlist may not match, and that is deliberately the SAFE direction: an unmatched reason yields
       * `unknown-platform-deallocate` (recorded, never alarmed), never a false `evicted`. What this change fixes is
       * that the reason now REACHES the classifier at all instead of the whole event being discarded as malformed.
       */
      resourceHealthReason:
        str(data.resourceHealthReason) ||
        str(health.reason) ||
        str(health.reasonType) ||
        str(health.summary) ||
        null,
      ...(hasHealth ? { resourceHealth: {
        reason: healthText(str(data.resourceHealthReason) || health.reason),
        reasonType: healthText(health.reasonType), summary: healthText(health.summary, false),
      }, resourceHealthDigest: createHash('sha256').update(JSON.stringify([
        str(data.resourceHealthReason), str(health.reason), str(health.reasonType), str(health.summary),
      ])).digest('hex') } : {}),
      callerAppId: str(claims.appid) || str(claims.azp) || str(data.caller) || null,
      eventTime: str(raw.eventTime),
    };

    // validation: a usable event MUST have a provider id AND a WELL-FORMED Azure VM resource id (T6 — not merely a
    // non-empty string). A grammar-invalid id (traversal/injection/free-form) is marked malformed → recorded
    // `rejected:malformed-payload`, never classified/applied and never used to build a collection name.
    if (!base.providerEventId || !base.boxResourceId || !isWellFormedVmId(base.boxResourceId)) {
      return { ...base, malformed: true };
    }
    return base;
  }
}
