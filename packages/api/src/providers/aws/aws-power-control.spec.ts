/**
 * Spec for AwsPowerControl (design §3.1) over a MOCKED EC2 port. Covers getManagedBox/start/stop/casOverrideTag,
 * the instance-store stop guard (codex F8), the CAS stale-expiry race (codex F5), each start block class mapping,
 * and the A2/A3/A7 negative-security cases — each asserting NO side effect (StartInstances/CreateTags call-count 0).
 */
import { AwsPowerControl, AwsPowerError, awsPriority } from './aws-power-control';
import type { AccountRefV1, TagMap, VmLocatorV1 } from '../provider-seam';
import {
  type Ec2Command,
  type Ec2Instance,
  type Ec2Port,
  type DescribeInstancesOutput,
  type DescribeInstanceTypesOutput,
  type StartStopInstancesOutput,
} from './aws-sdk-ports';

const ACCT: AccountRefV1 = {
  provider: 'aws',
  accountScopeId: '123456789012',
  orgScopeId: 'org-1',
  accountRecordId: 'a-1',
  region: 'us-east-1',
  assumeRoleArn: 'arn:aws:iam::123456789012:role/spot-gatekeeper',
  externalId: 'ext-nonce-1',
};
const IID = 'i-0abc123def456';
const ARN = `arn:aws:ec2:us-east-1:123456789012:instance/${IID}`;
const LOC: VmLocatorV1 = { resourceId: ARN, region: 'us-east-1', name: IID };

/** A configurable fake EC2 client recording every command, so a "no side effect" assertion is call-count-based. */
class FakeEc2 implements Ec2Port {
  calls: Ec2Command[] = [];
  constructor(
    private readonly handlers: {
      describe?: () => DescribeInstancesOutput | Promise<DescribeInstancesOutput>;
      describeTypes?: () => DescribeInstanceTypesOutput | Promise<DescribeInstanceTypesOutput>;
      start?: () => StartStopInstancesOutput | Promise<StartStopInstancesOutput>;
      stop?: () => StartStopInstancesOutput | Promise<StartStopInstancesOutput>;
      createTags?: () => Record<string, never> | Promise<Record<string, never>>;
    } = {},
  ) {}
  count(kind: Ec2Command['kind']): number {
    return this.calls.filter((c) => c.kind === kind).length;
  }
  async send(cmd: Ec2Command): Promise<DescribeInstancesOutput | DescribeInstanceTypesOutput | StartStopInstancesOutput | Record<string, never>> {
    this.calls.push(cmd);
    switch (cmd.kind) {
      case 'DescribeInstances':
        return this.handlers.describe ? this.handlers.describe() : { Reservations: [] };
      case 'DescribeInstanceTypes':
        return this.handlers.describeTypes ? this.handlers.describeTypes() : {
          InstanceTypes: [{ InstanceType: 'm5.large', InstanceStorageSupported: false }],
        };
      case 'StartInstances':
        if (this.handlers.start) return this.handlers.start();
        return { StartingInstances: [{ CurrentState: { Name: 'pending' } }] };
      case 'StopInstances':
        if (this.handlers.stop) return this.handlers.stop();
        return { StoppingInstances: [{ CurrentState: { Name: 'stopping' } }] };
      case 'CreateTags':
        return this.handlers.createTags ? this.handlers.createTags() : {};
      case 'DeleteTags':
        return {};
    }
  }
}

const managedInstance = (over: Partial<Ec2Instance> = {}): DescribeInstancesOutput => ({
  Reservations: [
    {
      Instances: [
        {
          InstanceId: IID,
          State: { Name: 'stopped' },
          InstanceLifecycle: 'spot',
          RootDeviceType: 'ebs',
          InstanceType: 'm5.large',
          Tags: [
            { Key: 'managedBy', Value: 'spot-gatekeeper' },
            { Key: 'spotOrg', Value: 'org-nonce-1' },
          ],
          ...over,
        },
      ],
    },
  ],
});

const awsError = (name: string) => Object.assign(new Error(name), { name });
const power = (fake: Ec2Port) => new AwsPowerControl(() => fake);

