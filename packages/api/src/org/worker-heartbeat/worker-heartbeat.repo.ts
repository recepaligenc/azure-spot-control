/**
 * Worker liveness heartbeat repository — a GLOBAL collection tracking per-org worker state.
 *
 * This is NOT a tenant collection: one document per org, keyed by orgId, storing the last run time,
 * last success time, and consecutive failure count. The worker heartbeat system uses this to track
 * which orgs have been visited and detect stalled or failing workers.
 *
 * Collection: `worker_heartbeats` (global registry, not `o_<orgId>_*`).
 */
import { Injectable } from '@nestjs/common';
import type { Collection, Document } from 'mongodb';
import { type GlobalRegistryProvider } from '../org-store';

/**
 * A worker heartbeat document — one per org, tracking the worker's last run and success state.
 * The `_id` is the orgId, making each org's heartbeat uniquely addressable.
 */
export interface WorkerHeartbeatDoc extends Document {
  /** The org this heartbeat belongs to (same as _id). */
  _id: string;
  /** The org id (denormalized for clarity, matches _id). */
  orgId: string;
  /** ISO timestamp of the last worker run, or null if never run. */
  lastRunAt: string | null;
  /** ISO timestamp of the last successful worker run, or null if never succeeded. */
  lastSuccessAt: string | null;
  /** Number of consecutive failures since the last success. */
  consecutiveFailures: number;
  /** ISO timestamp of the last update to this document. */
  updatedAt: string;
}

/**
 * Repository for worker heartbeat documents.
 *
 * Uses the `GlobalRegistryProvider` to access the `worker_heartbeats` collection,
 * which sits outside per-org tenant isolation (one document per org, keyed by orgId).
 */
@Injectable()
export class WorkerHeartbeatRepo {
  constructor(private readonly mongo: GlobalRegistryProvider) {}

  /** Get the worker heartbeats collection. */
  private coll(): Collection<WorkerHeartbeatDoc> {
    // The name stays a LITERAL here: the shared-collection contract gate discovers collections by this call shape,
    // and a name passed through a constant slipped past it (shared-collection-contracts.ts).
    return this.mongo.registryCollection<WorkerHeartbeatDoc>('worker_heartbeats');
  }

  /**
   * Upsert a worker heartbeat for an org.
   *
   * Creates a new heartbeat document if one doesn't exist, or updates the existing one.
   * The `_id` and `orgId` are set to the provided orgId.
   *
   * @param orgId - The org id to update/create a heartbeat for.
   * @param data - The heartbeat data to set (lastRunAt, lastSuccessAt, consecutiveFailures).
   */
  async upsert(
    orgId: string,
    data: Omit<WorkerHeartbeatDoc, '_id' | 'orgId' | 'updatedAt'>,
  ): Promise<void> {
    const updatedAt = new Date().toISOString();
    await this.coll().updateOne(
      { _id: orgId } as never,
      {
        $set: {
          orgId,
          lastRunAt: data.lastRunAt,
          lastSuccessAt: data.lastSuccessAt,
          consecutiveFailures: data.consecutiveFailures,
          updatedAt,
        },
      } as never,
      { upsert: true },
    );
  }

  /**
   * Get a worker heartbeat by org id.
   *
   * @param orgId - The org id to look up.
   * @returns The heartbeat document, or null if not found.
   */
  async get(orgId: string): Promise<WorkerHeartbeatDoc | null> {
    return this.coll().findOne({ _id: orgId } as never) as Promise<WorkerHeartbeatDoc | null>;
  }

  /**
   * Get all worker heartbeats.
   *
   * Returns all heartbeat documents in the collection. Used by the liveness monitor
   * to detect stalled workers across all orgs.
   *
   * @returns Array of all heartbeat documents.
   */
  async getAll(): Promise<WorkerHeartbeatDoc[]> {
    return this.coll().find({}).toArray() as Promise<WorkerHeartbeatDoc[]>;
  }

  /**
   * Delete a worker heartbeat by org id.
   *
   * Used when an org is deleted or when clearing stale heartbeat data.
   *
   * @param orgId - The org id to delete the heartbeat for.
   * @returns True if a document was deleted, false otherwise.
   */
  async delete(orgId: string): Promise<boolean> {
    const result = await this.coll().deleteOne({ _id: orgId } as never);
    return result.deletedCount === 1;
  }
}
