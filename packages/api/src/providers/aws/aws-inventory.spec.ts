/**
 * Spec for AwsInventory (the AWS realization of InventoryV1, BLOCKER #2 — MOCKED parity body). Proves it lists via a
 * server-side `tag:managedBy` filter, re-checks the gate defensively, carries the LIVE ARN + the DISPLAY name (the
 * `Name` tag, NOT the instance-id) + tags — so the worker's list-level org gate + the MANAGED_NAME_PREFIX gate work
 * cross-cloud. ZERO live AWS (the EC2 send is a fixture).
 */
import { AwsInventory } from './aws-inventory';
import type { AccountRefV1, ManagedBoxRefV1 } from '../provider-seam';
import {
  type DescribeInstancesOutput,
  type Ec2Command,
  type Ec2Port,
  type StartStopInstancesOutput,
} from './aws-sdk-ports';

const ACCT: AccountRefV1 = { provider: 'aws', accountScopeId: '123456789012', orgScopeId: 'org-1', accountRecordId: 'a-1', region: 'us-east-1' };

class FakeEc2 implements Ec2Port {
  calls: Ec2Command[] = [];
  constructor(private readonly describe: () => DescribeInstancesOutput) {}
  async send(cmd: Ec2Command): Promise<DescribeInstancesOutput | StartStopInstancesOutput | Record<string, never>> {
    this.calls.push(cmd);
    if (cmd.kind === 'DescribeInstances') return this.describe();
    return {};
  }
}

const inv = (fake: Ec2Port) => new AwsInventory(() => fake);

describe('AwsInventory.listManagedBoxes — DescribeInstances(tag:managedBy) → ManagedBoxRefV1 rows', () => {
  it('lists OUR managed instances with the live ARN, the DISPLAY name (Name tag, not the instance-id), and tags', async () => {
    const fake = new FakeEc2(() => ({
      Reservations: [
        {
          Instances: [
            {
              InstanceId: 'i-aaa111',
              Tags: [
                { Key: 'managedBy', Value: 'spot-gatekeeper' },
                { Key: 'spotOrg', Value: 'nA' },
                { Key: 'Name', Value: 'dev-box-alpha' },
              ],
            },
            {
              InstanceId: 'i-bbb222',
              Tags: [
                { Key: 'managedBy', Value: 'spot-gatekeeper' },
                { Key: 'spotOrg', Value: 'nB' },
                { Key: 'Name', Value: 'dev-box-beta' },
              ],
            },
          ],
        },
      ],
    }));
    const rows = await inv(fake).listManagedBoxes(ACCT);
    expect(rows).toHaveLength(2);
    const alpha = rows.find((r) => r.tags.spotOrg === 'nA')!;
    expect(alpha.loc.resourceId).toBe('arn:aws:ec2:us-east-1:123456789012:instance/i-aaa111');
    expect(alpha.loc.name).toBe('i-aaa111'); // loc.name = the instance-id (what EC2 takes)
    expect(alpha.name).toBe('dev-box-alpha'); // the DISPLAY name = the Name tag (the prefix-gate input), NOT the instance-id
    // the server-side filter scoped the listing to managedBy=spot-gatekeeper.
    const describe = fake.calls[0]!;
    expect((describe.input as { Filters?: Array<{ Name: string; Values: string[] }> }).Filters).toEqual([
      { Name: 'tag:managedBy', Values: ['spot-gatekeeper', 'idlezero'] },
    ]);
  });

  it('defensively DROPS any returned row lacking our managedBy tag (never trust the server filter alone)', async () => {
    const fake = new FakeEc2(() => ({
      Reservations: [
        {
          Instances: [
            { InstanceId: 'i-0ce5', Tags: [{ Key: 'managedBy', Value: 'spot-gatekeeper' }, { Key: 'Name', Value: 'ours' }] },
            { InstanceId: 'i-0fff', Tags: [{ Key: 'team', Value: 'other' }] }, // no managedBy → not ours
          ],
        },
      ],
    }));
    const rows = await inv(fake).listManagedBoxes(ACCT);
    expect(rows).toHaveLength(1);
    expect(rows[0].loc.name).toBe('i-0ce5');
    expect(rows[0].name).toBe('ours');
  });

  it('falls back to the instance-id for the display name when there is no Name tag (never a blank prefix-gate input)', async () => {
    const fake = new FakeEc2(() => ({
      Reservations: [{ Instances: [{ InstanceId: 'i-0a1b2c', Tags: [{ Key: 'managedBy', Value: 'spot-gatekeeper' }] }] }],
    }));
    const rows = await inv(fake).listManagedBoxes(ACCT);
    expect(rows[0].name).toBe('i-0a1b2c');
  });

  it('the rows model the cross-org list-level gate: each carries its spotOrg nonce + a display name (no per-box read needed)', async () => {
    const fake = new FakeEc2(() => ({
      Reservations: [
        { Instances: [{ InstanceId: 'i-a', Tags: [{ Key: 'managedBy', Value: 'spot-gatekeeper' }, { Key: 'spotOrg', Value: 'nA' }, { Key: 'Name', Value: 'a' }] }] },
        { Instances: [{ InstanceId: 'i-b', Tags: [{ Key: 'managedBy', Value: 'spot-gatekeeper' }, { Key: 'spotOrg', Value: 'nB' }, { Key: 'Name', Value: 'b' }] }] },
      ],
    }));
    const rows: ManagedBoxRefV1[] = await inv(fake).listManagedBoxes(ACCT);
    expect(rows.map((r) => r.tags.spotOrg).sort()).toEqual(['nA', 'nB']);
  });

  it('DI guard: an unwired inventory throws loudly (never a silent empty list)', async () => {
    await expect(new AwsInventory().listManagedBoxes(ACCT)).rejects.toThrow(/not wired/i);
  });
});
