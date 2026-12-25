import { Alert } from '@mantine/core';
import type { CloudConnectionV1, CloudVmDetailsV1 } from '@idlezero/contracts';
import { CloudSchedulePanel } from './CloudSchedulePanel';

/** Unsupported VMs never even read schedule tags. Mutation authority is rechecked by the server. */
export function AwsVmSchedule({ connection, vm, canOperate, canResolve, powerBusy, onBusyChange, onSettled }: {
  connection: CloudConnectionV1; vm: CloudVmDetailsV1; canOperate: boolean; canResolve: boolean; powerBusy: boolean;
  onBusyChange: (value: boolean) => void; onSettled: () => void;
}) {
  if (vm.provider !== 'aws' || vm.connectionId !== connection.id || vm.generation !== connection.generation || connection.status !== 'connected') return <Alert color="yellow">Scheduling requires a current AWS connection.</Alert>;
  if (vm.provisioning !== 'spot' || vm.rootStorage !== 'persistent' || vm.localStorage !== 'absent' || vm.awsPowerFacts?.spotRequestType !== 'persistent') return <Alert color="blue">Scheduling is unavailable for this VM. It requires persistent Spot and persistent root storage without local disks.</Alert>;
  if (connection.awsControl?.status !== 'verified' || connection.awsSchedule?.status !== 'verified') return <Alert color="blue">Scheduling requires separately verified power and schedule roles. Ask a workspace admin to complete Schedule setup in Cloud accounts.</Alert>;
  return <CloudSchedulePanel connection={connection} resourceId={vm.id} canOperate={canOperate && !powerBusy} canResolve={canResolve}
    onBusyChange={onBusyChange} onSettled={onSettled} />;
}
