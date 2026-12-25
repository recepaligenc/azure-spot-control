/**
 * `GcpEventAdapter` — the MOCKED GCP EventSource adapter (design §3.1, §5.2 G2/G3/G4). Turns a Pub/Sub-wrapped
 * Cloud-Audit-Log batch into N `NormalizedProviderEvent`s. PURE + hostile-safe, EXACTLY mirroring the real
 * `AzureEventAdapter` discipline (azure-event-adapter.ts): it NEVER throws on a garbage body, NEVER follows a URL
 * field (G4 SSRF), NEVER lets a `__proto__` key pollute the prototype, and parses the VM id ONLY through the GCP
 * full-resource-name grammar (`isWellFormedGcpInstanceName`, gcp-locator.ts) — a malformed entry is returned with
 * `malformed=true` (NOT dropped, NOT thrown) so the M5 pipeline records it `rejected` (loud, audited), never a
 * silent no-op (provider-event-adapter.ts contract).
 *
 * Dedupe seed (design §5.1): `providerEventId` = the audit-log entry `insertId` (the stable EVENT identity) — NOT
 * the Pub/Sub `messageId` (a TRANSPORT id that changes on redelivery and would break dedupe).
 *
 * Caller principal (design §3.1a, codex HIGH): `callerPrincipal` = `protoPayload.authenticationInfo.principalEmail`
 * (NOT an Azure app id). The classifier compares it to the bound account's SA email to tell `tool-stopped` from
 * `externally-stopped` — filled here, decided one layer up (provider-neutral, no Azure name leak).
 *
 * Preemption is POSITIVE-evidence only (design §3.1, DOMAIN §4): ONLY a method in `GCP_PREEMPTION_METHODS` means a
 * spot preemption (`evicted`). A plain stop is NEVER guessed as evicted — an unrecognized system stop is
 * `unknown-platform-deallocate` (needs-review).
 */
import type { LifecycleKind } from '@idlezero/contracts';
import { NormalizedProviderEvent, ProviderEventAdapter } from '../../mt-events/provider-event-adapter';
import { isWellFormedGcpInstanceName, parseGcpInstanceName, toFullResourceName } from './gcp-locator';

/** The ONLY audit-log method names that POSITIVELY mean a spot preemption (design §3.1, the GCP analog of M5's
 *  `SPOT_PREEMPTION_REASONS`). A NAMED, fixture-tested constant — `evicted` is emitted for nothing else. */
export const GCP_PREEMPTION_METHODS = ['compute.instances.preempted'] as const;

/** Audit-log methods we recognize for lifecycle classification (a plain stop, a delete, a start, etc.). */
const METHOD = {
  preempted: 'compute.instances.preempted',
  stop: 'compute.instances.stop',
  start: 'compute.instances.start',
  delete: 'compute.instances.delete',
  guestTerminate: 'compute.instances.guestTerminate',
  hostError: 'compute.instances.hostError',
} as const;

/** A safe string read — coerces only real strings, never an object/array (defends against injected shapes). */
function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

/** A loose view of one Pub/Sub push message wrapping a base64 audit-log entry (we read only validated fields). */
interface RawPubSubMessage {
  message?: { data?: unknown; messageId?: unknown; attributes?: Record<string, unknown> | null } | null;
  subscription?: unknown;
}

/** The audit-log LogEntry shape (post-base64-decode) we read — only trusted, validated fields. */
interface RawAuditLogEntry {
  insertId?: unknown;
  logName?: unknown;
  timestamp?: unknown;
  resource?: { labels?: Record<string, unknown> | null } | null;
  protoPayload?: {
    methodName?: unknown;
    resourceName?: unknown;
    status?: { message?: unknown } | null;
    authenticationInfo?: { principalEmail?: unknown } | null;
  } | null;
  operation?: { producer?: unknown } | null;
}

export class GcpEventAdapter implements ProviderEventAdapter {
  /** Normalize a raw Pub/Sub batch body → N events. Never throws on a hostile body (returns malformed entries). */
  normalizeBatch(rawBatch: unknown): NormalizedProviderEvent[] {
    const messages = this.extractMessages(rawBatch);
    return messages.map((m) => this.normalizeOne(m));
  }

  /**
   * GCP Pub/Sub has no Event-Grid-style subscription-validation handshake (endpoint ownership is proven by the
   * OIDC push token, the `ProviderIngestAuth` edge seam, not an echoed code). So there is NO validation code to
   * echo — return null. We NEVER fetch any URL here (G4).
   */
  extractValidationCode(_rawBatch: unknown): string | null {
    return null;
  }

  /** Accept either a single Pub/Sub push (`{message,subscription}`) or an array of them — coerce to a list. */
  private extractMessages(rawBatch: unknown): RawPubSubMessage[] {
    if (Array.isArray(rawBatch)) return rawBatch as RawPubSubMessage[];
    if (rawBatch && typeof rawBatch === 'object') return [rawBatch as RawPubSubMessage];
    return [];
  }

