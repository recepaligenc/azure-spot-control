/**
 * The cross-context provisioning seams (design §2.2) — DI tokens + DEFERRED default bindings for the M5-owned
 * `ProvisionEventSource` and M6-owned `RegisterActivatorKey` contracts.
 *
 * Each service OWNS its data; M7 only REQUESTS provisioning across these narrow, versioned interfaces (defined in
 * `@idlezero/contracts`), so M7 never reaches into another bounded context's store shape (§3.6). M7's tests inject a
 * mock; the INTEGRATION STAGE binds the real M5/M6 adapters to these tokens. Until then the default bindings throw
 * a clear deferred-wiring error (honest — the cross-module write is a separate follow-up per the brief), so a
 * non-test caller never silently no-ops a provisioning request.
 */
import type { ProvisionEventSourcePort, RegisterActivatorKeyPort } from '../../../../contracts/src/m7-onboarding';

export const PROVISION_EVENT_SOURCE = Symbol('PROVISION_EVENT_SOURCE');
export const REGISTER_ACTIVATOR_KEY = Symbol('REGISTER_ACTIVATOR_KEY');

/** Deferred default for the M5 ProvisionEventSource seam — the integration stage binds the real M5 adapter. */
export class DeferredProvisionEventSource implements ProvisionEventSourcePort {
  private fail(op: string): never {
    throw new Error(`ProvisionEventSource '${op}' is not wired (deferred follow-up: bind the real M5 adapter at integration, design §2.2)`);
  }
  provisionEventSource(): never {
    return this.fail('provisionEventSource');
  }
  disableEventSource(): never {
    return this.fail('disableEventSource');
  }
}

/** Deferred default for the M6 RegisterActivatorKey seam — the integration stage binds the real M6 adapter. */
export class DeferredRegisterActivatorKey implements RegisterActivatorKeyPort {
  private fail(op: string): never {
    throw new Error(`RegisterActivatorKey '${op}' is not wired (deferred follow-up: bind the real M6 adapter at integration, design §2.2)`);
  }
  registerActivatorKey(): never {
    return this.fail('registerActivatorKey');
  }
  revokeActivatorKey(): never {
    return this.fail('revokeActivatorKey');
  }
}
