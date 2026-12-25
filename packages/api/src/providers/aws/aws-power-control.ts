/**
 * The AWS PowerControl adapter (design §3.1) — implements the shared `PowerControlV1` seam over EC2, with the SDK
 * MOCKED behind the `Ec2Port` edge (every `.send()` is a fixture in tests; zero live AWS — GATE-D). It only
 * EXECUTES a power action the pure domain already decided (it makes NO scale/wake decisions). The reconcile worker
 * stays READ-ONLY on intent: `casOverrideTag` is the activator/UI seam, never a worker tag write.
 *
 * GATE PLACEMENT (deliberate, matches the Azure reference — NOT an omission): the managed/spot/org ISOLATION re-gate
 * (managed mark + owner code) is enforced by the M6 APPLICATION layer that consumes this seam
 * (a fresh `getManagedBox` + assertManagedSpot before it decides to act — design §threat-model A2/A3, seam doc
 * "PowerControlV1 is PURE OF DECISIONS"). The Azure reference `AzureComputeService.start/deallocate/casOverrideTag`
 * likewise call the SDK without re-gating `managedBy` (azure-compute.service.ts:186-196, 449-477) — re-gating inside
 * `start()` here would DIVERGE from that contract and duplicate the M6 gate. `getManagedBox` IS the gate (returns
 * null for an unmanaged box); the EXTRA invariant this adapter enforces directly is the cross-account ARN check
 * (resolve() — A3) and the instance-store stop refusal (F8), which are adapter-local safety, not the scale gate.
 *
 * KEY INVARIANTS (each a design ruling, each with a test):
 *  - `loc.name` is the instance-id `i-…` parsed from the ARN — EC2 takes the instance-id, never the ARN (codex F3).
 *  - `stop` maps to StopInstances, NEVER TerminateInstances (terminate destroys the root EBS; we retain data, A7).
 *  - an `instance-store`-rooted box CANNOT be stopped — `stop` throws `not-stoppable`, never a silent no-op (F8).
 *  - `casOverrideTag` is an `expectActionId` compare-and-set under a per-(account,region,instance) mutex; a
 *    precondition miss returns `{written:false}` with ZERO write — never clobbers a fresher intent (codex F5).
 *  - raw EC2 errors are sanitized via the AWS error taxonomy; a start failure maps to a DISTINCT SpotBlockClass.
 */
import { Injectable, Logger, Optional } from '@nestjs/common';
import type {
  AccountRefV1,
  ManagedBoxV1,
  PowerControlV1,
  ScheduleTagInputV1,
  TagMap,
  VmLocatorV1,
} from '../provider-seam';
import type { DelegatedUserCredential } from '../../auth/obo/delegated-credential';
import { KeyedMutex } from '../../azure/keyed-mutex';
import { safeAzureMessage } from '../../azure/azure-error';
import { TAG } from '../../azure/vm-tags';
import { validateScheduleInput } from '../../org/mt-vms/schedule-validate';
import { classifyAwsError } from './aws-error';
import { arnToLocator, accountOfInstanceArn, locatorToArn } from './aws-arn';
import { normalizeEc2PowerState } from './aws-spot-classify';
import {
  ec2,
  type Ec2Instance,
  type Ec2Port,
  type Ec2Tag,
  type DescribeInstancesOutput,
  type DescribeInstanceTypesOutput,
} from './aws-sdk-ports';
import { generationOfManagedValue, OWNERSHIP_NAMES } from '../../azure/ownership-names';

/** The isolation gate tag key + value (design §1 — identical to the Azure gate; tags are first-class on EC2). */
const MANAGED_BY_KEY = OWNERSHIP_NAMES[1].managedBy; // one key in both name generations
/** The override-meta tag the CAS reads its `actionId` from (the AWS analog of Azure `manualOverrideMeta`). */
const OVERRIDE_META_KEY = 'manualOverrideMeta';

/** A typed AWS power-control error carrying a SAFE category + the operation/ids — never a raw SDK message (§3.7). */
export class AwsPowerError extends Error {
  constructor(
    readonly category: string,
    readonly op: string,
    safeMessage: string,
  ) {
    super(safeMessage);
    this.name = 'AwsPowerError';
  }
}

