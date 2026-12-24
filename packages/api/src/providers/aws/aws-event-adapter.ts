/**
 * The REAL AWS EventBridge adapter body (design §3.2) — gives the mocked-seam `AwsEventAdapter` a real
 * `normalizeBatch`. Turns a raw EventBridge delivery (a single CloudEvents/EventBridge JSON object OR an array) into
 * N normalized events. PURE + hostile-safe: it NEVER throws on a garbage body, NEVER follows a URL field (T6 SSRF),
 * and NEVER lets a `__proto__` key pollute the prototype. The box id is recomposed ONLY from the EventBridge
 * `region`/`account` envelope + the `detail.instance-id`, re-validated through the instance-ARN grammar (T6/A3) —
 * never a free-form payload field.
 *
 * FIELD NAMES (design §1 codex F1): `NormalizedProviderEvent` still ships the `v1` names `vmAzureId`/`subscriptionId`
 * (the generalization to `boxResourceId`/`accountScopeId` is a tracked v2 breaking migration, NOT done here). So this
 * adapter populates `vmAzureId` with the recomposed instance ARN and `subscriptionId` with the 12-digit AWS account.
 *
 * CALLER ATTRIBUTION (design §3.2 codex F4): a plain state-change event carries NO caller identity. The caller is
 * resolved ONLY from a correlated `AWS API Call via CloudTrail` event in the SAME batch (by instance-id); absent it,
 * the caller stays unattributed (`callerAppId=null`) and the lifecycle classifier fails closed to
 * `unknown-platform-deallocate` — never guessed as externally-stopped. The resolved caller is carried in the
 * standard `callerAppId` slot via the `aws-caller.ts` markers (no new contract field — the v2 `callerKind` is unlanded).
 */
import type { NormalizedProviderEvent, ProviderEventAdapter } from '../../mt-events/provider-event-adapter';
import { INSTANCE_ARN, locatorToArn } from './aws-arn';
import { callerMarkerFromCloudTrail } from './aws-caller';

const AWS_ACCOUNT = /^\d{12}$/;
const AWS_REGION = /^[a-z]{2}-[a-z]+-\d+$/i;

/**
 * The ONLY CloudTrail `eventName`s that attribute a power transition (design §3.2 table). A caller event for any
 * OTHER API (a tag read, a describe, an unrelated call) must NEVER stamp the WHO of a stop/start (codex F4 / A2).
 */
const CALLER_EVENT_NAMES = new Set(['stopinstances', 'startinstances', 'terminateinstances']);

/** Max gap between a CloudTrail caller event and the lifecycle event it may attribute (design §3.2 "short window"). */
const CALLER_CORRELATION_WINDOW_MS = 5 * 60 * 1000;

/** A correlated CloudTrail caller marker scoped to its (account, region, instance) + the time it occurred. */
interface CallerHit {
  marker: string;
  account: string;
  region: string;
  atMs: number;
}

/** Parse an ISO time to epoch ms; NaN on a missing/garbage value (a hit with no parseable time can't correlate). */
function parseMs(iso: string): number {
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : NaN;
}

/** A safe string read — coerces only real strings, never an object/array (defends against injected shapes). */
function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

