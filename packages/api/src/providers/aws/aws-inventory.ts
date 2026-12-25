/**
 * The AWS Inventory adapter (BLOCKER #2, seam-rewire-DESIGN §2.2 — the MOCKED parity body) — implements the shared
 * `InventoryV1` seam over EC2 `DescribeInstances(Filter tag:managedBy=<our values>)`, SDK MOCKED behind the
 * `Ec2Port` edge (every `.send()` is a fixture; zero live AWS — GATE-D). It returns each managed instance as a
 * `ManagedBoxRefV1` carrying the canonical ARN locator + the DISPLAY name + the tag snapshot the worker's
 * list-level org gate reads.
 *
 * WHY a SEPARATE `name` (≠ `loc.name`): on AWS `loc.name` is the instance-id (`i-…`), but the optional
 * `MANAGED_NAME_PREFIX` gate matches on the DISPLAY name. So the row's `name` is the EC2 `Name` tag (the display
 * name), NOT the instance-id — feeding the instance-id into the prefix check would silently never/wrong-match
 * (§2.2). Read-only — no power/intent method; pairs with `AwsPowerControl.getManagedBox` for the per-box read.
 */
import { Injectable, Optional } from '@nestjs/common';
import type { AccountRefV1, InventoryV1, ManagedBoxRefV1, TagMap } from '../provider-seam';
import { locatorToArn } from './aws-arn';
import {
  ec2,
  type DescribeInstancesOutput,
  type Ec2Instance,
  type Ec2Port,
  type Ec2Tag,
} from './aws-sdk-ports';
import { generationOfManagedValue, NAME_GENERATIONS, OWNERSHIP_NAMES } from '../../azure/ownership-names';

const MANAGED_BY_KEY = OWNERSHIP_NAMES[1].managedBy; // one key in both name generations
/** Whose machine it is, is decided later per connection; the listing asks for the managed value of either generation. */
const MANAGED_BY_VALUES: string[] = NAME_GENERATIONS.map((g) => OWNERSHIP_NAMES[g].managedValue);
const NAME_TAG_KEY = 'Name';

/** Map an EC2 Tags array → a flat TagMap (skips entries with no key; last-wins on a dup key). */
function tagsToMap(tags: Ec2Tag[] | undefined): TagMap {
  const out: TagMap = {};
  for (const t of tags ?? []) {
    const key = typeof t?.Key === 'string' ? t.Key : '';
    if (key) out[key] = typeof t?.Value === 'string' ? t.Value : '';
  }
  return out;
}

@Injectable()
export class AwsInventory implements InventoryV1 {
  /**
   * @param ec2For factory for the injected, MOCKED EC2 client (one region per account here for the listing). In tests
   *        a fake returning a fixture; at GATE-D a real `EC2Client`. Optional default throws loudly (an unwired
   *        inventory returning [] would make the worker think the account has NO managed boxes — a silent no-op).
   */
  constructor(
    @Optional()
    private readonly ec2For: (acct: AccountRefV1, region: string) => Ec2Port = () => {
      throw new Error('AWS EC2 client not wired (mocked seam — inject ec2For; live = GATE-D)');
    },
  ) {}

  async listManagedBoxes(acct: AccountRefV1): Promise<ManagedBoxRefV1[]> {
    const region = acct.region ?? '';
    const client = this.ec2For(acct, region);
    // scope the listing to OUR managed boxes via a server-side tag filter — never list the whole account.
    const out = (await client.send(
      ec2.describeInstances({ Filters: [{ Name: `tag:${MANAGED_BY_KEY}`, Values: MANAGED_BY_VALUES }] }),
    )) as DescribeInstancesOutput;

    const rows: ManagedBoxRefV1[] = [];
    for (const res of out?.Reservations ?? []) {
      for (const inst of (res?.Instances ?? []) as Ec2Instance[]) {
        if (!inst.InstanceId) continue;
        const tags = tagsToMap(inst.Tags);
        // defense-in-depth: re-check the managedBy gate on the returned row (a filter is server-side; never trust it
        // alone). A box without our tag is NOT ours — skipped, never listed.
        if (generationOfManagedValue(tags[MANAGED_BY_KEY]) === null) continue;
        const resourceId = locatorToArn(acct.accountScopeId, region, inst.InstanceId);
        if (!resourceId) continue; // a row whose live parts can't form a valid ARN is dropped, never a guessed id
        rows.push({
          loc: { resourceId, region, name: inst.InstanceId }, // loc.name = the instance-id (what EC2 takes)
          name: tags[NAME_TAG_KEY] ?? inst.InstanceId, // the DISPLAY name (the `Name` tag) — the prefix-gate input
          tags,
        });
      }
    }
    return rows;
  }
}