describe('AwsPowerControl.getManagedBox — read the live box under the account creds (the source of truth)', () => {
  it('returns the normalized managed box (stopped → deallocated, spot, ebs) for OUR tagged instance', async () => {
    const fake = new FakeEc2({ describe: () => managedInstance() });
    const box = await power(fake).getManagedBox(ACCT, LOC);
    expect(box).toMatchObject({ resourceId: ARN, powerState: 'deallocated', priority: 'spot', rootDeviceType: 'ebs' });
    expect(box!.tags.managedBy).toBe('spot-gatekeeper');
    // the EC2 call used the instance-id, NEVER the ARN (codex F3).
    const describe = fake.calls.find((c) => c.kind === 'DescribeInstances')!;
    expect((describe.input as { InstanceIds: string[] }).InstanceIds).toEqual([IID]);
  });

  it('returns null for an instance WITHOUT our managedBy tag (the isolation gate — never touch unmanaged)', async () => {
    const fake = new FakeEc2({ describe: () => managedInstance({ Tags: [{ Key: 'team', Value: 'x' }] }) });
    expect(await power(fake).getManagedBox(ACCT, LOC)).toBeNull();
  });

  // BLOCKER #1 parity (seam-rewire-DESIGN §2.0): resourceId is the LIVE id, rebuilt from inst.InstanceId — not echoed.
  it('returns the LIVE instance-id rebuilt into the ARN as resourceId (not the echoed request ARN)', async () => {
    const fake = new FakeEc2({ describe: () => managedInstance() }); // live InstanceId == IID → same ARN, by reconstruction
    const box = await power(fake).getManagedBox(ACCT, LOC);
    expect(box!.resourceId).toBe(ARN);
  });

  it('NAME-REUSE (parity): when the LIVE InstanceId differs, resourceId reflects the live instance, not the request', async () => {
    // AWS native id is the immutable instance-id, so this is a parity case (not Azure's mutable-name hole), but the
    // contract is uniform: never echo the request id. A live instance with a different id yields a different ARN.
    const LIVE_IID = 'i-0deadbeef99';
    const fake = new FakeEc2({ describe: () => managedInstance({ InstanceId: LIVE_IID }) });
    const box = await power(fake).getManagedBox(ACCT, LOC);
    expect(box!.resourceId).toBe(`arn:aws:ec2:us-east-1:123456789012:instance/${LIVE_IID}`);
    expect(box!.resourceId).not.toBe(LOC.resourceId); // the consumer's guard would FIRE on the mismatch
  });

  it('A3 IDOR: a scoped read that returns not-found/unauthorized → null, never a cross-account leak', async () => {
    const notFound = new FakeEc2({
      describe: () => {
        throw awsError('InvalidInstanceID.NotFound');
      },
    });
    expect(await power(notFound).getManagedBox(ACCT, LOC)).toBeNull();
    const forbidden = new FakeEc2({
      describe: () => {
        throw awsError('UnauthorizedOperation');
      },
    });
    expect(await power(forbidden).getManagedBox(ACCT, LOC)).toBeNull();
  });

  it('marks an injection/free-form id as malformed and makes ZERO EC2 calls (A3 grammar gate)', async () => {
    const fake = new FakeEc2();
    await expect(power(fake).getManagedBox(ACCT, { resourceId: '../../x', name: '', region: '' })).rejects.toBeInstanceOf(
      AwsPowerError,
    );
    expect(fake.calls).toHaveLength(0); // no read ever issued for a malformed id
  });
});

