/**
 * The two name generations (OSS-P2-005 wave 4a, design/IDLEZERO-RENAME-WAVE4-PLAN.md, criteria W4a-5, W4a-6, W4a-11).
 * Every generation-1 name below is a LITERAL recorded from the code before the wave: a customer has already installed
 * these, so a changed character here would point the product at a role, a label or a network that does not exist.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CONNECTION_SCREEN_NAMES, DOMAIN_SCREEN_NAMES } from '../../../contracts/src/connection-names';
import { DNS_NAMES } from '../org/mt-domains/challenge';
import {
  AllowedNames, INSTALLED_NAMES, NAME_GENERATIONS, NEW_CONNECTION_GENERATION, OWNERSHIP_NAMES, awsOwnedCondition, awsRoleArn, gcpNameGeneration,
  generationOf, generationOfManagedValue, installedNamesFor, isAwsRoleArn, namesFor, otherGeneration, ownKeysOf, ownershipCodeFrom,
  type AwsRolePurpose,
} from './ownership-names';
import { assignmentIdFor } from '../org/mt-onboarding/express-grant-writer';
import { expressCostRoleDefinition, expressRoleDefinition, grantScope } from '../org/mt-onboarding/express-role-definition';
import { awsControlPolicy } from '../providers/aws/aws-control-policy';
import { awsSchedulePolicy } from '../providers/aws/aws-schedule-policy';
import { awsManagedCostQuery } from '../providers/aws/aws-cost-snapshot';

const HEX = 'a'.repeat(24);
const N = `n${HEX}`;
const I = `i${HEX}`;
const CONNECTION = `cc${'b'.repeat(24)}`;
const ACCOUNT = '111122223333';
const PURPOSES: AwsRolePurpose[] = ['inventory', 'control', 'schedule', 'billing'];
const MALFORMED: unknown[] = [undefined, null, '', 'n', `N${HEX}`, `x${HEX}`, `n${'a'.repeat(23)}`, `n${'a'.repeat(25)}`, `n${'A'.repeat(24)}`, `${N}\n`, ` ${N}`, 7, [N]];

describe('the generation of an ownership code', () => {
  it('n is generation 1 and i is generation 2', () => {
    expect([generationOf(N), generationOf(I)]).toEqual([1, 2]);
    expect(namesFor(N)).toBe(OWNERSHIP_NAMES[1]);
    expect(namesFor(I)).toBe(OWNERSHIP_NAMES[2]);
    expect(installedNamesFor(N)).toBe(INSTALLED_NAMES[1]);
    expect(installedNamesFor(I)).toBe(INSTALLED_NAMES[2]);
  });

  it('a new connection is generation 2, which needs the guard\'s permission', () => {
    expect(NEW_CONNECTION_GENERATION).toBe(2);
    expect(ownershipCodeFrom(HEX, 1)).toBe(N);
    expect(ownershipCodeFrom(HEX, new AllowedNames(2))).toBe(I);
    // A bare 2 does not compile; one that arrives through a cast is refused, and so is a look-alike object.
    expect(() => ownershipCodeFrom(HEX, 2 as never)).toThrow(/without the guard/);
    expect(() => ownershipCodeFrom(HEX, { generation: 2 } as never)).toThrow(/without the guard/);
    expect(() => ownershipCodeFrom('zz', 1)).toThrow(/24 lower-case hex/);
  });

  it.each(MALFORMED)('a malformed code (%p) has no generation and no names', (code) => {
    expect(generationOf(code)).toBeNull();
    expect(() => namesFor(code)).toThrow(/malformed or missing/);
    expect(() => installedNamesFor(code)).toThrow(/malformed or missing/);
    for (const p of PURPOSES) {
      expect(() => awsRoleArn(p, code, ACCOUNT, CONNECTION)).toThrow(/malformed or missing/);
      expect(isAwsRoleArn(p, code, ACCOUNT, CONNECTION, `arn:aws:iam::${ACCOUNT}:role/spot-${p}-${CONNECTION}`)).toBe(false);
    }
  });

  it('a managed value is matched exactly', () => {
    expect(['spot-gatekeeper', 'idlezero', 'IdleZero', 'spot-gatekeeper ', undefined].map(generationOfManagedValue)).toEqual([1, 2, null, null, null]);
  });

  it('the generations share no key of their own, and no installed prefix except the documented GCP and guide words', () => {
    expect(ownKeysOf(1).filter((k) => ownKeysOf(2).some((o) => o.toLowerCase() === k.toLowerCase()))).toEqual([]);
    expect(NAME_GENERATIONS.map(otherGeneration)).toEqual([2, 1]);
  });
});

describe('generation-1 names are byte-identical to what customers already installed (W4a-5)', () => {
  it('the marks', () => {
    expect(OWNERSHIP_NAMES[1]).toEqual({
      managedBy: 'managedBy', managedValue: 'spot-gatekeeper', owner: 'spotOrg', createId: 'spotCreateId', createdBy: 'spotCreatedBy',
      snapshotVm: 'spot-vm', snapshotRg: 'spot-rg', snapshotDisk: 'spot-disk', gcpManagedBy: 'managed_by', gcpOwner: 'spot_org',
    });
  });

  it('the AWS role addresses', () => {
    expect(PURPOSES.map((p) => awsRoleArn(p, N, ACCOUNT, CONNECTION))).toEqual([
      `arn:aws:iam::111122223333:role/spot-inventory-${CONNECTION}`, `arn:aws:iam::111122223333:role/spot-control-${CONNECTION}`,
      `arn:aws:iam::111122223333:role/spot-schedule-${CONNECTION}`, `arn:aws:iam::111122223333:role/spot-billing-${CONNECTION}`,
    ]);
  });

  it('the screens spell the names exactly as the API writes them', () => {
    for (const g of NAME_GENERATIONS) {
      expect(CONNECTION_SCREEN_NAMES[g]).toEqual({
        managedTag: `managedBy=${OWNERSHIP_NAMES[g].managedValue}`, ownerTag: OWNERSHIP_NAMES[g].owner,
        guideApp: OWNERSHIP_NAMES[g].managedValue, guideAwsRole: INSTALLED_NAMES[g].awsGuideRole, guidePrefix: INSTALLED_NAMES[g].guidePrefix,
      });
      expect(DOMAIN_SCREEN_NAMES[g]).toEqual({ verify: DNS_NAMES[g].verify, value: DNS_NAMES[g].value });
    }
  });

  it('the Google Cloud, network and guide names', () => {
    expect(INSTALLED_NAMES[1]).toMatchObject({
      awsSession: 'spot-gatekeeper-', gcpPool: 'spot-', gcpServiceAccount: 'spot-inv-', gcpRole: 'spotInventory',
      gcpMockIssuer: 'https://idp.spot-gatekeeper.internal', azureNetwork: 'spot-vnet', azureRulePrefix: 'spotctl-',
      awsGuideRole: 'spot-gatekeeper-role', guidePrefix: 'spot-',
    });
  });

  it('the Azure roles: name, text, definition id and assignment id, so a second consent finds the same role', () => {
    const sub = '11111111-2222-3333-4444-555555555555';
    const principal = '99999999-8888-7777-6666-555555555555';
    const machineScope = grantScope(sub, 'rg-prod');
    const readerScope = grantScope(sub, null);
    const ids = (scope: string, roleName: string) => {
      const definition = assignmentIdFor(scope, 'role-definition', roleName);
      return [definition, assignmentIdFor(scope, principal, `${scope}/providers/Microsoft.Authorization/roleDefinitions/${definition}`)];
    };
    const reader = expressCostRoleDefinition(sub, 1);
    expect(reader.roleName).toBe('Spot Gatekeeper reader v3 202a4fed');
    expect(reader.description).toBe("Lets Spot Gatekeeper read this subscription's billed costs, machine sizes, regions, quota usage, activity log and resource provider status, and ask Azure to score spot capacity. It cannot see, start, stop or change any machine.");
    expect(ids(readerScope, reader.roleName)).toEqual(['55b62a18-a25b-50fa-0ba5-b73c5cf2fa5f', '9b488091-e461-8803-9e91-59a6cadc2ac6']);
    const machine = expressRoleDefinition(machineScope, 1);
    expect(machine.roleName).toBe('Spot Gatekeeper v2 (rg-prod) f38e9d8d');
    expect(machine.description).toBe('Lets Spot Gatekeeper create, start, stop, maintain and delete the virtual machines in this resource group, with their disks, snapshots and network resources, and read the locks on them. Azure lets this role delete such resources anywhere in the group; the app only deletes what it created. It grants no other access.');
    expect(ids(machineScope, machine.roleName)).toEqual(['92f9a8db-5f50-2132-e403-cdefede63ee5', '2e6e7489-dc85-46f3-5a6d-28e1d6b150fe']);
  });

  it('generation 2 changes the words of an Azure role and none of its rights', () => {
    const scope = grantScope('11111111-2222-3333-4444-555555555555', 'rg-prod');
    const [one, two] = [expressRoleDefinition(scope, 1), expressRoleDefinition(scope, 2)];
    expect(two.roleName).toBe('IdleZero v2 (rg-prod) f38e9d8d');
    expect({ ...two, roleName: one.roleName, description: one.description }).toEqual(one);
  });
});

describe('AWS addresses and access rules follow the code beside them (W4a-6)', () => {
  it.each(PURPOSES)('%s: an address of one generation is refused under a code of the other', (p) => {
    const [old, renamed] = [awsRoleArn(p, N, ACCOUNT, CONNECTION), awsRoleArn(p, I, ACCOUNT, CONNECTION)];
    expect(renamed).toBe(`arn:aws:iam::111122223333:role/idlezero-${p}-${CONNECTION}`);
    expect([isAwsRoleArn(p, N, ACCOUNT, CONNECTION, old), isAwsRoleArn(p, I, ACCOUNT, CONNECTION, renamed)]).toEqual([true, true]);
    expect([isAwsRoleArn(p, N, ACCOUNT, CONNECTION, renamed), isAwsRoleArn(p, I, ACCOUNT, CONNECTION, old)]).toEqual([false, false]);
  });

  it('the generation-1 condition is unchanged; the generation-2 one also demands that the older owner is absent', () => {
    expect(awsOwnedCondition(N)).toEqual({ StringEquals: { 'aws:ResourceTag/managedBy': 'spot-gatekeeper', 'aws:ResourceTag/spotOrg': N } });
    expect(awsOwnedCondition(I)).toEqual({
      StringEquals: { 'aws:ResourceTag/managedBy': 'idlezero', 'aws:ResourceTag/idlezeroOrg': I },
      Null: { 'aws:ResourceTag/spotOrg': 'true' },
    });
  });

  it('every generated rule that changes something carries that condition, and a malformed code gets no rule', () => {
    const connection = (nonce: string) => ({
      _id: CONNECTION, provider: 'aws', scopeId: ACCOUNT, regions: ['eu-west-1'],
      aws: { control: { nonce }, schedule: { nonce }, billing: { nonce } },
    }) as never;
    for (const policy of [awsControlPolicy, awsSchedulePolicy]) {
      const statements = policy(connection(I)).Statement as Array<{ Resource: unknown; Condition?: { StringEquals?: Record<string, unknown>; Null?: Record<string, unknown> } }>;
      const scoped = statements.filter((s) => !(Array.isArray(s.Resource) ? s.Resource : [s.Resource]).includes('*'));
      expect(scoped.length).toBeGreaterThan(0);
      for (const s of scoped) {
        expect(s.Condition?.Null).toMatchObject({ 'aws:ResourceTag/spotOrg': 'true' });
        expect(s.Condition?.StringEquals).toMatchObject({ 'aws:ResourceTag/managedBy': 'idlezero', 'aws:ResourceTag/idlezeroOrg': I });
      }
      expect(JSON.stringify(policy(connection(N)))).not.toContain('ResourceTag/idlezeroOrg');
      expect(() => policy(connection(`x${HEX}`))).toThrow();
    }
  });

  it('the billed query filters on the names of its own generation, and a malformed code gets no query', () => {
    const window = { start: '2026-11-01', endExclusive: '2026-11-26' };
    const filters = (ownershipNonce: string) => awsManagedCostQuery({ accountId: ACCOUNT, ownershipNonce }, window).Filter.And.slice(1)
      .map((f) => ('Tags' in f && f.Tags ? [f.Tags.Key, f.Tags.Values] : null));
    expect(filters(N)).toEqual([['managedBy', ['spot-gatekeeper']], ['spotOrg', [N]]]);
    expect(filters(I)).toEqual([['managedBy', ['idlezero']], ['idlezeroOrg', [I]]]);
    expect(() => filters(`x${HEX}`)).toThrow('Invalid managed cost query scope');
  });

  it("the adapter's own table says the same as this one", () => {
    const cs = readFileSync(join(__dirname, '../../../../services/aws-adapter/src/AwsAdapter/Aws/OwnershipNames.cs'), 'utf8');
    for (const [g, record] of [[1, 'First'], [2, 'Second']] as const) {
      const body = new RegExp(`OwnershipNames ${record} = new\\(([\\s\\S]*?)\\);`).exec(cs)?.[1] ?? '';
      const [n, i] = [OWNERSHIP_NAMES[g], INSTALLED_NAMES[g]];
      expect(body.startsWith(`${g},`)).toBe(true);
      expect([...body.matchAll(/"([^"]*)"/g)].map((m) => m[1])).toEqual([
        n.managedBy, n.managedValue, n.owner, ...ownKeysOf(g), i.awsControlRole, i.awsScheduleRole, i.awsBillingRole,
      ]);
    }
  });
});

describe('a Google Cloud connection names its generation by its stored names (W4a-11)', () => {
  const hex = '0123456789abcdef';
  const at = '@p.iam.gserviceaccount.com';
  it('reads each complete set', () => {
    expect(gcpNameGeneration({ poolId: `spot-${hex}`, serviceAccount: `spot-inv-${hex}${at}` })).toBe(1);
    expect(gcpNameGeneration({ poolId: `idlezero-${hex}`, serviceAccount: `idlezero-inv-${hex}${at}` })).toBe(2);
  });
  it('refuses a mixed or malformed set', () => {
    expect(gcpNameGeneration({ poolId: `spot-${hex}`, serviceAccount: `idlezero-inv-${hex}${at}` })).toBeNull();
    expect(gcpNameGeneration({ poolId: `idlezero-${hex}`, serviceAccount: `spot-inv-${hex}${at}` })).toBeNull();
    expect(gcpNameGeneration({ poolId: 'spot-x', serviceAccount: `spot-inv-${hex}${at}` })).toBeNull();
  });
});
