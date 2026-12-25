import { Module } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { OrgModule } from '../org.module';
import { MtActivatorModule } from '../../mt-activator/mt-activator.module';
import { MongoService } from '../../mongo/mongo.service';
import { MongoAuditRepo } from '../repos/audit.repo';
import { MongoAccountsRepo } from '../repos/accounts.repo';
import { MongoVmsRepo } from '../repos/vms.repo';
import { OrgStore, type TenantCollection } from '../org-store';
import { MtDomainsService, MT_DOMAINS_CONFIG, type MtDomainsConfig } from './mt-domains.service';
import { MtDomainsController } from './mt-domains.controller';
import {
  DOMAINS_STORE, DOMAIN_REGISTRY, HOST_REGISTRY_GLOBAL,
  type DomainsCollection, type DomainsOrgRepo, type DomainsStore,
} from './domains-store';
import { MongoDomainRegistry, MongoHostRegistryGlobal } from './domains-mongo';
import { DOMAIN_EVENTS, InProcessDomainEvents } from './domain-events';
import { DNS_RESOLVER, safeNoAnswerResolver, type DnsResolver } from './ports';
import { TcpAuthoritativeResolver } from './authoritative-resolver';
import { DnsCheckBudget } from './dns-check-budget';
import { OutboxBacklogWatcherService, OUTBOX_BACKLOG_THRESHOLDS, defaultOutboxBacklogThresholds } from './outbox-backlog.watcher';
import { HostClaimSweeperService } from './host-claim-sweeper.service';
import { ReleaseResidueSweeperService } from './release-residue-sweeper.service';

import { OutboxRelayRepo } from './outbox-relay.repo';
import { OutboxRelayService, OUTBOX_RELAY_CONFIG, outboxRelayConfig, type OutboxRelayConfig } from './outbox-relay.service';
import { OutboxRelayController } from './outbox-relay.controller';
import { OUTBOX_PUBLISHER, KafkaOutboxPublisher, type OutboxPublisher } from './kafka-outbox.publisher';

/** UI-F-015: the DNS_RESOLVER binding — live only on the exact string 'true' (default OFF, like every GATE-D switch). */
export function selectDnsResolver(env: NodeJS.ProcessEnv = process.env): DnsResolver {
  return env.DOMAINS_LIVE_DNS === 'true' ? new TcpAuthoritativeResolver() : safeNoAnswerResolver;
}

/**
 * The DomainsStore adapter over OrgStore — the SAME physical choke point as every other tenant collection (the six
 * per-org domain collections are reached only via `OrgStore.for(orgId)`, fail-closed without an org id).
 *
 * INTEGRATION NOTE (serial stage, mirrors mt-idle): the per-org collections (`domains`, `domain_challenges`,
 * `box_mappings`, `host_revisions`, `cert_orders`, `outbox`) must be added to `TENANT_COLLECTIONS` in `org-store.ts`
 * so `TenantRepo.collection()` accepts them. Until then this adapter names them through the same `o_<orgId>_<coll>`
 * convention via a thin cast — the integration stage flips the cast to the typed `collection('domains')` once the
 * whitelist includes them. Isolation is identical: the collection NAME is the tenant boundary, resolved only from a
 * verified org id. The TWO GLOBAL registries (`domain_registry`, `host_registry_global`) sit OUTSIDE per-org
 * isolation by design (cross-org uniqueness is their job) and are the Mongo implementations injected with MongoService.
 */
function makeDomainsStore(orgStore: OrgStore, mongo: MongoService): DomainsStore {
  return {
    // Real multi-document atomicity (U6-O1). The replica set the e2e suite already requires is what makes this work.
    transact: <T>(fn: (session: unknown) => Promise<T>) => mongo.withTransaction((session) => fn(session)),
    ensureIndexes: (orgId: string) => orgStore.ensureProvisioned(orgId),
    for(orgId: string | null | undefined): DomainsOrgRepo {
      const repo = orgStore.for(orgId); // fail-closed without an org id; binds to o_<orgId>_* only
      // The six M8 collection names are now in TENANT_COLLECTIONS (org-store), so the typed union — NOT an `as never`
      // bypass — validates each name through the same choke point every other tenant collection uses.
      const coll = <T>(name: TenantCollection): DomainsCollection<T> =>
        repo.collection(name) as unknown as DomainsCollection<T>;
      return {
        orgId: repo.orgId,
        domains: () => coll('domains'),
        challenges: () => coll('domain_challenges'),
        boxMappings: () => coll('box_mappings'),
        hostRevisions: () => coll('host_revisions'),
        certOrders: () => coll('cert_orders'),
        outbox: () => coll('outbox'),
      };
    },
  };
}