// seam-rewire-DESIGN open-question 10 — getManagedBox now carries the RICH worker fields (a pure RE-SHAPE of the SAME
// DescribeInstances read; NO new live call). The worker mirror/eviction-audit/external-resize inputs ride the seam.
describe('AwsPowerControl.getManagedBox — RICH worker fields (size/region/maxPrice/evictionPolicy/name/coordinates)', () => {
  it('maps InstanceType→size, AZ→region, Name tag→name, spot MaxPrice/interruption→maxPrice/evictionPolicy', async () => {
    const fake = new FakeEc2({
      describe: () =>
        managedInstance({
          InstanceType: 'm5.large',
          Placement: { AvailabilityZone: 'us-east-1a' },
          Tags: [
            { Key: 'managedBy', Value: 'spot-gatekeeper' },
            { Key: 'spotOrg', Value: 'org-nonce-1' },
            { Key: 'Name', Value: 'dev-box-1' },
          ],
          InstanceMarketOptions: { MarketType: 'spot', SpotOptions: { MaxPrice: '0.084', InstanceInterruptionBehavior: 'stop' } },
        }),
    });
    const box = await power(fake).getManagedBox(ACCT, LOC);
    expect(box).toMatchObject({
      name: 'dev-box-1', // the EC2 `Name` tag — DISTINCT from loc.name (the instance-id)
      region: 'us-east-1', // AZ 'us-east-1a' minus the trailing zone letter
      size: 'm5.large',
      maxPrice: 0.084, // the spot bid, parsed from the CE string — NEVER collapsed with evictionPolicy
      evictionPolicy: 'stop', // the interruption behavior — DISTINCT spot-taxonomy concept
      coordinates: { region: 'us-east-1', name: IID },
    });
    // AWS has NO resource-group concept (Azure-only) → resourceGroup is ABSENT (documented cloud-specific absence).
    expect(box!.resourceGroup).toBeUndefined();
    // the rich fields are a RE-SHAPE of the same read — exactly ONE EC2 DescribeInstances call, no extra round-trip.
    expect(fake.count('DescribeInstances')).toBe(1);
  });

  it('a non-spot / bid-less box: maxPrice + evictionPolicy ABSENT, never faked (spot taxonomy honesty)', async () => {
    const fake = new FakeEc2({
      describe: () => managedInstance({ InstanceType: 'm5.large', Placement: { AvailabilityZone: 'us-east-1a' } }), // no market options
    });
    const box = await power(fake).getManagedBox(ACCT, LOC);
    expect(box!.maxPrice).toBeUndefined();
    expect(box!.evictionPolicy).toBeUndefined();
    expect(box!.size).toBe('m5.large');
  });
});

describe('AwsPowerControl.start — converge UP, mapping each failure to a DISTINCT SpotBlockClass', () => {
  it('starts a stopped box (StartInstances on the instance-id)', async () => {
    const fake = new FakeEc2();
    await power(fake).start(ACCT, LOC);
    expect(fake.count('StartInstances')).toBe(1);
    expect((fake.calls[0].input as { InstanceIds: string[] }).InstanceIds).toEqual([IID]);
  });

  it.each([
    ['InsufficientInstanceCapacity', 'capacity'],
    ['MaxSpotInstanceCountExceeded', 'quota'],
    ['SpotMaxPriceTooLow', 'spot_price_too_low'],
    ['Unsupported', 'sku_region_unavailable'],
  ])('maps a %s start failure → AwsPowerError category %s (DISTINCT, never collapsed)', async (code, category) => {
    const fake = new FakeEc2({
      start: () => {
        throw awsError(code);
      },
    });
    await expect(power(fake).start(ACCT, LOC)).rejects.toMatchObject({ category, op: 'start' });
  });
});