/** Map an EC2 Tags array → a flat TagMap (skips entries with no key; last-wins on a dup key). */
function tagsToMap(tags: Ec2Tag[] | undefined): TagMap {
  const out: TagMap = {};
  for (const t of tags ?? []) {
    const key = typeof t?.Key === 'string' ? t.Key : '';
    if (key) out[key] = typeof t?.Value === 'string' ? t.Value : '';
  }
  return out;
}

/** The single instance out of a DescribeInstances response (the first Reservation's first Instance), or null. */
function firstInstance(out: DescribeInstancesOutput): Ec2Instance | null {
  const inst = out?.Reservations?.[0]?.Instances?.[0];
  return inst ?? null;
}

/** The EC2 region is the AZ minus its trailing zone letter (`us-east-1a` → `us-east-1`). Null if the AZ is absent. */
function regionFromAz(az: string | undefined): string | undefined {
  if (!az) return undefined;
  const m = /^([a-z]{2}-[a-z]+-\d+)[a-z]$/i.exec(az);
  return m ? m[1] : undefined;
}

/** Parse a numeric spot bid ceiling from the EC2 `MaxPrice` STRING; undefined when absent/non-numeric (never $0-faked). */
function parseSpotMaxPrice(maxPrice: string | undefined): number | undefined {
  if (typeof maxPrice !== 'string' || maxPrice.length === 0) return undefined;
  const n = Number(maxPrice);
  return Number.isFinite(n) ? n : undefined;
}

/** Parse the `actionId` out of an override-meta tag JSON value (null on absent/malformed — fail closed). */
function parseOverrideActionId(metaTag: string | undefined): string | null {
  if (!metaTag) return null;
  try {
    const meta = JSON.parse(metaTag) as { actionId?: unknown };
    return typeof meta.actionId === 'string' ? meta.actionId : null;
  } catch {
    return null;
  }
}

@Injectable()
export class AwsPowerControl implements PowerControlV1 {
  private readonly logger = new Logger(AwsPowerControl.name);
  // Serializes tag read-modify-write per (account, region, instance) — the AWS analog of Azure's keyed mutex.
  private readonly tagMutex = new KeyedMutex();

  /**
   * @param ec2For factory: the injected, MOCKED EC2 client (an `Ec2Port`) for an account's minted creds. In tests
   *        a fake returning fixtures; at GATE-D a real `EC2Client` constructed from the STS-assumed credentials.
   *        Defaulted so the DI container can construct the adapter; a real wiring overrides it (Optional ctor dep).
   */
  constructor(
    @Optional()
    private readonly ec2For: (acct: AccountRefV1, region: string) => Ec2Port = () => {
      throw new AwsPowerError('not_wired', 'client', 'AWS EC2 client not wired (mocked seam — inject ec2For; live = GATE-D)');
    },
  ) {}

  /**
   * Resolve the locator's region + instance-id from the canonical ARN (the grammar-gated single source of truth,
   * T6/A3). The ARN is ALWAYS the authority: any `loc.name`/`loc.region` the caller also supplied MUST match the
   * ARN-derived values, else the locator is internally inconsistent (a tampered/mismatched parallel field that could
   * redirect the EC2 call at a different instance/region than the validated ARN) and is rejected — we NEVER trust an
   * unvalidated parallel field over the grammar-gated id (codex blocker — A3 IDOR bypass).
   */
  private resolve(acct: AccountRefV1, loc: VmLocatorV1, op: string): { region: string; instanceId: string } {
    const parsed = arnToLocator(loc?.resourceId);
    if (!parsed || !parsed.region) {
      throw new AwsPowerError('malformed_id', op, 'Box id is not a well-formed EC2 instance ARN');
    }
    // A3 IDOR: the ARN's embedded ACCOUNT is part of the authority — it MUST equal the assumed-role account, else a
    // cross-account ARN (`…:999999999999:instance/…` under account A) would reach EC2. Refused with zero call.
    const arnAccount = accountOfInstanceArn(loc.resourceId);
    if (!arnAccount || !/^\d{12}$/.test(acct.accountScopeId) || arnAccount !== acct.accountScopeId) {
      throw new AwsPowerError('cross_account', op, 'Box ARN account does not match the account scope');
    }
    // a supplied name/region is a redundant hint — it may NOT contradict the ARN (the authority). A mismatch is a
    // malformed/tampered locator, never silently honored.
    if ((loc?.name && loc.name !== parsed.name) || (loc?.region && loc.region !== parsed.region)) {
      throw new AwsPowerError('malformed_id', op, 'Locator name/region contradicts the canonical ARN');
    }
    return { region: parsed.region, instanceId: parsed.name };
  }

