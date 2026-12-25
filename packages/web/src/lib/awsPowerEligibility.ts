import type { CloudConnectionV1, CloudVmDetailsV1 } from '@idlezero/contracts';

/**
 * Why AWS power controls are NOT offered for this VM, or null when they are. The ONE rule: the power panel (AwsVmPower)
 * and the VM detail's header action read the same answer. The server re-checks every condition before each command.
 */
export function awsPowerBlockedReason(connection: CloudConnectionV1, vm: CloudVmDetailsV1, canOperate: boolean): string | null {
  if (!canOperate) return 'Your workspace role cannot start or stop VMs.';
  if (connection.provider !== 'aws' || connection.status !== 'connected' || vm.provider !== 'aws' || vm.connectionId !== connection.id || vm.generation !== connection.generation) return 'Connection verification is no longer current.';
  if (vm.provisioning !== 'spot') return 'Only Spot VMs support these power controls. OnDemand and unknown VMs remain read-only.';
  if (vm.rootStorage !== 'persistent' || vm.localStorage !== 'absent' || vm.awsPowerFacts?.spotRequestType !== 'persistent' || vm.awsPowerFacts.stopProtection !== 'disabled') return 'Power controls require persistent Spot, persistent root storage, no local disks and disabled stop protection.';
  if (!connection.capabilities.power || vm.management.power !== 'enabled') return 'AWS power is not enabled for this connection. Complete power setup and live acceptance first.';
  if (connection.awsControl?.status !== 'verified') return 'A separately verified AWS power role is required. Ask a workspace admin to complete Power setup in Cloud accounts.';
  return null;
}

/** EC2 state can settle before its persistent Spot request; a command the provider would refuse is not offered meanwhile. */
export function awsSpotRequestSettling(vm: CloudVmDetailsV1): boolean {
  return (vm.state === 'stopped' && vm.awsPowerFacts?.spotRequestState !== 'disabled')
    || (vm.state === 'running' && vm.awsPowerFacts?.spotRequestState !== 'active');
}
