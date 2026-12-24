import { HttpException } from '@nestjs/common';
import { ActivatorIngressController } from './activator-ingress.controller';
import { WakeError } from './wake-error';
import type { WakeResultV1 } from '../../../contracts/src/m6-activator';

const RESULT: WakeResultV1 = { state: 'starting', box: { azureId: '/sub/x/vm-1', powerState: 'starting' }, retryAfterSec: 5, correlationId: 'cid-1', reason: 'starting (~60s)' };
const body = { registryVersion: 3, probe: { backendUp: false, lastProbeMs: 50 } };
const req = (servername?: string) => ({ socket: { servername } }) as never;

function make(over: { wake?: jest.Mock } = {}) {
  const activator = { wakeIngress: over.wake ?? jest.fn().mockResolvedValue(RESULT) };
  return { ctrl: new ActivatorIngressController(activator as never), activator };
}

describe('ActivatorIngressController POST /v1/wake (§3.1 — the authenticated hot path)', () => {
  it('happy: passes the token + Host header + SNI + correlation id to the service and returns the WakeResult', async () => {
    const { ctrl, activator } = make();
    const out = await ctrl.wake(body as never, 'tok', 'box-foo.acme.dev', undefined, 'cid-1', req('box-foo.acme.dev'));
    expect(out).toEqual(RESULT);
    expect(activator.wakeIngress).toHaveBeenCalledWith(expect.objectContaining({
      token: 'tok', host: 'box-foo.acme.dev', sni: 'box-foo.acme.dev', registryVersion: 3, correlationId: 'cid-1', source: 'activator',
    }));
  });

  it('a MISSING x-activator-token → 401 (activator_unauthorized), service never called (no side effect)', async () => {
    const { ctrl, activator } = make();
    await expect(ctrl.wake(body as never, undefined, 'box-foo.acme.dev', undefined, 'cid-1', req())).rejects.toMatchObject({ status: 401 });
    expect(activator.wakeIngress).not.toHaveBeenCalled();
  });

  it('forwards X-Forwarded-Host so the service can reject it (the activator is the edge)', async () => {
    const { ctrl, activator } = make();
    await ctrl.wake(body as never, 'tok', 'box-foo.acme.dev', 'evil.example', 'cid-1', req());
    expect(activator.wakeIngress).toHaveBeenCalledWith(expect.objectContaining({ forwardedHost: 'evil.example' }));
  });

  it('maps a typed WakeError → its HTTP status + the { error, code } envelope (no raw leak)', async () => {
    const wake = jest.fn().mockRejectedValue(new WakeError('host_unregistered', { operation: 'x' }, 'host not registered'));
    const { ctrl } = make({ wake });
    await expect(ctrl.wake(body as never, 'tok', 'h.example', undefined, 'c', req())).rejects.toMatchObject({ status: 403 });
    try {
      await ctrl.wake(body as never, 'tok', 'h.example', undefined, 'c', req());
    } catch (e) {
      expect(e).toBeInstanceOf(HttpException);
      expect((e as HttpException).getResponse()).toEqual({ error: 'host not registered', code: 'host_unregistered' });
    }
  });

  it('an AUTH-FAILURE WakeError (401) returns a GENERIC body — the internal reason is NEVER leaked (kid→org oracle close)', async () => {
    // the service builds the message `token rejected: scope_mismatch` (a valid-kid/wrong-org signal); the client must
    // see only a generic `unauthorized` so a prober cannot distinguish scope_mismatch from bad_signature/expired (T7).
    const wake = jest.fn().mockRejectedValue(new WakeError('activator_unauthorized', { operation: 'verify' }, 'token rejected: scope_mismatch'));
    const { ctrl } = make({ wake });
    try {
      await ctrl.wake(body as never, 'tok', 'h.example', undefined, 'c', req());
      throw new Error('expected a throw');
    } catch (e) {
      expect(e).toBeInstanceOf(HttpException);
      expect((e as HttpException).getStatus()).toBe(401);
      const resp = (e as HttpException).getResponse() as { error: string; code: string };
      expect(resp).toEqual({ error: 'unauthorized', code: 'activator_unauthorized' });
      expect(resp.error).not.toMatch(/scope_mismatch|bad_signature|expired|revoked|replayed/); // no reason oracle
    }
  });

  it('a budget-exceeded WakeError → 429', async () => {
    const wake = jest.fn().mockRejectedValue(new WakeError('wake_budget_exceeded', { operation: 'x' }, 'budget'));
    const { ctrl } = make({ wake });
    await expect(ctrl.wake(body as never, 'tok', 'h.example', undefined, 'c', req())).rejects.toMatchObject({ status: 429 });
  });

  it('a confused-deputy WakeError → 409', async () => {
    const wake = jest.fn().mockRejectedValue(new WakeError('binding_mismatch', { operation: 'x' }, 'mismatch'));
    const { ctrl } = make({ wake });
    await expect(ctrl.wake(body as never, 'tok', 'h.example', undefined, 'c', req())).rejects.toMatchObject({ status: 409 });
  });

  it('a non-WakeError (unexpected) propagates unchanged (not masked as a 200)', async () => {
    const wake = jest.fn().mockRejectedValue(new Error('boom'));
    const { ctrl } = make({ wake });
    await expect(ctrl.wake(body as never, 'tok', 'h.example', undefined, 'c', req())).rejects.toThrow('boom');
  });
});
