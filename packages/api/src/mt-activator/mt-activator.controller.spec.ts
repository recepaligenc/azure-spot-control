import { HttpException } from '@nestjs/common';
import { MtActivatorController } from './mt-activator.controller';
import { WakeError } from './wake-error';
import type { MtConnectorHealthV1, WakeResultV1 } from '../../../contracts/src/m6-activator';
import type { OrgContext } from '../org/org.service';

const RESULT: WakeResultV1 = { state: 'starting', box: { azureId: '/sub/x/vm-1', powerState: 'starting' }, retryAfterSec: 5, correlationId: 'c', reason: 'starting' };
const HEALTH: MtConnectorHealthV1 = {
  asOf: '2026-06-29T00:00:00Z',
  components: [
    { kind: 'worker', status: 'healthy', detail: 'reconcile worker converging · last run 12s ago' },
    { kind: 'activator', status: 'degraded', detail: 'degraded 1/2 replicas · host 10.4.2.7' },
  ],
};
const ctx = (role: string): OrgContext => ({ userId: 'u', orgId: 'oeng', role, subtreeIds: ['oeng'] });

function make(over: { wake?: jest.Mock; status?: jest.Mock; health?: jest.Mock } = {}) {
  const activator = { wakeByUi: over.wake ?? jest.fn().mockResolvedValue(RESULT), getWakeStatus: over.status ?? jest.fn().mockResolvedValue(RESULT) };
  const connector = { health: over.health ?? jest.fn().mockResolvedValue(HEALTH) };
  return { ctrl: new MtActivatorController(activator as never, connector as never), activator, connector };
}

describe('MtActivatorController — the UI wake path (§3.2) + connector panel (§7)', () => {
  it('wake: delegates org-scoped to the service and returns the WakeResult', async () => {
    const { ctrl, activator } = make();
    const out = await ctrl.wake(ctx('operator'), 'vm-1');
    expect(out).toEqual(RESULT);
    expect(activator.wakeByUi).toHaveBeenCalledWith(ctx('operator'), 'vm-1');
  });

  it('wake: a WakeError (cross-org/not-found) → mapped HTTP status, no 200', async () => {
    const wake = jest.fn().mockRejectedValue(new WakeError('binding_mismatch', { operation: 'x' }, 'not found'));
    const { ctrl } = make({ wake });
    await expect(ctrl.wake(ctx('operator'), 'vm-x')).rejects.toBeInstanceOf(HttpException);
    await expect(ctrl.wake(ctx('operator'), 'vm-x')).rejects.toMatchObject({ status: 409 });
  });

  it('status: returns the poll result org-scoped', async () => {
    const { ctrl, activator } = make();
    expect(await ctrl.status(ctx('auditor'), 'vm-1')).toEqual(RESULT);
    expect(activator.getWakeStatus).toHaveBeenCalledWith(ctx('auditor'), 'vm-1');
  });

  it('connector: operator/org-admin see the FULL infra detail (versions/replica topology/host addrs)', async () => {
    const { ctrl } = make();
    const out = await ctrl.connectorHealth(ctx('operator'));
    expect(out.components.find((c) => c.kind === 'activator')!.detail).toMatch(/10\.4\.2\.7/); // host addr visible
  });

  it('connector: §7.2 — auditor sees status only, infra detail REDACTED (no host addrs/topology leaked)', async () => {
    const { ctrl } = make();
    const out = await ctrl.connectorHealth(ctx('auditor'));
    const activatorRow = out.components.find((c) => c.kind === 'activator')!;
    expect(activatorRow.status).toBe('degraded'); // status preserved
    expect(activatorRow.detail).not.toMatch(/10\.4\.2\.7|replica|2\/2/); // addr/topology stripped
    expect(activatorRow.detail).toBe('degraded');
  });

  it('connector: §7.2 — finops also gets the summary-only (redacted) view', async () => {
    const { ctrl } = make();
    const out = await ctrl.connectorHealth(ctx('finops'));
    expect(out.components.find((c) => c.kind === 'activator')!.detail).not.toMatch(/10\.4\.2\.7/);
  });
});
