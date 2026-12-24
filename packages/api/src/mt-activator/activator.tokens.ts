/**
 * M6 DI tokens + the narrow seam interfaces M6 consumes from ADJACENT bounded contexts (§3.6 small named seams).
 * Defining the seam here (not importing the concrete service) keeps M6's bounded context decoupled: the
 * integration stage binds these tokens to the real providers; tests bind fakes.
 */

/** The slice of mt-reconcile's status M6's connector panel needs (the worker-progress row, §7.1 / §3.7). */
export interface ReconcileStatusProvider {
  getStatus(): { lastRunAt: string | null; lastRunOk: boolean; stalled: boolean };
}
export const RECONCILE_STATUS = Symbol('RECONCILE_STATUS');