describe('AwsPowerControl.stop — converge DOWN, retaining data (StopInstances, never Terminate)', () => {
  it('A7: maps stop → StopInstances, NEVER TerminateInstances (terminate destroys the root EBS)', async () => {
    const fake = new FakeEc2({ describe: () => managedInstance() });
    await power(fake).stop(ACCT, LOC);
    expect(fake.count('StopInstances')).toBe(1);
    // there is no Terminate command in the seam at all — assert we only ever issued Describe + Stop.
    expect(fake.calls.map((c) => c.kind)).toEqual(['DescribeInstances', 'DescribeInstanceTypes', 'StopInstances']);
    expect(fake.calls[1].input).toEqual({ InstanceTypes: ['m5.large'] });
    expect(fake.calls[2].input).toEqual({ InstanceIds: [IID] });
  });

  it.each<DescribeInstanceTypesOutput>([
    {},
    { InstanceTypes: [] },
    { InstanceTypes: [{ InstanceType: 'm5.large' }] },
    { InstanceTypes: [{ InstanceType: 'm5.large', InstanceStorageSupported: true }] },
    { InstanceTypes: [{ InstanceType: 'm5d.large', InstanceStorageSupported: false }] },
    { InstanceTypes: [{ InstanceType: 'm5.large', InstanceStorageSupported: false }], NextToken: 'more' },
    { InstanceTypes: [
      { InstanceType: 'm5.large', InstanceStorageSupported: false },
      { InstanceType: 'm5.large', InstanceStorageSupported: false },
    ] },
    { InstanceTypes: [{ InstanceType: 'm5.large', InstanceStorageSupported: false,
      InstanceStorageInfo: { TotalSizeInGB: 75 } }] },
  ])('refuses absent, local-storage-capable, contradictory or partial type metadata: %j', async output => {
    const fake = new FakeEc2({ describe: () => managedInstance(), describeTypes: () => output });
    await expect(power(fake).stop(ACCT, LOC)).rejects.toMatchObject({ category: 'not-stoppable' });
    expect(fake.count('StopInstances')).toBe(0);
    expect(fake.count('CreateTags')).toBe(0);
  });

  it.each([undefined, '', '../m5.large'])('refuses an unverified instance type %j before querying metadata', async InstanceType => {
    const fake = new FakeEc2({ describe: () => managedInstance({ InstanceType }) });
    await expect(power(fake).stop(ACCT, LOC)).rejects.toMatchObject({ category: 'not-stoppable' });
    expect(fake.count('DescribeInstanceTypes')).toBe(0);
    expect(fake.count('StopInstances')).toBe(0);
  });

  it.each(['UnauthorizedOperation', 'ThrottlingException'])('does not stop when the type read fails: %s', async name => {
    const fake = new FakeEc2({ describe: () => managedInstance(), describeTypes: () => { throw awsError(name); } });
    await expect(power(fake).stop(ACCT, LOC)).rejects.toBeInstanceOf(AwsPowerError);
    expect(fake.count('StopInstances')).toBe(0);
  });

  it('F8: REFUSES to stop an instance-store-rooted box (cannot be stopped, only terminated) — ZERO StopInstances', async () => {
    const fake = new FakeEc2({ describe: () => managedInstance({ RootDeviceType: 'instance-store' }) });
    await expect(power(fake).stop(ACCT, LOC)).rejects.toMatchObject({ category: 'not-stoppable', op: 'stop' });
    expect(fake.count('StopInstances')).toBe(0); // never silently no-ops; never terminates
  });
  it('refuses missing/unmanaged/mismatched identity and unknown root type before issuing a stop', async () => {
    for (const output of [{ Reservations: [] }, managedInstance({ Tags: [] }),
      managedInstance({ InstanceId: 'i-deadbeef' }), managedInstance({ RootDeviceType: undefined })]) {
      const fake = new FakeEc2({ describe: () => output });
      await expect(power(fake).stop(ACCT, LOC)).rejects.toBeInstanceOf(AwsPowerError);
      expect(fake.count('StopInstances')).toBe(0);
    }
  });
});

