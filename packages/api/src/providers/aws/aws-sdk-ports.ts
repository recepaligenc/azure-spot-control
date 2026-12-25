/**
 * The NARROW NAMED SDK seam (§3.6) — the AWS SDK sits at the EDGE behind these tiny ports, never inside the pure
 * domain. Each port mirrors the `@aws-sdk/client-*` v3 surface the adapter actually uses: a single `send(command)`
 * that returns a typed output. A real `EC2Client` / `STSClient` / `CostExplorerClient` satisfies the matching port
 * STRUCTURALLY (they all expose `send(command): Promise<output>`), so wiring the live SDK at GATE-D is a one-line
 * client construction — NO adapter change. In tests we inject a fake whose `send` returns a fixture (the design's
 * "the SDK client is injected behind the seam; tests pass a mock client").
 *
 * WHY ports, not the SDK package: every call here is MOCKED (zero live AWS — GATE-D), and the live client is
 * owner-run on the owner's AWS account. Defining the exact-shape ports keeps the build dependency-free and the
 * mock honest (the fixture shapes are the real EC2/STS/CE response shapes), while the real client drops in unchanged.
 *
 * A command is an opaque `{ input }` carrier (the SDK's `*Command` instances are exactly that). The adapter builds
 * a tagged command via the factories below; the fake client reads `.kind`/`.input` to choose its fixture. The real
 * client ignores `.kind` and dispatches on the command's class — both consume `.input` identically.
 */

// ── EC2 ──────────────────────────────────────────────────────────────────────────────────────────────────────
export interface Ec2InstanceState {
  Name?: string; // 'running' | 'stopped' | 'stopping' | 'pending' | 'shutting-down' | 'terminated'
}
export interface Ec2Tag {
  Key?: string;
  Value?: string;
}
/** A spot-instance request's options as DescribeInstances returns them (the spot bid + interruption behavior). */
export interface Ec2SpotMarketOptions {
  MaxPrice?: string; // the spot bid ceiling as a STRING (e.g. '0.084'); absent ⇒ on-demand cap (no custom bid)
  SpotInstanceType?: string; // 'one-time' | 'persistent'
  InstanceInterruptionBehavior?: string; // 'stop' | 'hibernate' | 'terminate' — the spot eviction policy
}
export interface Ec2InstanceMarketOptions {
  MarketType?: string; // 'spot'
  SpotOptions?: Ec2SpotMarketOptions;
}
export interface Ec2Placement {
  AvailabilityZone?: string; // e.g. 'us-east-1a' — the region is the AZ minus its trailing letter
}
export interface Ec2Instance {
  InstanceId?: string;
  State?: Ec2InstanceState;
  InstanceLifecycle?: string; // 'spot' for a spot instance; absent/'' for on-demand
  RootDeviceType?: string; // 'ebs' | 'instance-store'
  Tags?: Ec2Tag[];
  // ── RICH WORKER FIELDS (seam-rewire-DESIGN open-question 10) — additive; the real DescribeInstances already
  // returns these on the SAME response (no new call). Used to populate ManagedBoxV1.size/region/maxPrice/evictionPolicy.
  InstanceType?: string; // the EC2 instance type, e.g. 'm5.large' → ManagedBoxV1.size
  Placement?: Ec2Placement; // AZ → region (the AZ minus its trailing zone letter)
  InstanceMarketOptions?: Ec2InstanceMarketOptions; // spot bid + interruption behavior → maxPrice/evictionPolicy
}
export interface Ec2Reservation {
  Instances?: Ec2Instance[];
}
export interface DescribeInstancesOutput {
  Reservations?: Ec2Reservation[];
}
/** Conservative stop preflight: a type supporting local storage can lose data on stop. */
export interface DescribeInstanceTypesOutput {
  InstanceTypes?: Array<{
    InstanceType?: string;
    InstanceStorageSupported?: boolean;
    InstanceStorageInfo?: { TotalSizeInGB?: number };
  }>;
  NextToken?: string;
}
export interface StartStopInstancesOutput {
  StartingInstances?: Array<{ CurrentState?: Ec2InstanceState }>;
  StoppingInstances?: Array<{ CurrentState?: Ec2InstanceState }>;
}
export type CreateDeleteTagsOutput = Record<string, never>; // EC2 CreateTags/DeleteTags return an empty body

/** The narrow EC2 port — exactly the calls the AWS PowerControl adapter makes. */
export interface Ec2Port {
  send(cmd: Ec2Command): Promise<DescribeInstancesOutput | DescribeInstanceTypesOutput | StartStopInstancesOutput | CreateDeleteTagsOutput>;
}

