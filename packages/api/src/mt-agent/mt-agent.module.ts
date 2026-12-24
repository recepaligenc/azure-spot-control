import { Module } from '@nestjs/common';
import { MongoService } from '../mongo/mongo.service';
import { CryptoService } from '../crypto/crypto.service';
import { MtIdleModule } from '../org/mt-idle/mt-idle.module';
import { OrgModule } from '../org/org.module';
import { MongoAccountsRepo } from '../org/repos/accounts.repo';
import { MtAgentService } from './mt-agent.service';
import { MtAgentController } from './mt-agent.controller';
import { AgentIdentityService } from './agent-identity.service';
import { SuppressionMeter } from './suppression-meter';
import {
  AGENT_KEYS_REGISTRY,
  AgentVerifierCrypto,
  MongoAgentKeysRegistry,
} from './agent-keys.repo';

/**
 * M9.1 — the devbox-agent (in-VM activity/health reporter) bounded context. The session-less agent boundary
 * (`POST /agent/token` + `POST /agent/idle-report`) + the GLOBAL `agent_keys` credential registry. It OWNS the
 * agent side of M9's `IdleReportV1` contract + the credential lifecycle; it DELEGATES the fact write to M9's
 * `MtIdleService.ingest` (MtIdleModule exports it) — it does NOT fork the `decideIdle` kernel and does NOT write
 * M9's idle collections directly. The agent is ADVISORY: the worker org-gate + the kernel stay authoritative.
 *
 * The `agent_keys` registry is GLOBAL (one row per box, reached via MongoService.registryCollection) — it is NOT a
 * per-org tenant collection, so it deliberately does NOT touch org-store TENANT_COLLECTIONS (the same posture as
 * M6's activator_keys + M5's event_sources). CryptoModule = the AES-256-GCM seam for the verifier material at rest.
 * SuppressionMeter is a singleton (the per-box anti-pin budget state). East-west stays async over M9's idle event
 * bus (the §3.8 broker stand-in). No new external edge — the routes enter through the existing gateway.
 *
 * MOCKED BUILD (behind GATE-B): no live cloud — the agent + cloud-attested credential are mocked in tests; the
 * live install / live attested-credential issuance are GATE-D throwing stubs (`gated-live.ts`).
 */
@Module({
  imports: [MtIdleModule, OrgModule],
  controllers: [MtAgentController],
  providers: [
    MtAgentService,
    AgentIdentityService,
    MongoAccountsRepo, // §2.2 step-5 account-active check (codex MAJOR-4); OrgStore comes from OrgModule
    { provide: SuppressionMeter, useFactory: () => new SuppressionMeter() },
    { provide: AGENT_KEYS_REGISTRY, useFactory: (m: MongoService) => new MongoAgentKeysRegistry(m), inject: [MongoService] },
    { provide: AgentVerifierCrypto, useFactory: (c: CryptoService) => new AgentVerifierCrypto(c), inject: [CryptoService] },
  ],
  exports: [MtAgentService],
})
export class MtAgentModule {}
