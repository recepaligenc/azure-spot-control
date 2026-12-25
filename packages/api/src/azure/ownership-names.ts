/**
 * THE NAMES THE PRODUCT WRITES ON OUTSIDE SYSTEMS, in one place (OSS-P2-005 wave 4a,
 * design/IDLEZERO-RENAME-WAVE4-PLAN.md sections 2 and 3). PURE: no I/O.
 *
 * The product was renamed to IdleZero, but a name that already sits in a customer's cloud cannot be renamed from here.
 * So two complete sets exist. Which one applies is NOT a stored field: it is the shape of the connection's ownership
 * code (`spOrgNonce`), which every connection, resource record and ledger entry already holds:
 *   - generation 1 = `n` + 24 lower-case hex — every code made before release 2b, the "spot" names;
 *   - generation 2 = `i` + 24 lower-case hex — the "idlezero" names, given to every new connection.
 * Any other shape is malformed and is refused.
 *
 * The adapter service holds a copy of the AWS part (services/aws-adapter/src/AwsAdapter/Aws/OwnershipNames.cs);
 * `ownership-names.spec.ts` compares the two.
 */
import { NEW_CONNECTION_GENERATION, type NameGeneration } from '../../../contracts/src/connection-names';

export type { NameGeneration };
export const NAME_GENERATIONS: readonly NameGeneration[] = [1, 2];

/**
 * The generation of a connection made now. Code, not a setting, and shared with the web app: it is 2, and `NewNamesGuard` must
 * agree first, because an older build of the product running next to this one would not refuse a generation-2 code everywhere.
 */
export { NEW_CONNECTION_GENERATION };

/**
 * Permission to use the second name set for something NEW. Only `NewNamesGuard` makes one, after it has checked that no
 * older build can reach the database; a kept test refuses any other maker. Never stored: a later step asks again.
 */
export class AllowedNames {
  /** Makes the type nominal, so a look-alike object does not compile. */
  protected readonly checked = true;
  constructor(readonly generation: 2) {}
}
/** What a creating step may use: generation 1 always, generation 2 only with the guard's permission. */
export type UsableNames = 1 | AllowedNames;

/** The generation a creating step may write. A bare 2 (or anything else) throws. */
export function usableGeneration(names: UsableNames): NameGeneration {
  if (names === 1) return 1;
  if (names instanceof AllowedNames) return names.generation;
  throw new Error('the second name set was used without the guard\'s permission');
}

export interface OwnershipNames {
  /** The managed mark is ONE key in both generations; only its value differs. */
  readonly managedBy: 'managedBy';
  readonly managedValue: string;
  /** The owning connection's code. */
  readonly owner: 'spotOrg' | 'idlezeroOrg';
  /** The reservation a created resource belongs to. */
  readonly createId: string;
  /** Written only by the call that created the resource. */
  readonly createdBy: string;
  /** On a snapshot: the machine, its resource group and which disk it was taken from. */
  readonly snapshotVm: string;
  readonly snapshotRg: string;
  readonly snapshotDisk: string;
  /** GCP label names (labels allow no capitals); the managed value is the same as above. */
  readonly gcpManagedBy: 'managed_by';
  readonly gcpOwner: string;
}

export const OWNERSHIP_NAMES = {
  1: {
    managedBy: 'managedBy', managedValue: 'spot-gatekeeper', owner: 'spotOrg',
    createId: 'spotCreateId', createdBy: 'spotCreatedBy',
    snapshotVm: 'spot-vm', snapshotRg: 'spot-rg', snapshotDisk: 'spot-disk',
    gcpManagedBy: 'managed_by', gcpOwner: 'spot_org',
  },
  2: {
    managedBy: 'managedBy', managedValue: 'idlezero', owner: 'idlezeroOrg',
    createId: 'idlezeroCreateId', createdBy: 'idlezeroCreatedBy',
    snapshotVm: 'idlezero-vm', snapshotRg: 'idlezero-rg', snapshotDisk: 'idlezero-disk',
    gcpManagedBy: 'managed_by', gcpOwner: 'idlezero_org',
  },
} as const satisfies Record<NameGeneration, OwnershipNames>;

