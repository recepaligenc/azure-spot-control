import { Injectable, Logger, OnModuleDestroy, ServiceUnavailableException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { ChangeStream, ChangeStreamDocument, Document } from 'mongodb';
import { OrgStore } from '../org-store';
import { NotificationStreamStore, type StreamLease, type StreamRead } from './notification-stream.store';
import { NOTIFICATION_ACTIONS } from './notification-actions';

interface Pump {
  ready: Promise<void>; done: Promise<void>; stream?: ChangeStream<Document, ChangeStreamDocument<Document>>;
  lease?: StreamLease; stopped: boolean; usedAt: number;
}
/** Demand-started source capture. Only immutable invalidation positions are exposed, never audit contents. */
@Injectable()
export class NotificationStreamService implements OnModuleDestroy {
  private readonly logger = new Logger(NotificationStreamService.name);
  private readonly owner = randomUUID();
  private readonly pumps = new Map<string, Pump>();
  private readonly clients = new Map<string, number>();
  private connections = 0;
  private stopping = false;
  constructor(private readonly orgs: OrgStore, private readonly journal: NotificationStreamStore) {}

  /** Bound both open responses and source cursors. A busy org cannot grow an unbounded source map. */
  async connect(orgId: string): Promise<() => void> {
    if (this.stopping || this.connections >= 128 || (this.clients.get(orgId) ?? 0) >= 8) {
      throw new ServiceUnavailableException('Notification stream busy; refresh using the current list');
    }
    this.connections++;
    this.clients.set(orgId, (this.clients.get(orgId) ?? 0) + 1);
    let released = false;
    const release = () => {
      if (released) return; released = true;
      this.connections--;
      const n = (this.clients.get(orgId) ?? 1) - 1;
      if (n) this.clients.set(orgId, n); else this.clients.delete(orgId);
      const pump = this.pumps.get(orgId); if (pump) pump.usedAt = Date.now();
    };
    try {
      await this.ensure(orgId);
      if (this.stopping) throw new ServiceUnavailableException('Notification stream stopping');
      return release;
    } catch (error) { release(); throw error; }
  }

  async read(orgId: string, cursor?: string): Promise<StreamRead> {
    if (this.stopping) throw new ServiceUnavailableException('Notification stream stopping');
    const pump = this.pumps.get(orgId); if (pump) pump.usedAt = Date.now();
    return this.journal.read(orgId, cursor);
  }

  private async ensure(orgId: string): Promise<void> {
    const existing = this.pumps.get(orgId);
    if (existing) return existing.ready;
    if (this.pumps.size >= 32) throw new ServiceUnavailableException('Notification capture busy');
    let ready!: () => void; let reject!: (error: unknown) => void;
    const promise = new Promise<void>((resolve, fail) => { ready = resolve; reject = fail; });
    const pump: Pump = { ready: promise, done: Promise.resolve(), stopped: false, usedAt: Date.now() };
    this.pumps.set(orgId, pump);
    pump.done = this.run(orgId, pump, ready, reject);
    return promise;
  }

  private async run(orgId: string, pump: Pump, ready: () => void, reject: (error: unknown) => void): Promise<void> {
    let initialized = false;
    try {
      const claimed = await this.journal.acquire(orgId, this.owner);
      if (!claimed) {
        // Another API owns this org's source cursor. Its server-time-fenced checkpoint must be healthy.
        await this.journal.read(orgId); initialized = true; ready(); return;
      }
      pump.lease = claimed.lease;
      let token = claimed.state.token;
      let resetOnce = false;
      while (!this.stopping && !pump.stopped) {
        pump.stream ??= this.orgs.for(orgId).collection('audit').watch([{ $match: { $or: [
          { operationType: 'insert', 'fullDocument.orgId': orgId, 'fullDocument.action': { $in: NOTIFICATION_ACTIONS } },
          { operationType: { $in: ['invalidate', 'drop', 'rename'] } },
        ] } }], {
          ...(token ? { resumeAfter: token } : {}), maxAwaitTimeMS: 500, batchSize: 32,
        });
        let change: ChangeStreamDocument<Document> | null;
        try { change = await pump.stream.tryNext(); }
        catch (error) {
          // Only an actual history/token loss permits an epoch reset; connectivity/permission errors stay unavailable.
          const code = (error as { code?: number }).code;
          if (!resetOnce && [136, 260, 280, 286].includes(code ?? 0)) {
            await pump.stream.close(); pump.stream = undefined;
            await this.journal.reset(claimed.lease); token = undefined; resetOnce = true; continue;
          }
          throw error;
        }
        if (this.stopping || pump.stopped) break;
        if (change && ['invalidate', 'drop', 'rename'].includes(change.operationType)) {
          await pump.stream.close(); pump.stream = undefined;
          await this.journal.reset(claimed.lease); token = undefined; continue;
        }
        const next = pump.stream.resumeToken;
        if (!next) throw new ServiceUnavailableException('Notification capture checkpoint unavailable');
        await this.journal.capture(claimed.lease, next, change !== null);
        token = next;
        if (!initialized) { initialized = true; ready(); }
        if (!this.clients.has(orgId) && Date.now() - pump.usedAt >= 60_000) break;
      }
    } catch (error) {
      if (!initialized) reject(error);
      if (!this.stopping) this.logger.warn('Notification source unavailable; snapshot fallback required');
    } finally {
      if (!initialized) reject(new ServiceUnavailableException('Notification source stopped'));
      await pump.stream?.close().catch(() => { this.logger.warn('Notification source close unavailable'); });
      if (pump.lease) await this.journal.release(pump.lease).catch(() => {
        // A failed release cannot acknowledge capture; the server-time lease must expire before takeover.
        this.logger.warn('Notification capture lease release unavailable');
      });
      if (this.pumps.get(orgId) === pump) this.pumps.delete(orgId);
    }
  }

  async onModuleDestroy(): Promise<void> {
    this.stopping = true;
    const pumps = [...this.pumps.values()];
    for (const pump of pumps) { pump.stopped = true; await pump.stream?.close(); }
    await Promise.all(pumps.map(p => p.done));
  }
}