  async getManagedBox(acct: AccountRefV1, loc: VmLocatorV1): Promise<ManagedBoxV1 | null> {
    const { region, instanceId } = this.resolve(acct, loc, 'getManagedBox');
    const client = this.ec2For(acct, region);
    let out: DescribeInstancesOutput;
    try {
      // scope the read to the assumed-role account + this instance-id (A3 IDOR: an id outside the account → not-found)
      out = (await client.send(ec2.describeInstances({ InstanceIds: [instanceId] }))) as DescribeInstancesOutput;
    } catch (err) {
      const cat = classifyAwsError(err);
      // a not-found / unauthorized scoped read is a clean "not managed here" → null (not an alarm).
      if (cat === 'not_found' || cat === 'forbidden') return null;
      throw new AwsPowerError(cat, 'getManagedBox', safeAzureMessage(err));
    }
    const inst = firstInstance(out);
    if (!inst || !inst.InstanceId) return null;
    const tags = tagsToMap(inst.Tags);
    // the isolation gate (design §1) — a box without our managedBy tag is NOT ours; never touched.
    if (generationOfManagedValue(tags[MANAGED_BY_KEY]) === null) return null;

    const rootDeviceType: ManagedBoxV1['rootDeviceType'] =
      inst.RootDeviceType === 'ebs' ? 'ebs' : inst.RootDeviceType === 'instance-store' ? 'instance-store' : 'unknown';
    // BLOCKER #1 (seam-rewire-DESIGN §2.0): the LIVE box's own canonical id — rebuilt from the LIVE `inst.InstanceId`
    // (+ the assumed-role account + region), NOT the echoed REQUEST ARN (`loc.resourceId`). This is parity with the
    // Azure/GCP fix; AWS's native id is the IMMUTABLE instance-id (so a same-coordinate reuse is not the equivalent
    // mutable-name hole Azure has), but the contract is uniform: never echo the request id. Fall back to the
    // (already grammar-gated) request id only if the live parts somehow can't form a valid ARN — never a guess.
    const liveResourceId = locatorToArn(acct.accountScopeId, region, inst.InstanceId) ?? loc.resourceId;
    // RICH WORKER FIELDS (seam-rewire-DESIGN open-question 10) — a pure RE-SHAPE of the SAME DescribeInstances read
    // (NO new live call). AWS has NO resource-group concept (Azure-only) → `resourceGroup` is ABSENT (documented).
    const spot = inst.InstanceMarketOptions?.SpotOptions;
    const liveRegion = regionFromAz(inst.Placement?.AvailabilityZone) ?? region; // AZ-derived; ARN region as a floor
    return {
      resourceId: liveResourceId,
      powerState: normalizeEc2PowerState(inst.State?.Name),
      priority: awsPriority(inst.InstanceLifecycle),
      rootDeviceType,
      tags,
      // The display NAME is the EC2 `Name` tag (AWS instances have no first-class name — the `Name` tag is it); DISTINCT
      // from `loc.name` (the instance-id `i-…`). The name-prefix gate matches THIS, never the instance-id.
      name: tags.Name || undefined,
      // resourceGroup intentionally ABSENT — AWS has no resource-group (its grouping is the region/AZ).
      region: liveRegion,
      size: inst.InstanceType || undefined,
      // spot bid / interruption behavior kept DISTINCT (spot taxonomy not collapsed). Absent ⇒ not a custom-bid spot box.
      maxPrice: parseSpotMaxPrice(spot?.MaxPrice),
      evictionPolicy: spot?.InstanceInterruptionBehavior || undefined,
      // parsed coordinates: AWS's native call is by `{region, instanceId}` (the instance-id is `loc.name`/`inst.InstanceId`).
      coordinates: { region: liveRegion, name: inst.InstanceId },
    };
  }

  async start(acct: AccountRefV1, loc: VmLocatorV1): Promise<void> {
    const { region, instanceId } = this.resolve(acct, loc, 'start');
    const client = this.ec2For(acct, region);
    try {
      await client.send(ec2.startInstances({ InstanceIds: [instanceId] }));
    } catch (err) {
      // classify into the DISTINCT taxonomy (capacity ≠ quota ≠ price ≠ sku ≠ auth/network) — never collapsed.
      throw new AwsPowerError(classifyAwsError(err), 'start', safeAzureMessage(err));
    }
  }