  private normalizeOne(raw: RawPubSubMessage): NormalizedProviderEvent {
    const entry = this.decodeAuditLog(raw);
    const malformedBase = (): NormalizedProviderEvent => ({
      providerEventId: '',
      boxResourceId: '',
      accountScopeId: '',
      vmAzureId: '',
      subscriptionId: '',
      operation: '',
      status: '',
      resourceHealthReason: null,
      callerPrincipal: null,
      eventTime: '',
      malformed: true,
    });
    if (!entry) return malformedBase();

    const proto = entry.protoPayload && typeof entry.protoPayload === 'object' ? entry.protoPayload : {};
    const insertId = str(entry.insertId);
    const rawResourceName = str(proto.resourceName);
    // Normalize a REST self-link / full-resource-name; the GCP grammar is the ONLY parser (G4 — no payload-URL parse).
    const vmResourceId = rawResourceName ? toFullResourceName(rawResourceName) : '';
    const coords = parseGcpInstanceName(vmResourceId);
    const auth = proto.authenticationInfo && typeof proto.authenticationInfo === 'object' ? proto.authenticationInfo : {};

    const accountScopeId = coords?.project ?? ''; // the GCP project this event concerns (cross-checked vs the source binding)
    const base: NormalizedProviderEvent = {
      providerEventId: insertId, // the audit-log entry insertId — the dedupe seed (NOT the Pub/Sub messageId)
      // v2 cloud-agnostic fields + the v1 Azure-named aliases (design F1) — GCP's realization is the full-resource-name / project.
      boxResourceId: vmResourceId,
      accountScopeId,
      vmAzureId: vmResourceId, // v1 alias; the opaque provider resource id (GCP full-resource-name)
      subscriptionId: accountScopeId, // v1 alias; the GCP project this event concerns
      operation: str(proto.methodName),
      status: str(proto.status?.message) || 'Succeeded',
      resourceHealthReason: str(proto.status?.message) || null,
      callerPrincipal: str(auth.principalEmail) || null, // §3.1a — principalEmail, NOT an Azure app id
      callerAppId: null, // Azure-only field stays null for GCP (deprecated; callerPrincipal is the cross-cloud field)
      eventTime: str(entry.timestamp),
    };

    // Validation (G4): a usable event MUST have a provider event id AND a WELL-FORMED GCP full-resource-name (not
    // merely a non-empty string). A grammar-invalid id (traversal/injection/free-form) is marked malformed BEFORE any
    // record/dedupe write or collection-name build — so a grammar-invalid id never reaches the store.
    if (!base.providerEventId || !base.boxResourceId || !isWellFormedGcpInstanceName(base.boxResourceId)) {
      return { ...base, malformed: true };
    }
    return base;
  }

  /** Decode the base64 audit-log entry inside a Pub/Sub push, hostile-safely. Returns null if undecodable/garbage. */
  private decodeAuditLog(raw: RawPubSubMessage): RawAuditLogEntry | null {
    const msg = raw && typeof raw === 'object' && raw.message && typeof raw.message === 'object' ? raw.message : null;
    if (!msg) return null;
    const data = str(msg.data);
    if (!data) return null;
    let parsed: unknown;
    try {
      const json = Buffer.from(data, 'base64').toString('utf8');
      parsed = JSON.parse(json);
    } catch {
      return null; // un-decodable / non-JSON body → malformed (caller marks it), never throws
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    // G4: drop any prototype-pollution keys at the top level before we read fields (defense in depth; we only read
    // known fields below, but a JSON.parse of `{"__proto__":{...}}` must not pollute).
    const safe = JSON.parse(JSON.stringify(parsed), (k, v) =>
      k === '__proto__' || k === 'constructor' || k === 'prototype' ? undefined : v,
    ) as RawAuditLogEntry;
    return safe;
  }
}

/**
 * PURE lifecycle classifier for a normalized GCP event (design §3.1 / §3.1a). Maps the audit-log method + caller
 * principal into the canonical `LifecycleKind`, with POSITIVE-evidence-only preemption. `toolPrincipalEmail` is the
 * bound account's least-priv SA email (decided one layer up); a stop BY that SA is `tool-stopped`, a stop by any
 * other principal is `externally-stopped` — never collapsed (the failure-mode-collapse DOMAIN §4 forbids).
 */
export function classifyGcpLifecycle(ev: NormalizedProviderEvent, toolPrincipalEmail: string | null | undefined): LifecycleKind {
  const method = ev.operation;
  if (ev.malformed) return 'unknown';

  // POSITIVE preemption evidence — the ONLY path to `evicted`.
  if ((GCP_PREEMPTION_METHODS as readonly string[]).includes(method)) return 'evicted';

  if (method === METHOD.start) return 'started';
  if (method === METHOD.delete) return 'deleted';
  if (method === METHOD.guestTerminate || method === METHOD.hostError) return 'host-failure';

  if (method === METHOD.stop) {
    const caller = ev.callerPrincipal ?? null;
    if (caller && toolPrincipalEmail && caller === toolPrincipalEmail) return 'tool-stopped';
    if (caller) return 'externally-stopped'; // a human/gcloud/another SA performed the stop
    // a system stop with no recognizable preemption method and no caller → needs-review, NEVER alarmed as evicted.
    return 'unknown-platform-deallocate';
  }

  // any other recognized-but-not-classified method → unknown (never silently dropped, never guessed as evicted).
  return 'unknown';
}