/** A safe object read — only a real, non-array object; never inherits via the prototype (T6 pollution guard). */
function obj(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

/** A raw EventBridge envelope (we read only trusted fields + validate). */
interface RawEventBridge {
  id?: unknown; // the envelope event id — the dedupe seed (providerEventId)
  account?: unknown; // 12-digit AWS account id
  region?: unknown; // the AWS region
  time?: unknown; // ISO occurredAt
  'detail-type'?: unknown; // 'EC2 Instance State-change Notification' | 'EC2 Spot Instance Interruption Warning' | …
  detail?: unknown;
  source?: unknown; // 'aws.ec2' | 'aws.cloudtrail'
}

/** Map an EventBridge detail-type to its normalized operation/reason facts. */
function factsForDetailType(
  detailType: string,
  detail: Record<string, unknown>,
): { operation: string; status: string; resourceHealthReason: string | null } {
  switch (detailType) {
    case 'EC2 Instance State-change Notification': {
      const state = str(detail.state).toLowerCase();
      return { operation: `ec2:state/${state}`, status: 'Succeeded', resourceHealthReason: null };
    }
    case 'EC2 Spot Instance Interruption Warning':
      // the ~2-min pre-warning that an interruption is imminent — the canonical preemption evidence
      return {
        operation: 'ec2:spot-interruption',
        status: 'Succeeded',
        resourceHealthReason: 'spot-interruption-warning',
      };
    case 'EC2 Instance Rebalance Recommendation':
      // advisory (elevated interruption risk) — explicitly NOT an eviction (design §4)
      return { operation: 'ec2:rebalance', status: 'Succeeded', resourceHealthReason: 'rebalance-recommendation' };
    case 'AWS API Call via CloudTrail': {
      // a caller event — WHO stopped/started; the lifecycle fact is carried by the state-change, not this
      const eventName = str(detail.eventName);
      return {
        operation: `cloudtrail:${eventName}`,
        status: str(detail.errorCode) ? 'Failed' : 'Succeeded',
        resourceHealthReason: null,
      };
    }
    default:
      return { operation: 'ec2:unknown', status: '', resourceHealthReason: null };
  }
}

export class AwsEventAdapter implements ProviderEventAdapter {
  /**
   * @param toolRoleMarker the substring identifying OUR assumed-role session in a CloudTrail caller ARN (so a stop
   *        BY US classifies tool-sp, anything else customer). Null/absent → caller attribution stays unknown
   *        (fail-closed; never guessed). A non-secret identifier (the role name), not a credential.
   */
  constructor(private readonly toolRoleMarker: string | null = null) {}

  normalizeBatch(rawBatch: unknown): NormalizedProviderEvent[] {
    // EventBridge delivers a single object; accept an array too (hostile-safe). A non-object/array → nothing.
    const items: unknown[] = Array.isArray(rawBatch)
      ? rawBatch
      : rawBatch && typeof rawBatch === 'object'
        ? [rawBatch]
        : [];
    const raws: RawEventBridge[] = items.map((it) => obj(it) as RawEventBridge);

    // first pass — index CloudTrail caller hits SCOPED to (account, region, instance-id) + time, so a state-change
    // correlates its WHO only from a caller event in the SAME account/region/instance within a short window. Keying
    // by instance-id ALONE would let a hostile cross-account/region entry in the same batch misattribute the caller
    // (A2 cross-account event misrouting) — design §3.2 requires "instance-id + a short time window" (codex F4/A2).
    const callerHits = new Map<string, CallerHit>();
    for (const raw of raws) {
      if (str(raw['detail-type']) !== 'AWS API Call via CloudTrail') continue;
      const detail = obj(raw.detail);
      // ONLY a power-transition call attributes a stop/start — never a tag read or an unrelated API (codex MAJOR).
      if (!CALLER_EVENT_NAMES.has(str(detail.eventName).toLowerCase())) continue;
      // a FAILED call did not move the box — it must NEVER attribute a later stop/start (codex MAJOR). CloudTrail
      // surfaces a failure via `errorCode`/`errorMessage`; either present ⇒ the call did not take effect.
      if (str(detail.errorCode) || str(detail.errorMessage)) continue;
      const account = str(raw.account);
      const region = str(raw.region);
      if (!AWS_ACCOUNT.test(account) || !AWS_REGION.test(region)) continue; // unscopeable → cannot correlate safely
      const instanceId = this.instanceIdFromCloudTrail(detail);
      if (!instanceId) continue;
      const marker = callerMarkerFromCloudTrail(detail, this.toolRoleMarker);
      if (!marker) continue;
      const atMs = parseMs(str(raw.time));
      const key = `${account}|${region}|${instanceId}`;
      // a tool-sp attribution wins over customer if both appear (our own session is authoritative)
      const prev = callerHits.get(key);
      if (!prev || marker === 'aws:tool-sp') callerHits.set(key, { marker, account, region, atMs });
    }

    // second pass — normalize the lifecycle/spot facts, attaching the correlated caller marker.
    const out: NormalizedProviderEvent[] = [];
    for (const raw of raws) {
      if (str(raw['detail-type']) === 'AWS API Call via CloudTrail') continue; // caller events aren't lifecycle facts
      out.push(this.normalizeOne(raw, callerHits));
    }
    return out;
  }

  /** EventBridge needs no body-echo handshake (endpoint ownership is proven at onboarding) → always null. */
  extractValidationCode(_rawBatch: unknown): string | null {
    return null;
  }

  private instanceIdFromCloudTrail(detail: Record<string, unknown>): string {
    // CloudTrail EC2 calls carry the instance id under requestParameters.instancesSet.items[].instanceId
    const reqParams = obj(detail.requestParameters);
    const instancesSet = obj(reqParams.instancesSet);
    const items = Array.isArray(instancesSet.items) ? instancesSet.items : [];
    for (const item of items) {
      const id = str(obj(item).instanceId);
      if (/^i-[0-9a-f]+$/i.test(id)) return id;
    }
    return '';
  }

  /**
   * Correlate a lifecycle event to a CloudTrail caller hit (design §3.2). Returns the caller marker ONLY when a hit
   * exists for the SAME (account, region, instance-id) AND it occurred within the short window of this event (A2 —
   * a hit from another account/region, or one outside the window, never attributes). When either time is unparseable
   * the time gate is treated as a window MISS (fail-closed) — we never attribute on a guessed time.
   */
  private correlateCaller(
    callerHits: Map<string, CallerHit>,
    account: string,
    region: string,
    instanceId: string,
    eventTimeIso: string,
  ): string | null {
    if (!instanceId) return null;
    const hit = callerHits.get(`${account}|${region}|${instanceId}`);
    if (!hit) return null; // no same-scope caller event in the batch → unattributed (fail-closed)
    const eventMs = parseMs(eventTimeIso);
    if (!Number.isFinite(eventMs) || !Number.isFinite(hit.atMs)) return null; // no trustworthy time → window miss
    if (Math.abs(eventMs - hit.atMs) > CALLER_CORRELATION_WINDOW_MS) return null; // stale → not this transition
    return hit.marker;
  }

  private normalizeOne(raw: RawEventBridge, callerHits: Map<string, CallerHit>): NormalizedProviderEvent {
    const id = str(raw.id);
    const account = str(raw.account);
    const region = str(raw.region);
    const detailType = str(raw['detail-type']);
    const detail = obj(raw.detail);
    const instanceId = str(detail['instance-id']) || str(detail.instanceId);

    // recompose the canonical instance ARN from the TRUSTED envelope (account/region) + instance-id — NEVER a
    // free-form payload field (T6/A3). A malformed account/region/instance-id → null → marked malformed below.
    const arn =
      AWS_ACCOUNT.test(account) && AWS_REGION.test(region) ? locatorToArn(account, region, instanceId) : null;
    const facts = factsForDetailType(detailType, detail);
    // the correlated caller marker (design §3.2) — carried in the standard callerAppId slot; null = unattributed.
    // SCOPED lookup: a caller hit attributes this event ONLY when it shares the SAME (account, region, instance)
    // AND occurred within the short correlation window (A2 — a cross-account/region or stale hit never attributes).
    const callerAppId = this.correlateCaller(callerHits, account, region, instanceId, str(raw.time));

    const boxResourceId = arn ?? ''; // the recomposed AWS instance ARN (design §1 codex F1)
    const base: NormalizedProviderEvent = {
      providerEventId: id,
      // v2 cloud-agnostic fields + the v1 Azure-named aliases (design F1) — AWS's realization is the ARN / account id.
      boxResourceId,
      accountScopeId: account,
      vmAzureId: boxResourceId, // v1 alias; holds the recomposed AWS instance ARN
      subscriptionId: account, // v1 alias; holds the 12-digit AWS account id
      operation: facts.operation,
      status: facts.status,
      resourceHealthReason: facts.resourceHealthReason,
      callerAppId,
      eventTime: str(raw.time),
    };

    // a usable event MUST have a provider id AND a WELL-FORMED instance ARN (T6 — not merely non-empty). A
    // grammar-invalid id (traversal/injection/free-form/cross-account-mismatch) is marked malformed BEFORE any
    // record/dedupe write or collection-name build (mirrors azure-event-adapter.ts:89).
    if (!base.providerEventId || !base.boxResourceId || !INSTANCE_ARN.test(base.boxResourceId)) {
      return { ...base, malformed: true };
    }
    return base;
  }
}