  async stop(acct: AccountRefV1, loc: VmLocatorV1): Promise<void> {
    const { region, instanceId } = this.resolve(acct, loc, 'stop');
    const client = this.ec2For(acct, region);

    // F8 PRECONDITION: an instance-store-rooted box CANNOT be stopped (AWS only terminates it). We retain data →
    // refuse loudly rather than silently no-op or (catastrophically) terminate. Read the live root device first.
    const box = await this.getManagedBox(acct, loc);
    if (!box || box.resourceId !== loc.resourceId) {
      throw new AwsPowerError('not_managed', 'stop', 'Fresh managed instance identity could not be verified');
    }
    if (box.rootDeviceType !== 'ebs') {
      throw new AwsPowerError(
        'not-stoppable',
        'stop',
        'Stop requires a verified EBS root volume',
      );
    }
    // An EBS root says nothing about secondary instance-store volumes. Refuse all types supporting
    // local storage until the product has an explicit data-loss contract; absent metadata is not proof.
    if (!box.size || !/^[a-z0-9][a-z0-9-]*\.[a-z0-9]+$/.test(box.size)) {
      throw new AwsPowerError('not-stoppable', 'stop', 'Instance type could not be verified');
    }
    let types: DescribeInstanceTypesOutput;
    try {
      types = await client.send(ec2.describeInstanceTypes({ InstanceTypes: [box.size] })) as DescribeInstanceTypesOutput;
    } catch (err) {
      throw new AwsPowerError(classifyAwsError(err), 'stop', safeAzureMessage(err));
    }
    const type = types?.InstanceTypes?.[0];
    if (types?.NextToken || types?.InstanceTypes?.length !== 1 || type?.InstanceType !== box.size ||
        type.InstanceStorageSupported !== false || type.InstanceStorageInfo !== undefined) {
      throw new AwsPowerError('not-stoppable', 'stop', 'Absence of instance-store volumes could not be verified');
    }
    try {
      // StopInstances — NEVER TerminateInstances (A7): terminate destroys the root EBS; stop retains it.
      await client.send(ec2.stopInstances({ InstanceIds: [instanceId] }));
    } catch (err) {
      throw new AwsPowerError(classifyAwsError(err), 'stop', safeAzureMessage(err));
    }
  }

  async casOverrideTag(
    acct: AccountRefV1,
    loc: VmLocatorV1,
    expectActionId: string | null,
    next: TagMap,
  ): Promise<{ written: boolean }> {
    const { region, instanceId } = this.resolve(acct, loc, 'casOverrideTag');
    const key = `${acct.accountScopeId}/${region}/${instanceId}`;
    // serialize writers per (account,region,instance) so a stale clear can't interleave with a fresh write (F5).
    return this.tagMutex.run(key, async () => {
      const client = this.ec2For(acct, region);
      // read the live override-meta actionId IN-mutex (EC2 has no native CAS — read-verify-then-write).
      let liveTags: TagMap = {};
      try {
        const out = (await client.send(
          ec2.describeInstances({ InstanceIds: [instanceId] }),
        )) as DescribeInstancesOutput;
        const inst = firstInstance(out);
        liveTags = tagsToMap(inst?.Tags);
      } catch (err) {
        throw new AwsPowerError(classifyAwsError(err), 'casOverrideTag', safeAzureMessage(err));
      }
      if (expectActionId !== null) {
        const liveActionId = parseOverrideActionId(liveTags[OVERRIDE_META_KEY]);
        // a newer wake/manual action re-stamped a different actionId → the precondition fails → no-op, no clobber.
        if (liveActionId !== expectActionId) return { written: false };
      }
      // apply the override tags via CreateTags (EC2 tags are an upsert). NEVER DeleteTags here unless `next`
      // explicitly clears — this seam only sets the override-intent tags the activator/UI decided.
      const tags: Ec2Tag[] = Object.entries(next).map(([Key, Value]) => ({ Key, Value }));
      try {
        await client.send(ec2.createTags({ Resources: [instanceId], Tags: tags }));
      } catch (err) {
        throw new AwsPowerError(classifyAwsError(err), 'casOverrideTag', safeAzureMessage(err));
      }
      return { written: true };
    });
  }

