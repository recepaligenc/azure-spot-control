import { Module } from '@nestjs/common';
import { OrgModule } from '../org.module';
import { OrgStore } from '../org-store';
import { MongoVmsRepo } from '../repos/vms.repo';
import { MongoAccountsRepo } from '../repos/accounts.repo';
import { MongoAuditRepo } from '../repos/audit.repo';
import { MtAccessService } from './mt-access.service';
import { MtAccessController } from './mt-access.controller';
import { ACCESS_STORE, type AccessCollection, type AccessOrgRepo, type AccessStore } from './access-store';
import { ACCESS_EVENTS, InProcessAccessEvents } from './access-events';
import { NETWORK_CONTROL, GateDNetworkControl } from './network-control.port';
import { BOX_ACCESS_RESOLVER, MongoBoxAccessResolver } from './box-access-resolver';

/**
 * The AccessStore adapter over OrgStore — the SAME physical choke point as every other tenant collection (the
 * `access_drift` collection is reached only via `OrgStore.for(orgId)`, fail-closed without an org id). The collection
 * name is now in `TENANT_COLLECTIONS` (org-store.ts), so the typed `collection('access_drift')` validates through the
 * same choke point — no `as never` raw-db bypass (the M8 DI lesson).
 */
function makeAccessStore(orgStore: OrgStore): AccessStore {
  return {
    for(orgId: string | null | undefined): AccessOrgRepo {
      const repo = orgStore.for(orgId); // fail-closed without an org id; binds to o_<orgId>_* only
      return {
        orgId: repo.orgId,
        accessDrift: () => repo.collection('access_drift') as unknown as AccessCollection<never>,
      };
    },
  };
}

/**
 * M10 — Access modes & networking (public default / private variant) bounded context. Owns the per-box access-mode
 * policy (on the existing `vms` doc), the org access defaults (on `settings`), and the `access_drift` cache; every
 * read/mutation scopes through `OrgStore.for(orgId)`. Reuses OrgModule's isolation seam + the shared vms/accounts/
 * audit repos.
 *
 * SAFE/MOCKED build (design §8): the lockdown rule MODEL + the drift CHECK + the access policy API + the plan
 * computations are fully built and tested here on mocked seams. Every LIVE customer NSG/SG mutation / private-infra
 * deploy is a GATE-D port the service calls through `GateDNetworkControl`, which THROWS `GateDRequiredError` before
 * any SDK call unless the owner flag `IDLEZERO_ALLOW_LIVE_NETWORK_MUTATION` is set (§8.1) — so no live mutation can fire
 * here. The owner/integration stage swaps the real SDK-backed adapter onto `NETWORK_CONTROL` (built behind the same
 * NIC-scoped/managed/this-org isolation gate as `mt-vmops.restrictNsgSource`) — a module change, not a service one.
 */
@Module({
  imports: [OrgModule],
  controllers: [MtAccessController],
  providers: [
    MtAccessService,
    MongoVmsRepo,
    MongoAccountsRepo,
    MongoAuditRepo,
    MongoBoxAccessResolver,
    { provide: BOX_ACCESS_RESOLVER, useExisting: MongoBoxAccessResolver },
    { provide: ACCESS_STORE, useFactory: makeAccessStore, inject: [OrgStore] },
    { provide: ACCESS_EVENTS, useFactory: () => new InProcessAccessEvents() },
    // SAFE-build default: the GATE-D-gated NetworkControl. observe returns a fail-closed unknown posture (no live
    // creds wired → the drift check yields `unknown`, never a fabricated conformant); the live mutators throw the
    // GATE-D guard before any SDK call. The owner stage replaces this with the real SDK-backed adapter.
    { provide: NETWORK_CONTROL, useFactory: () => new GateDNetworkControl() },
  ],
  exports: [MtAccessService],
})
export class MtAccessModule {}