const CODE_LETTER: Readonly<Record<NameGeneration, string>> = { 1: 'n', 2: 'i' };

/** A well-formed ownership code of either generation. */
export const OWNERSHIP_CODE = /^[ni][0-9a-f]{24}$/;

/** The generation an ownership code belongs to, or null when it is not a well-formed code. */
export function generationOf(code: unknown): NameGeneration | null {
  if (typeof code !== 'string' || !OWNERSHIP_CODE.test(code)) return null;
  return code.startsWith(CODE_LETTER[1]) ? 1 : 2;
}

/** The generation of a code's connection. A malformed code has none: refuse, never fall back. */
export function requireGeneration(code: unknown): NameGeneration {
  const generation = generationOf(code);
  if (generation === null) throw new Error('malformed or missing ownership code (spOrgNonce)');
  return generation;
}

/** The names a code's connection writes and expects. Malformed code → throws. */
export function namesFor(code: unknown): OwnershipNames {
  return OWNERSHIP_NAMES[requireGeneration(code)];
}

/**
 * Build a new code from 12 random bytes in hex. The caller supplies the randomness so this file stays pure, and says
 * which names it may use: generation 1, or the guard's permission for generation 2.
 */
export function ownershipCodeFrom(hex24: string, names: UsableNames): string {
  const code = `${CODE_LETTER[usableGeneration(names)]}${hex24}`;
  if (generationOf(code) === null) throw new Error('an ownership code needs 24 lower-case hex characters');
  return code;
}

/** Which generation a managed value belongs to, or null when it is not one of ours. Values are case-sensitive. */
export function generationOfManagedValue(value: unknown): NameGeneration | null {
  return NAME_GENERATIONS.find((g) => OWNERSHIP_NAMES[g].managedValue === value) ?? null;
}

/** Every key a generation writes apart from the shared managed key: owner, origin and snapshot source. */
export function ownKeysOf(generation: NameGeneration): readonly string[] {
  const n = OWNERSHIP_NAMES[generation];
  return [n.owner, n.createdBy, n.createId, n.snapshotVm, n.snapshotRg, n.snapshotDisk];
}

export const otherGeneration = (generation: NameGeneration): NameGeneration => (generation === 1 ? 2 : 1);

/**
 * Names of things that are INSTALLED once per connection or per group and cannot be renamed afterwards. A connection
 * uses the set of its own generation for as long as it lives.
 */
export interface InstalledNames {
  /** AWS role names are `<prefix><connection id>` (iam:RoleName, at most 64 characters). */
  readonly awsInventoryRole: string;
  readonly awsControlRole: string;
  readonly awsScheduleRole: string;
  readonly awsBillingRole: string;
  /** The session name prefix shown in the customer's CloudTrail. */
  readonly awsSession: string;
  /** GCP: pool id and service-account id are `<prefix><16 hex of the connection id>`; the role id takes the whole id. */
  readonly gcpPool: string;
  readonly gcpServiceAccount: string;
  readonly gcpRole: string;
  /** The issuer the mocked GCP identity stamps. The live issuer is an installation setting, not a brand name. */
  readonly gcpMockIssuer: string;
  /** Azure: the network made for new machines, the prefix of our network rules, the brand words in role names. */
  readonly azureNetwork: string;
  readonly azureRulePrefix: string;
  readonly azureRoleBrand: string;
  /** Shown in the connect preview and the setup guide: the role a customer makes by hand, and the prefix of the rest. */
  readonly awsGuideRole: string;
  readonly guidePrefix: string;
}