  /**
   * Local-port implementation. CreateTags overwrites only these four keys; it never copies a stale tag map.
   * The application must authorize/re-gate the org nonce before invoking the seam. No live transport or
   * application capability is enabled by this adapter. The per-instance mutex only serializes this process;
   * it is not a distributed CAS against outside AWS writers.
   */
  async setScheduleTag(acct: AccountRefV1, loc: VmLocatorV1, schedule: ScheduleTagInputV1): Promise<void> {
    const { region, instanceId } = this.resolve(acct, loc, 'setScheduleTag');
    // The seam carries wall-clock intent, not a timezone. The application validates its resolved IANA zone.
    if (!schedule || typeof schedule.enabled !== 'boolean' || validateScheduleInput(schedule, 'UTC')) {
      throw new AwsPowerError('invalid_schedule', 'setScheduleTag', 'Schedule window is invalid');
    }
    const patch = {
      [TAG.scheduleEnabled]: String(schedule.enabled),
      [TAG.openUk]: schedule.enabled ? schedule.openUk! : '',
      [TAG.closeUk]: schedule.enabled ? schedule.closeUk! : '',
      [TAG.days]: schedule.enabled ? [...schedule.days].sort((a, b) => a - b).join(',') : '',
    };
    return this.tagMutex.run(`${acct.accountScopeId}/${region}/${instanceId}`, async () => {
      const box = await this.getManagedBox(acct, loc);
      if (!box || box.resourceId !== loc.resourceId) {
        throw new AwsPowerError('not_managed', 'setScheduleTag', 'Fresh managed instance identity could not be verified');
      }
      const keys = new Set([...Object.keys(box.tags), ...Object.keys(patch)].filter(key => !key.toLowerCase().startsWith('aws:')));
      if (keys.size > 50) throw new AwsPowerError('tag_limit', 'setScheduleTag', 'Schedule would exceed the instance tag limit');
      try {
        await this.ec2For(acct, region).send(ec2.createTags({ Resources: [instanceId],
          Tags: Object.entries(patch).map(([Key, Value]) => ({ Key, Value })) }));
      } catch (err) {
        throw new AwsPowerError(classifyAwsError(err), 'setScheduleTag', safeAzureMessage(err));
      }
    });
  }

  // OBO delegated per-user methods (AUTH-ARCHITECTURE §3d, W4) — Azure-only this wave (§7-W4). AWS's per-user
  // authorization is STS AssumeRole, a distinct model not built here — so these throw a DOCUMENTED "not supported"
  // rather than fabricating a success (the §4.0 honesty rule). The interactive OBO path is only wired to Azure.
  async startAsUser(_acct: AccountRefV1, _loc: VmLocatorV1, _cred: DelegatedUserCredential): Promise<void> {
    throw new AwsPowerError('not_supported', 'startAsUser', 'AWS delegated (OBO) power is not supported (Azure-only, W4)');
  }
  async stopAsUser(_acct: AccountRefV1, _loc: VmLocatorV1, _cred: DelegatedUserCredential): Promise<void> {
    throw new AwsPowerError('not_supported', 'stopAsUser', 'AWS delegated (OBO) power is not supported (Azure-only, W4)');
  }
  async casOverrideTagAsUser(_acct: AccountRefV1, _loc: VmLocatorV1, _cred: DelegatedUserCredential, _expectActionId: string | null, _next: TagMap): Promise<{ written: boolean }> {
    throw new AwsPowerError('not_supported', 'casOverrideTagAsUser', 'AWS delegated (OBO) tag write is not supported (Azure-only, W4)');
  }
}

/**
 * EC2 `InstanceLifecycle` as a kind (2026-09-19). AWS OMITS it for an on-demand instance — the documented shape, so
 * absent is `regular`. `scheduled` and `capacity-block` are known non-spot purchase models, so they are `regular`
 * too: neither can be evicted by a price. Anything else is a value this adapter does not know, and it is `unknown`
 * rather than a guessed kind, so the gates fail closed on it.
 */
export function awsPriority(lifecycle: string | undefined | null): 'spot' | 'regular' | 'unknown' {
  const v = (lifecycle ?? '').trim().toLowerCase();
  if (v === 'spot') return 'spot';
  if (v === '' || v === 'scheduled' || v === 'capacity-block') return 'regular';
  return 'unknown';
}
