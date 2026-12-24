/**
 * `GcpComputeAdapter` — the MOCKED GCP PowerControl adapter (the §3.6 seam #1, design §2/§5.1). Implements
 * `PowerControlV1` against the GCP Compute Engine SDK, with EVERY SDK call MOCKED behind a narrow injected
 * `GcpComputeClient` edge (no live `instances.start`/`stop`, no money — live = GATE-D). The GCP analog of
 * `AzureComputeService.start`/`deallocate`/`getManagedVm`/`casOverrideTag`.
 *
 * DELIBERATELY ORG-UNAWARE (design §2): this is the LOW-LEVEL SDK seam. The org/nonce/spot ISOLATION GATE (G7) is
 * enforced ONE LAYER ABOVE in the org-bound façade (the `MtVmOpsService.resolveLive` pattern), BEFORE this adapter
 * is ever called — so a caller can never reach `start`/`stop` without passing the live gate. This adapter only
 * EXECUTES a power action the pure domain already decided.
 *
 * READ-ONLY ON INTENT (design §5.2 G9, DOMAIN §2): the adapter calls ONLY `instances.start`/`stop`/`get` and a
 * label CAS for the OVERRIDE intent (the activator/UI path, NOT a worker call). It NEVER writes a `manualOverride`
 * intent label from the power path; there is NO terminate/delete method (A7 — terminate destroys the root disk).
 *
 * Spot-only honesty: `priority` is mapped from `provisioningModel='SPOT'` / legacy `preemptible=true` → 'spot';
 * everything else → 'regular'. A non-stoppable root device throws rather than silently no-op'ing.
 */
import { Injectable } from '@nestjs/common';
import type { AccountRefV1, ManagedBoxV1, PowerControlV1, ScheduleTagInputV1, TagMap, VmLocatorV1 } from '../provider-seam';
import type { DelegatedUserCredential } from '../../auth/obo/delegated-credential';
import { classifyGcpError, type GcpErrorClass } from './gcp-error';
import { parseGcpInstanceName, gcpLabelsToCanonicalTags, canonicalTagsToGcpLabels, toFullResourceName, isWellFormedGcpInstanceName, type GcpInstanceCoords } from './gcp-locator';

/** GCP `machineType` can be a full URL (`.../machineTypes/e2-standard-4`) or the bare type — return the bare type
 *  (the last path segment). Pure string work; never fetches. Empty/non-string → undefined (never a fabricated size). */
function shortMachineType(machineType: string | undefined): string | undefined {
  if (typeof machineType !== 'string' || machineType.length === 0) return undefined;
  const seg = machineType.split('/').pop();
  return seg && seg.length > 0 ? seg : undefined;
}

/** A typed, diagnosable GCP power error — carries the canonical class + the operation/ids that produced it (§3.7).
 *  Secrets are never included; the class drives the operator action (raise quota vs change zone vs wait). */
export class GcpPowerError extends Error {
  constructor(
    readonly errorClass: GcpErrorClass,
    readonly operation: string,
    readonly resourceId: string,
    cause?: unknown,
  ) {
    super(`gcp ${operation} failed (${errorClass}) for ${resourceId}`);
    this.name = 'GcpPowerError';
    if (cause !== undefined) (this as { cause?: unknown }).cause = cause;
  }
}

/** The native GCP Compute instance shape the SDK returns (the subset we read). MOCKED in tests. */
export interface GcpNativeInstance {
  /** The instance's GCP `selfLink` or full-resource-name — normalized to the canonical id by the adapter. */
  selfLink?: string;
  name: string;
  zone: string;
  machineType: string;
  status: string; // RUNNING | TERMINATED | STOPPING | PROVISIONING | STAGING | SUSPENDED | ...
  scheduling?: {
    provisioningModel?: string;
    preemptible?: boolean;
    /** Spot eviction action on interruption ('STOP' | 'DELETE') → ManagedBoxV1.evictionPolicy. GCP has NO custom bid. */
    instanceTerminationAction?: string;
  } | null;
  labels?: Record<string, string> | null;
  /** The root disk's type (persistent vs the rare local-ssd-only root) — for scale-to-zero stoppability. */
  rootDeviceType?: 'persistent-disk' | 'instance-store' | 'unknown';
}