export const INSTALLED_NAMES = {
  1: {
    awsInventoryRole: 'spot-inventory-', awsControlRole: 'spot-control-', awsScheduleRole: 'spot-schedule-', awsBillingRole: 'spot-billing-',
    awsSession: 'spot-gatekeeper-',
    gcpPool: 'spot-', gcpServiceAccount: 'spot-inv-', gcpRole: 'spotInventory', gcpMockIssuer: 'https://idp.spot-gatekeeper.internal',
    azureNetwork: 'spot-vnet', azureRulePrefix: 'spotctl-', azureRoleBrand: 'Spot Gatekeeper',
    awsGuideRole: 'spot-gatekeeper-role', guidePrefix: 'spot-',
  },
  2: {
    awsInventoryRole: 'idlezero-inventory-', awsControlRole: 'idlezero-control-', awsScheduleRole: 'idlezero-schedule-', awsBillingRole: 'idlezero-billing-',
    awsSession: 'idlezero-',
    gcpPool: 'idlezero-', gcpServiceAccount: 'idlezero-inv-', gcpRole: 'idlezeroInventory', gcpMockIssuer: 'https://idp.idlezero.internal',
    azureNetwork: 'idlezero-vnet', azureRulePrefix: 'idlezero-', azureRoleBrand: 'IdleZero',
    awsGuideRole: 'idlezero-role', guidePrefix: 'idlezero-',
  },
} as const satisfies Record<NameGeneration, InstalledNames>;

/** The installed names of a code's connection. Malformed code → throws. */
export function installedNamesFor(code: unknown): InstalledNames {
  return INSTALLED_NAMES[requireGeneration(code)];
}

export type AwsRolePurpose = 'inventory' | 'control' | 'schedule' | 'billing';
const AWS_ROLE_KEY = { inventory: 'awsInventoryRole', control: 'awsControlRole', schedule: 'awsScheduleRole', billing: 'awsBillingRole' } as const;

/**
 * The address of one of a connection's AWS roles, in the generation of the ownership code stored beside it. Comparing a
 * stored address with this refuses an address of one generation under a code of the other. Malformed code → throws.
 */
export function awsRoleArn(purpose: AwsRolePurpose, code: unknown, accountId: string, connectionId: string): string {
  const generation = requireGeneration(code);
  return `arn:aws:iam::${accountId}:role/${INSTALLED_NAMES[generation][AWS_ROLE_KEY[purpose]]}${connectionId}`;
}

/** The same comparison without the throw: false for a malformed code as well as for another address. */
export function isAwsRoleArn(purpose: AwsRolePurpose, code: unknown, accountId: string, connectionId: string, arn: unknown): boolean {
  return generationOf(code) !== null && arn === awsRoleArn(purpose, code, accountId, connectionId);
}

/** The condition block of a customer access rule that limits an action to this connection's own resources. */
export function awsOwnedCondition(code: string): { StringEquals: Record<string, string>; Null?: Record<string, 'true'> } {
  const n = namesFor(code);
  return {
    StringEquals: { [`aws:ResourceTag/${n.managedBy}`]: n.managedValue, [`aws:ResourceTag/${n.owner}`]: code },
    // A generation-2 rule also demands that the older owner tag is absent, so AWS itself refuses a machine that carries
    // both owners. The rules customers installed for generation 1 are frozen; there the product's own check decides.
    ...(generationOf(code) === 2 ? { Null: { [`aws:ResourceTag/${OWNERSHIP_NAMES[1].owner}`]: 'true' as const } } : {}),
  };
}

/** A GCP connection holds no code; its generation is read from its stored names, all of one generation or null. */
export function gcpNameGeneration(names: { poolId: string; serviceAccount: string }): NameGeneration | null {
  const id = /^[0-9a-f]{16}$/;
  const found = NAME_GENERATIONS.filter((g) => {
    const n = INSTALLED_NAMES[g];
    const account = names.serviceAccount.split('@')[0];
    return names.poolId.startsWith(n.gcpPool) && id.test(names.poolId.slice(n.gcpPool.length))
      && account.startsWith(n.gcpServiceAccount) && id.test(account.slice(n.gcpServiceAccount.length));
  });
  return found.length === 1 ? found[0] : null;
}