describe('AwsPowerControl.casOverrideTag — expectActionId compare-and-set (codex F5, no silent clobber)', () => {
  const next: TagMap = { manualOverrideMeta: JSON.stringify({ actionId: 'new-action' }), manualOverride: 'running' };

  it('writes when the live actionId matches the precondition (CreateTags on the instance-id)', async () => {
    const fake = new FakeEc2({
      describe: () =>
        managedInstance({ Tags: [{ Key: 'manualOverrideMeta', Value: JSON.stringify({ actionId: 'expected' }) }] }),
    });
    const res = await power(fake).casOverrideTag(ACCT, LOC, 'expected', next);
    expect(res).toEqual({ written: true });
    expect(fake.count('CreateTags')).toBe(1);
  });

  it('writes unconditionally when expectActionId is null (a fresh action stamps a brand-new actionId)', async () => {
    const fake = new FakeEc2({ describe: () => managedInstance({ Tags: [] }) });
    const res = await power(fake).casOverrideTag(ACCT, LOC, null, next);
    expect(res).toEqual({ written: true });
    expect(fake.count('CreateTags')).toBe(1);
  });

  it('F5 stale-expiry race: live actionId ≠ expected → {written:false} and ZERO CreateTags (no clobber)', async () => {
    const fake = new FakeEc2({
      describe: () =>
        managedInstance({ Tags: [{ Key: 'manualOverrideMeta', Value: JSON.stringify({ actionId: 'fresher-action' }) }] }),
    });
    const res = await power(fake).casOverrideTag(ACCT, LOC, 'expected', next);
    expect(res).toEqual({ written: false });
    expect(fake.count('CreateTags')).toBe(0); // a fresher intent is never overwritten
  });
});

describe('AwsPowerControl — A3: the canonical ARN is the authority, a parallel locator field cannot override it', () => {
  it('REFUSES a locator whose name contradicts the ARN (no EC2 call uses the unvalidated parallel id)', async () => {
    const fake = new FakeEc2({ describe: () => managedInstance() });
    // resourceId is the grammar-gated ARN for i-0abc…, but name points at a DIFFERENT instance — a tampered locator.
    const tampered: VmLocatorV1 = { resourceId: ARN, region: 'us-east-1', name: 'i-deadbeefdeadbeef0' };
    await expect(power(fake).start(ACCT, tampered)).rejects.toBeInstanceOf(AwsPowerError);
    expect(fake.calls).toHaveLength(0); // never started the attacker-supplied instance id
  });

  it('REFUSES a locator whose region contradicts the ARN', async () => {
    const fake = new FakeEc2({ describe: () => managedInstance() });
    const tampered: VmLocatorV1 = { resourceId: ARN, region: 'eu-west-1', name: IID };
    await expect(power(fake).start(ACCT, tampered)).rejects.toBeInstanceOf(AwsPowerError);
    expect(fake.calls).toHaveLength(0);
  });

  it('derives the instance-id from the ARN even when name/region are omitted (the ARN is the single source)', async () => {
    const fake = new FakeEc2({ describe: () => managedInstance() });
    await power(fake).start(ACCT, { resourceId: ARN, name: '' } as VmLocatorV1);
    const start = fake.calls.find((c) => c.kind === 'StartInstances')!;
    expect((start.input as { InstanceIds: string[] }).InstanceIds).toEqual([IID]);
  });

  it('REFUSES an ARN whose embedded ACCOUNT ≠ the assumed-role account scope (cross-account IDOR, zero EC2 call)', async () => {
    const fake = new FakeEc2({ describe: () => managedInstance() });
    const foreignArn = `arn:aws:ec2:us-east-1:999999999999:instance/${IID}`;
    const foreign: VmLocatorV1 = { resourceId: foreignArn, region: 'us-east-1', name: IID };
    await expect(power(fake).start(ACCT, foreign)).rejects.toMatchObject({ category: 'cross_account' });
    expect(fake.calls).toHaveLength(0); // never reaches EC2 for another account's instance
  });
});