/**
 * The narrow GCP SDK edge (§3.6) — the ONLY surface the adapter calls. MOCKED in tests; the live impl wraps
 * `@google-cloud/compute` InstancesClient (get/start/stop) + a labels set for the override CAS. Each method takes the
 * minted credential's access token (never a stored secret). `get` returns null when the instance is absent.
 */
export interface GcpComputeClient {
  get(args: { accessToken: string; project: string; zone: string; name: string }): Promise<GcpNativeInstance | null>;
  start(args: { accessToken: string; project: string; zone: string; name: string }): Promise<void>;
  stop(args: { accessToken: string; project: string; zone: string; name: string }): Promise<void>;
  /** Compare-and-set the instance labels using GCP's `labelFingerprint` precondition (the GCP optimistic-lock). */
  setLabels(args: {
    accessToken: string;
    project: string;
    zone: string;
    name: string;
    labels: Record<string, string>;
    expectFingerprint: string | null;
  }): Promise<{ written: boolean }>;
}

/** Mints the per-account access token (the IdentityModel seam) — injected so the adapter never holds a secret. */
export type GcpTokenMinter = (acct: AccountRefV1) => Promise<{ accessToken: string }>;

@Injectable()
export class GcpComputeAdapter implements PowerControlV1 {
  constructor(
    private readonly client: GcpComputeClient,
    private readonly mintToken: GcpTokenMinter,
  ) {}

  /** Read the live managed box (power state + labels-as-tags + priority). Returns null if absent. The label gate is a
   *  SEPARATE pure call (`vmBelongsToOrgAccount`) one layer up — getManagedBox does NOT enforce the nonce (design §5.1). */
  async getManagedBox(acct: AccountRefV1, loc: VmLocatorV1): Promise<ManagedBoxV1 | null> {
    const coords = this.coords(acct, loc);
    const { accessToken } = await this.mintToken(acct);
    const inst = await this.callSdk('get', loc.resourceId, () =>
      this.client.get({ accessToken, project: coords.project, zone: coords.zone, name: coords.name }),
    );
    if (!inst) return null;
    // The box's resourceId is the LIVE instance's own identity (its selfLink), NOT the requested locator's id — so the
    // façade's name-reuse/spoof guard (`managed.resourceId === requested.resourceId`) is meaningful: a box whose live
    // selfLink differs from the requested id (a deleted+recreated/name-reused instance) is caught. We fall back to the
    // requested id ONLY when the native shape carries no usable selfLink (the grammar still validates whatever we use).
    const liveResourceId = this.nativeResourceId(inst, coords.resourceId);
    // Derive the rich region/coordinates from the LIVE identity (the same `liveResourceId`), NOT the request locator —
    // so `region`/`coordinates` are a true re-shape of the live read, internally consistent with `name: inst.name`, and
    // a name-reuse box whose live selfLink differs from the request cannot ship request-derived coordinates. The
    // fallback to the request-parsed `coords` mirrors the resourceId fallback exactly (no usable live selfLink).
    const liveCoords = parseGcpInstanceName(liveResourceId) ?? coords;
    return this.toManagedBox(inst, liveResourceId, liveCoords);
  }

  /** The instance's own canonical id, derived from the native `selfLink` (normalized + grammar-validated). Falls back
   *  to the requested id when the native shape has no well-formed selfLink — never returns a half-parsed/invalid id. */
  private nativeResourceId(inst: GcpNativeInstance, requestedResourceId: string): string {
    if (typeof inst.selfLink === 'string' && inst.selfLink.length > 0) {
      const canonical = toFullResourceName(inst.selfLink);
      if (isWellFormedGcpInstanceName(canonical)) return canonical;
    }
    return requestedResourceId;
  }

  /** Converge UP: start a TERMINATED/stopped box. Throws a typed GcpPowerError the caller maps to a SpotBlockClass. */
  async start(acct: AccountRefV1, loc: VmLocatorV1): Promise<void> {
    const coords = this.coords(acct, loc);
    const { accessToken } = await this.mintToken(acct);
    await this.callSdk('start', loc.resourceId, () =>
      this.client.start({ accessToken, project: coords.project, zone: coords.zone, name: coords.name }),
    );
  }

