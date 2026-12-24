import { Module } from '@nestjs/common';
import { OrgModule } from '../org.module';
import { MongoVmsRepo } from '../repos/vms.repo';
import { MongoAuditRepo } from '../repos/audit.repo';
import { OrgStore, type TenantCollection } from '../org-store';
import { MtIdleService } from './mt-idle.service';
import { MtIdleController } from './mt-idle.controller';
import { IDLE_STORE, type IdleCollection, type IdleOrgRepo, type IdleStore } from './idle-store';
import { IDLE_EVENTS, InProcessIdleEvents } from './idle-events';

/**
 * The IdleStore adapter over OrgStore — the SAME physical choke point as every other tenant collection (the three
 * idle collections are reached only via `OrgStore.for(orgId)`, fail-closed without an org id).
 *
 * The three idle collection names (`idle_policy`, `idle_state`, `idle_signals`) are now in `TENANT_COLLECTIONS`
 * (org-store.ts), so the typed union — NOT an `as never` bypass — validates each name through the same runtime
 * whitelist (`tenantCollectionName`) every other tenant collection uses. Isolation is identical: the collection
 * NAME is the tenant boundary, resolved only from a verified org id.
 */
export function makeIdleStore(orgStore: OrgStore): IdleStore {
  return {
    for(orgId: string | null | undefined): IdleOrgRepo {
      const repo = orgStore.for(orgId); // fail-closed without an org id; binds to o_<orgId>_* only
      const coll = <T>(name: TenantCollection): IdleCollection<T> =>
        repo.collection(name) as unknown as IdleCollection<T>;
      return {
        orgId: repo.orgId,
        policy: () => coll('idle_policy'),
        state: () => coll('idle_state'),
        signals: () => coll('idle_signals'),
        // Self-heal this org's idle indexes before an index-dependent write — same `OrgStore.for` choke point, same
        // memoized/idempotent `ensureProvisioned` every other tenant repo uses (so the `idle_signals` lookup index
        // added in provision() actually exists on the idle write path, not only after a prior POST /orgs).
        ensureProvisioned: () => orgStore.ensureProvisioned(repo.orgId),
      };
    },
  };
}

/**
 * The Idle & Workload-Aware Auto-Stop bounded context (M9). Owns the idle DECISION + fact-layer; it NEVER writes an
 * intent tag and NEVER calls a cloud resource (the live deallocate a stop implies is the reconcile worker's
 * GATE-D power action). Reuses OrgModule's isolation seam + the shared VMs/audit repos.
 */
@Module({
  imports: [OrgModule],
  controllers: [MtIdleController],
  providers: [
    MtIdleService,
    MongoVmsRepo,
    MongoAuditRepo,
    { provide: IDLE_STORE, useFactory: makeIdleStore, inject: [OrgStore] },
    { provide: IDLE_EVENTS, useFactory: () => new InProcessIdleEvents() },
  ],
  exports: [MtIdleService],
})
export class MtIdleModule {}