describe('AwsPowerControl.setScheduleTag — local EC2 port, no live transport enabled', () => {
  const schedule = { enabled: true, openUk: '08:00', closeUk: '18:00', days: [5, 1] };
  it('writes exactly four schedule keys and never sends unrelated tags or a delete command', async () => {
    const fake = new FakeEc2({ describe: () => managedInstance() });
    await power(fake).setScheduleTag(ACCT, LOC, schedule);
    expect(fake.calls.map(c => c.kind)).toEqual(['DescribeInstances', 'CreateTags']);
    expect(fake.calls[1].input).toEqual({ Resources: [IID], Tags: [
      { Key: 'scheduleEnabled', Value: 'true' }, { Key: 'openUk', Value: '08:00' },
      { Key: 'closeUk', Value: '18:00' }, { Key: 'days', Value: '1,5' },
    ] });
  });
  it('disabled intent clears all window fields even when stale values were supplied', async () => {
    const fake = new FakeEc2({ describe: () => managedInstance() });
    await power(fake).setScheduleTag(ACCT, LOC, { ...schedule, enabled: false });
    expect((fake.calls[1].input as { Tags: unknown[] }).Tags).toEqual([
      { Key: 'scheduleEnabled', Value: 'false' }, { Key: 'openUk', Value: '' },
      { Key: 'closeUk', Value: '' }, { Key: 'days', Value: '' },
    ]);
  });
  it.each([
    { ...schedule, days: [] }, { ...schedule, days: [1, 1] }, { ...schedule, days: [8] },
    { ...schedule, openUk: '24:00' }, { ...schedule, closeUk: '07:00' },
  ])('invalid schedule is refused before any EC2 read/write: %j', async invalid => {
    const fake = new FakeEc2();
    await expect(power(fake).setScheduleTag(ACCT, LOC, invalid)).rejects.toMatchObject({ category: 'invalid_schedule' });
    expect(fake.calls).toHaveLength(0);
  });
  it('cross-account, mismatched native identity and unmanaged reads never write', async () => {
    const foreign = new FakeEc2();
    await expect(power(foreign).setScheduleTag(ACCT, { ...LOC, resourceId: ARN.replace('123456789012', '999999999999') }, schedule)).rejects.toMatchObject({ category: 'cross_account' });
    expect(foreign.calls).toHaveLength(0);
    for (const result of [managedInstance({ Tags: [] }), managedInstance({ InstanceId: 'i-deadbeef' })]) {
      const fake = new FakeEc2({ describe: () => result });
      await expect(power(fake).setScheduleTag(ACCT, LOC, schedule)).rejects.toMatchObject({ category: 'not_managed' });
      expect(fake.count('CreateTags')).toBe(0);
    }
  });
  it('counts only customer tags and refuses capacity overflow before writing', async () => {
    for (const count of [46, 47]) {
      const fake = new FakeEc2({ describe: () => managedInstance({ Tags: [
        { Key: 'managedBy', Value: 'spot-gatekeeper' },
        ...Array.from({ length: count - 1 }, (_, i) => ({ Key: 'tag' + i, Value: 'v' })),
        { Key: 'aws:system', Value: 'reserved' },
      ] }) });
      const operation = power(fake).setScheduleTag(ACCT, LOC, schedule);
      if (count === 46) { await operation; expect(fake.count('CreateTags')).toBe(1); }
      else { await expect(operation).rejects.toMatchObject({ category: 'tag_limit' }); expect(fake.count('CreateTags')).toBe(0); }
    }
  });
  it('maps provider refusal without pretending that the schedule persisted', async () => {
    const fake = new FakeEc2({ describe: () => managedInstance(), createTags: () => { throw awsError('UnauthorizedOperation'); } });
    await expect(power(fake).setScheduleTag(ACCT, LOC, schedule)).rejects.toMatchObject({ category: 'forbidden', op: 'setScheduleTag' });
  });
});

describe('AwsPowerControl — DI / wiring guard', () => {
  it('throws a clear not-wired error when no ec2For factory is injected (mocked seam; live = GATE-D)', async () => {
    const unwired = new AwsPowerControl();
    await expect(unwired.getManagedBox(ACCT, LOC)).rejects.toThrow(/not wired/i);
  });
});

describe('awsPriority — EC2 InstanceLifecycle as a kind (2026-09-19)', () => {
  it('spot is spot; absent (AWS omits it for on-demand) and the known non-spot models are regular', () => {
    expect(awsPriority('spot')).toBe('spot');
    for (const v of [undefined, null, '', 'scheduled', 'capacity-block']) expect(awsPriority(v)).toBe('regular');
  });
  it('a lifecycle this adapter does not know is unknown, never a guessed regular', () => {
    expect(awsPriority('future-model')).toBe('unknown');
  });
});