  /** Converge DOWN: stop/scale-to-zero. KEEPS the persistent root disk (data retained). A non-stoppable root
   *  (instance-store) throws rather than silently no-op'ing (design §2/§5.1). */
  async stop(acct: AccountRefV1, loc: VmLocatorV1): Promise<void> {
    const coords = this.coords(acct, loc);
    const { accessToken } = await this.mintToken(acct);
    const inst = await this.callSdk('get', loc.resourceId, () =>
      this.client.get({ accessToken, project: coords.project, zone: coords.zone, name: coords.name }),
    );
    if (inst && inst.rootDeviceType === 'instance-store') {
      throw new GcpPowerError('unknown', 'stop', loc.resourceId, 'instance-store root cannot be stopped (only deleted)');
    }
    await this.callSdk('stop', loc.resourceId, () =>
      this.client.stop({ accessToken, project: coords.project, zone: coords.zone, name: coords.name }),
    );
  }

  /**
   * Compare-and-set the OVERRIDE intent label (the activator/UI wake path — NOT a worker call, NOT a power op). The
   * precondition is the GCP `labelFingerprint` of the prior read (the optimistic-lock the SDK exposes). Returns
   * whether the write happened so a lost race is OBSERVABLE, never a silent clobber (design §2 codex F5).
   * NOTE (G9): this writes the OVERRIDE label only via the explicit activator path; the worker/reconcile path never
   * calls it. `next` is translated camelCase tags → GCP labels (the §1 key map).
   */
  async casOverrideTag(
    acct: AccountRefV1,
    loc: VmLocatorV1,
    expectActionId: string | null,
    next: TagMap,
  ): Promise<{ written: boolean }> {
    const coords = this.coords(acct, loc);
    const { accessToken } = await this.mintToken(acct);
    const labels = canonicalTagsToGcpLabels(next);
    return this.callSdk('setLabels', loc.resourceId, () =>
      this.client.setLabels({
        accessToken,
        project: coords.project,
        zone: coords.zone,
        name: coords.name,
        labels,
        expectFingerprint: expectActionId, // the prior intent's fingerprint/actionId, mirroring Azure casOverrideTag
      }),
    );
  }

  /**
   * Schedule-label write — MOCKED-ABSENT (Wave 3, design Decision B): GCP schedule support is NOT built yet, so this
   * throws a DOCUMENTED "not supported" rather than fabricating a success (the §4.0 honesty rule — a fake success
   * would silently lose the user's schedule on GCP). When built it mirrors `casOverrideTag` (a labels set over the
   * existing labels, merge-only-the-schedule-keys). Until then it is a loud, typed not-supported error.
   */
  async setScheduleTag(_acct: AccountRefV1, loc: VmLocatorV1, _schedule: ScheduleTagInputV1): Promise<void> {
    throw new GcpPowerError('unknown', 'setScheduleTag', loc.resourceId, 'GCP schedule-label write is not supported yet (mocked-absent — not fabricated)');
  }

  // OBO delegated per-user methods (AUTH-ARCHITECTURE §3d, W4) — Azure-only this wave (§7-W4). GCP's per-user
  // authorization is WIF/impersonation, a distinct model not built here — so these throw a DOCUMENTED "not supported"
  // rather than fabricating a success (the §4.0 honesty rule). The interactive OBO path is only wired to Azure.
  async startAsUser(_acct: AccountRefV1, loc: VmLocatorV1, _cred: DelegatedUserCredential): Promise<void> {
    throw new GcpPowerError('unknown', 'startAsUser', loc.resourceId, 'GCP delegated (OBO) power is not supported (Azure-only, W4)');
  }
  async stopAsUser(_acct: AccountRefV1, loc: VmLocatorV1, _cred: DelegatedUserCredential): Promise<void> {
    throw new GcpPowerError('unknown', 'stopAsUser', loc.resourceId, 'GCP delegated (OBO) power is not supported (Azure-only, W4)');
  }
  async casOverrideTagAsUser(_acct: AccountRefV1, loc: VmLocatorV1, _cred: DelegatedUserCredential, _expectActionId: string | null, _next: TagMap): Promise<{ written: boolean }> {
    throw new GcpPowerError('unknown', 'casOverrideTagAsUser', loc.resourceId, 'GCP delegated (OBO) tag write is not supported (Azure-only, W4)');
  }