/**
 * Default runtime config for the Domains context — the HMAC key for challenge proofs (from env, ephemeral fallback),
 * our ACME CA, and a real clock + id minter. The HMAC key is NOT a TLS/DNS secret (it proves challenge-record values,
 * design §5); a missing env value falls back to a per-boot random key so the safe build never starts secret-less but
 * also never hard-fails on a value the owner wires at integration.
 */
function makeDomainsConfig(): MtDomainsConfig {
  return {
    hmacKey: process.env.DOMAINS_CHALLENGE_HMAC_KEY ?? randomBytes(32).toString('hex'),
    ourCa: process.env.DOMAINS_ACME_CA ?? 'https://acme-v02.api.letsencrypt.org/directory',
    activatorTarget: process.env.ACTIVATOR_DNS_TARGET?.trim() || null,
    now: () => Date.now(),
    newId: () => 'd' + randomBytes(12).toString('hex'),
  };
}

/**
 * M8 — Multi-domain, DNS & TLS, day-2 (the verified-domain authority) bounded context. Owns SIX per-org collections
 * + TWO global uniqueness registries; every read/mutation scopes through `OrgStore.for(orgId)` (per-org) or the
 * global registries (cross-org barriers). Reuses OrgModule's isolation seam + the shared audit/accounts repos.
 *
 * SAFE/MOCKED build (design §8): every LIVE customer-DNS change / real cert issuance / data-plane routing apply is a
 * GATE-D port the service never invokes on the safe path; the resolver default is the safe no-answer resolver (no DNS
 * creds wired here). The integration/owner stage swaps the real adapters onto these tokens — a module change, not a
 * service one. The unit tests inject in-memory fakes for every seam, so the registry/verify/bind/map/release logic +
 * the cross-org barriers + the projection ordering are fully exercised with NO creds.
 */
@Module({
  // MtActivatorModule owns HostRegistryRepo (the M6 wake-binding projection); imported, never re-provided here.
  imports: [OrgModule, MtActivatorModule],
  controllers: [MtDomainsController, OutboxRelayController],
  providers: [
    MtDomainsService,
    OutboxRelayRepo,
    OutboxRelayService,
    { provide: OUTBOX_RELAY_CONFIG, useFactory: outboxRelayConfig },
    { provide: OUTBOX_PUBLISHER, inject: [OUTBOX_RELAY_CONFIG], useFactory: (config: OutboxRelayConfig): OutboxPublisher => config.enabled
      ? new KafkaOutboxPublisher(config.brokers)
      : { publish: async () => { throw new Error('Outbox relay is disabled'); }, close: async () => {} } },
    MongoAuditRepo,
    MongoAccountsRepo,
    MongoVmsRepo,
    { provide: DOMAINS_STORE, useFactory: makeDomainsStore, inject: [OrgStore, MongoService] },
    { provide: DOMAIN_REGISTRY, useFactory: (m: MongoService) => new MongoDomainRegistry(m), inject: [MongoService] },
    { provide: HOST_REGISTRY_GLOBAL, useFactory: (m: MongoService) => new MongoHostRegistryGlobal(m), inject: [MongoService] },
    { provide: DOMAIN_EVENTS, useFactory: () => new InProcessDomainEvents() },
    // UI-F-015 Part B (owner GATE-P-UI-F-015): DOMAINS_LIVE_DNS=true binds the live TCP authoritative resolver; anything else
    // keeps the SAFE no-answer resolver (verify stays `verifying`, never falsely verified). The capability route reports which.
    { provide: DNS_RESOLVER, useFactory: selectDnsResolver },
    DnsCheckBudget,
    { provide: MT_DOMAINS_CONFIG, useFactory: makeDomainsConfig },
    // Backlog remains visible whether the optional Kafka relay is enabled, unavailable or disabled. Reporting instead of
    // silent — a probe with no caller was the overclaim codex round 3 caught (PLAN.md wave U6-OUTBOX).
    { provide: OUTBOX_BACKLOG_THRESHOLDS, useFactory: defaultOutboxBacklogThresholds },
    OutboxBacklogWatcherService,
    // U6-R10: the sweeper half of the claim lease — reclaims host claims that outlived their mapping. The producer
    // half lives in `mapBox` (it refuses to commit past the lease); both are needed, neither is sufficient alone.
    HostClaimSweeperService,
    ReleaseResidueSweeperService,
  ],
  exports: [MtDomainsService, OutboxRelayService],
})
export class MtDomainsModule {}
