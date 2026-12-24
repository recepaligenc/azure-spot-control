import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';

/**
 * IN-PROCESS EXCLUSION FOR A BOX (LIFE-1 Part 2 A2, design/BOX-LIFECYCLE-PLAN.md).
 *
 * The deployment is one process by design (mt-reconcile.service.ts "modular monolith; multi-worker leader election
 * is N/A"). In one Node process these checks run without interleaving, so of a Delete and a box action that start
 * together exactly one wins. Every mutating box action registers for its whole duration (register → fresh checks →
 * work → finally end); a delete starts only when no action is registered, and no action starts while a delete is.
 *
 * "Alive" means registered in THIS process. A timestamp is never used as evidence that an earlier attempt died; after
 * a restart the registry is empty, which is exactly the proof a resume needs (single process). A multi-process
 * deployment would need a distributed lease first — stated in the plan, not built here.
 */
@Injectable()
export class BoxActivityRegistry {
  /** Made once per process start; recorded on an operation's owner so a restart is recognisable. */
  readonly processBootId = randomUUID();
  private readonly deletes = new Set<string>();
  private readonly actions = new Map<string, number>();

  /** Start a delete (or a resume/cancel/acknowledge of one) for `boxId`; false while anything else runs on the box. */
  tryBeginDelete(boxId: string): boolean {
    if (this.deletes.has(boxId) || (this.actions.get(boxId) ?? 0) > 0) return false;
    this.deletes.add(boxId);
    return true;
  }

  endDelete(boxId: string): void {
    this.deletes.delete(boxId);
  }

  /** Start a mutating box action; false while a delete runs on the box. */
  tryBeginAction(boxId: string): boolean {
    if (this.deletes.has(boxId)) return false;
    this.actions.set(boxId, (this.actions.get(boxId) ?? 0) + 1);
    return true;
  }

  endAction(boxId: string): void {
    const n = (this.actions.get(boxId) ?? 1) - 1;
    if (n <= 0) this.actions.delete(boxId);
    else this.actions.set(boxId, n);
  }

  /** Is a delete attempt for this box running in this process right now? */
  deleteRunning(boxId: string): boolean {
    return this.deletes.has(boxId);
  }
}