  /**
   * Parse the locator into GCP coords AND re-gate the id's authority BEFORE any SDK call (the GCP twin of
   * Azure `resolve()` / AWS `resolve()`):
   *  1. a malformed id is refused (never proceed with a half-parsed id — G4);
   *  2. CROSS-PROJECT IDOR / confused-deputy refusal — the selfLink's embedded `project` is part of the authority
   *     and MUST equal the bound account's project (`acct.accountScopeId` = the GCP project, provider-seam.ts).
   *     A caller passing a selfLink for project B while their account is bound to project A would otherwise drive
   *     the SDK against project B under A's minted token (a cross-project confused deputy). Refused here with ZERO
   *     SDK call — identical placement + semantics to the Azure subscription / AWS account checks (azure-power-
   *     control.ts:132, aws-power-control.ts:137). Folded into `coords()` so EVERY SDK-calling method (getManagedBox/
   *     start/stop/casOverrideTag) is gated in ONE place and none can reach the SDK without the check.
   */
  private coords(acct: AccountRefV1, loc: VmLocatorV1) {
    const c = parseGcpInstanceName(loc.resourceId);
    if (!c) throw new GcpPowerError('not_found', 'parse', loc.resourceId, 'locator resourceId is not a GCP instance id');
    if (c.project !== acct.accountScopeId) {
      throw new GcpPowerError('cross_account', 'parse', loc.resourceId, 'locator project does not match the account scope');
    }
    return c;
  }

  /** Run an SDK call, converting any thrown provider error into a typed, classified GcpPowerError (§3.7 diagnosability). */
  private async callSdk<T>(operation: string, resourceId: string, fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (raw) {
      throw new GcpPowerError(classifyGcpError(raw), operation, resourceId, raw);
    }
  }

  /** Map a native GCP instance INTO the canonical ManagedBoxV1 (labels→tags, status→powerState, scheduling→priority).
   *  `coords` are parsed from the LIVE instance's own identity (its selfLink) by the caller — falling back to the
   *  request-parsed coords only when the live shape carries no usable selfLink — so the rich region/coordinates are a
   *  pure RE-SHAPE of the live read (NO new live call), internally consistent with `name: inst.name`. */
  private toManagedBox(inst: GcpNativeInstance, resourceId: string, coords: GcpInstanceCoords): ManagedBoxV1 {
    const provisioningModel = (inst.scheduling?.provisioningModel ?? '').toUpperCase();
    const isSpot = provisioningModel === 'SPOT' || inst.scheduling?.preemptible === true;
    // STANDARD, or absent (GCP's default), is a plain instance. Any OTHER model is one this adapter does not know,
    // and it is `unknown` rather than a guessed kind (2026-09-19) — the gates fail closed on it.
    const priority = isSpot ? 'spot' : provisioningModel === '' || provisioningModel === 'STANDARD' ? 'regular' : 'unknown';
    return {
      resourceId,
      powerState: this.mapPowerState(inst.status),
      priority,
      rootDeviceType: inst.rootDeviceType ?? 'persistent-disk',
      tags: gcpLabelsToCanonicalTags(inst.labels), // INVERSE-map GCP labels → canonical tag keys (the gate reads these)
      // RICH WORKER FIELDS (seam-rewire-DESIGN open-question 10) — a pure RE-SHAPE of the SAME `get` read (NO new call).
      // GCP has NO resource-group concept (Azure-only) → `resourceGroup` ABSENT; GCP has NO per-instance spot BID
      // (Spot pricing is dynamic, not customer-set) → `maxPrice` ABSENT (documented absence, never faked $0/0).
      name: inst.name,
      region: coords.region, // zone-derived (`us-central1-a` → `us-central1`)
      size: shortMachineType(inst.machineType), // last path segment of the machineType URL (or the bare type)
      // GCP spot eviction action ('STOP'|'DELETE') — DISTINCT spot-taxonomy concept (kept separate from any bid).
      evictionPolicy: inst.scheduling?.instanceTerminationAction || undefined,
      // parsed coordinates: GCP's native call is by `{project, zone, name}`.
      coordinates: { group: coords.project, region: coords.region, zone: coords.zone, name: coords.name },
    };
  }

  /** Map the GCP native status → the canonical power state. GCP TERMINATED is the scaled-to-zero `deallocated`. */
  private mapPowerState(status: string): ManagedBoxV1['powerState'] {
    switch (status.toUpperCase()) {
      case 'RUNNING':
        return 'running';
      case 'TERMINATED':
      case 'SUSPENDED':
        return 'deallocated'; // GCP TERMINATED ≡ Azure deallocated (the scale-to-zero state)
      case 'STOPPING':
      case 'SUSPENDING':
        return 'stopping';
      case 'PROVISIONING':
      case 'STAGING':
        return 'starting';
      default:
        return 'unknown';
    }
  }
}
