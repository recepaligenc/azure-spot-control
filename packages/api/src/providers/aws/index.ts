/**
 * The AWS provider adapter (M4.3) — the cloud SDK wired behind the shared `provider-seam` interfaces but MOCKED
 * (every call is a fixture; zero live AWS — the live path is GATE-D, owner-run). NOT registered in app.module: it
 * is standalone (no consumer yet) so it never participates in DI bootstrap. Re-exports the adapter classes + the
 * pure-domain mappers + the narrow SDK ports so a future wiring (or GATE-D live run) imports from one place.
 */
export { AwsPowerControl, AwsPowerError } from './aws-power-control';
export { AwsCostReader } from './aws-cost-reader';
export { AwsIdentityModel, AwsIdentityError } from './aws-identity';
export { AwsEventAdapter } from './aws-event-adapter';

// pure-domain mappers (design §4) — usable + testable without any SDK
export { classifyAwsError } from './aws-error';
export {
  classifyAwsLifecycle,
  isSpotInterruptionReason,
  normalizeEc2PowerState,
  AWS_SPOT_INTERRUPTION_REASONS,
  AWS_REBALANCE_REASON,
  type NormalizedAwsLifecycle,
} from './aws-spot-classify';
export { arnToLocator, locatorToArn, isWellFormedInstanceArn, accountOfInstanceArn, INSTANCE_ARN } from './aws-arn';
export { awsCallerKind, callerMarkerFromCloudTrail, AWS_CALLER_TOOL, AWS_CALLER_CUSTOMER } from './aws-caller';

// the narrow SDK ports (§3.6 edge) — the real EC2/STS/CostExplorer clients satisfy these structurally at GATE-D
export type { Ec2Port, StsPort, CostExplorerPort } from './aws-sdk-ports';