// ── STS ──────────────────────────────────────────────────────────────────────────────────────────────────────
export interface StsCredentials {
  AccessKeyId?: string;
  SecretAccessKey?: string;
  SessionToken?: string;
  Expiration?: Date | string;
}
export interface AssumeRoleOutput {
  Credentials?: StsCredentials;
}
export interface StsPort {
  send(cmd: StsCommand): Promise<AssumeRoleOutput>;
}

// ── Cost Explorer ────────────────────────────────────────────────────────────────────────────────────────────
export interface CeMetricValue {
  Amount?: string; // CE returns the amount as a STRING (e.g. '142.50')
  Unit?: string; // the currency (e.g. 'USD')
}
export interface CeResultByTime {
  Total?: Record<string, CeMetricValue>; // keyed by metric, e.g. { UnblendedCost: { Amount, Unit } }
}
export interface GetCostAndUsageOutput {
  ResultsByTime?: CeResultByTime[];
  NextPageToken?: string;
}
export interface CostExplorerPort {
  send(cmd: CostExplorerCommand): Promise<GetCostAndUsageOutput>;
}

// ── Commands (tagged carriers — a real *Command instance is shape-compatible: it carries `.input`) ────────────
/** An EC2 DescribeInstances filter (`{ Name, Values }`) — used by the inventory listing to scope to `tag:managedBy`. */
export interface Ec2Filter {
  Name: string;
  Values: string[];
}
export interface DescribeInstancesCommandInput {
  /** A per-id read (PowerControl). Optional so the inventory listing can instead scope by `Filters`. */
  InstanceIds?: string[];
  /** A tag/attribute filter (inventory listing: `[{ Name:'tag:managedBy', Values:[<our managed values>] }]`). */
  Filters?: Ec2Filter[];
}
export interface DescribeInstanceTypesCommandInput {
  InstanceTypes: string[];
}
export interface StartInstancesCommandInput {
  InstanceIds: string[];
}
export interface StopInstancesCommandInput {
  InstanceIds: string[];
}
export interface CreateTagsCommandInput {
  Resources: string[];
  Tags: Ec2Tag[];
}
export interface DeleteTagsCommandInput {
  Resources: string[];
  Tags: Ec2Tag[];
}
export interface AssumeRoleCommandInput {
  RoleArn: string;
  ExternalId: string;
  RoleSessionName: string;
  DurationSeconds: number;
}
export interface GetCostAndUsageCommandInput {
  TimePeriod: { Start: string; End: string };
  Granularity: 'MONTHLY';
  Metrics: string[];
  Filter?: unknown; // a CE expression filter (tag-scoped slice); opaque to the port
}

export type Ec2CommandKind =
  | 'DescribeInstances'
  | 'DescribeInstanceTypes'
  | 'StartInstances'
  | 'StopInstances'
  | 'CreateTags'
  | 'DeleteTags';

export interface Ec2Command {
  readonly kind: Ec2CommandKind;
  readonly input:
    | DescribeInstancesCommandInput
    | DescribeInstanceTypesCommandInput
    | StartInstancesCommandInput
    | StopInstancesCommandInput
    | CreateTagsCommandInput
    | DeleteTagsCommandInput;
}
export interface StsCommand {
  readonly kind: 'AssumeRole';
  readonly input: AssumeRoleCommandInput;
}
export interface CostExplorerCommand {
  readonly kind: 'GetCostAndUsage';
  readonly input: GetCostAndUsageCommandInput;
}

// Command factories — the adapter builds these; both the fake (reads `.kind`) and the real SDK (the *Command
// class) consume `.input` identically. Kept here so the command shape is defined ONCE beside the ports.
export const ec2 = {
  describeInstances: (input: DescribeInstancesCommandInput): Ec2Command => ({ kind: 'DescribeInstances', input }),
  describeInstanceTypes: (input: DescribeInstanceTypesCommandInput): Ec2Command => ({ kind: 'DescribeInstanceTypes', input }),
  startInstances: (input: StartInstancesCommandInput): Ec2Command => ({ kind: 'StartInstances', input }),
  stopInstances: (input: StopInstancesCommandInput): Ec2Command => ({ kind: 'StopInstances', input }),
  createTags: (input: CreateTagsCommandInput): Ec2Command => ({ kind: 'CreateTags', input }),
  deleteTags: (input: DeleteTagsCommandInput): Ec2Command => ({ kind: 'DeleteTags', input }),
};
export const sts = {
  assumeRole: (input: AssumeRoleCommandInput): StsCommand => ({ kind: 'AssumeRole', input }),
};
export const ce = {
  getCostAndUsage: (input: GetCostAndUsageCommandInput): CostExplorerCommand => ({ kind: 'GetCostAndUsage', input }),
};
