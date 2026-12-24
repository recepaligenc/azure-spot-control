import { AzureDirectoryHistoryRepo } from '../repos/azure-directory-history.repo';
import { AzureInteractiveConnectService } from './azure-interactive-connect.service';
import { AzureInteractiveConnectionStore } from './azure-interactive-connection.store';
import { AzureInteractiveConnectController, AzureInteractiveOAuthController } from './azure-interactive-connect.controller';
import { AzureInteractiveVmService } from '../mt-vms/azure-interactive-vm.service';
import { EntraOidcProvider } from '../../auth/oidc/entra-oidc.provider';
import { Module } from '@nestjs/common';
import { OrgModule } from '../org.module';
import { MongoService } from '../../mongo/mongo.service';
import { MongoAuditRepo } from '../repos/audit.repo';
import {
  ONBOARDING_BINDS, IAC_ARTIFACTS,
  MongoOnboardingBindsRegistry, MongoIacArtifactsRegistry,
} from './onboarding-store';
import { MtOnboardingService } from './mt-onboarding.service';
import { MtOnboardingController } from './mt-onboarding.controller';
import { ExpressConnectController } from './express-connect.controller';
import { ExpressConnectService, EXPRESS_ARM_PORT, MockedExpressArmPort } from './express-connect.service';
import {
  EXPRESS_TOKEN_ENDPOINT, EntraTokenEndpoint, UnconfiguredTokenEndpoint,
} from './express-token-endpoint.port';
import { ExpressTokenBroker } from './express-token-broker';
import { EntraExpressArmPort } from './express-arm.adapter';
import { GrantConnectionRepo } from './grant-connection.repo';
import { GrantObservationRepo } from './grant-observation.repo';
import { TenantResolver } from './tenant-resolver';
import { ExpressAttemptRepo } from './express-attempt.repo';
import { ExpressTokenReader } from './express-token-reader';
import { EntraJwksFetcher } from './entra-jwks.fetcher';
import { ExpressOAuthController } from './express-oauth.controller';
import { ExpressOAuthStateRepo } from './express-oauth-state.repo';
import { ExpressConsentRepo } from './express-consent.repo';
import { ExpressHandoffRepo } from './express-handoff.repo';
import { ExpressGrantOperationRepo } from './express-grant-operation.repo';
import { ExpressTargetLeaseRepo } from './express-target-lease.repo';
import { ExpressHandoffController } from './express-handoff.controller';
import { ExpressRecoveryService } from './express-recovery.service';
import { expressConfig } from './express-config';
import { MongoAccountsRepo } from '../repos/accounts.repo';
import { ONBOARDING_EVENTS, InProcessOnboardingEvents } from './onboarding-events';
import { CLOUD_PROBE, GateDCloudProbe } from './cloud-probe.port';
import { ACCOUNT_REGISTRATION, DeferredAccountRegistration } from './account-registration.port';
import {
  PROVISION_EVENT_SOURCE, REGISTER_ACTIVATOR_KEY,
  DeferredProvisionEventSource, DeferredRegisterActivatorKey,
} from './provisioning-seams';

/**
 * M7 — Secret-less onboarding & identity (the install + identity-registration bounded context). Owns TWO global
 * registries (`onboarding_binds`, `iac_artifacts`); it WRITES the per-org `accounts` doc + M5/M6 stores ONLY through
 * their published seams (§2.2), so each service owns its data. Reuses OrgModule's isolation seam + the shared audit repo.
 *
 * SAFE/MOCKED build (design §8): the cloud-touching boundaries are bound to GATE-D/Deferred defaults that THROW a
 * clear contract error (never a fabricated success) — `CLOUD_PROBE` (live probe/exchange = GATE-D, owner-run),
 * `ACCOUNT_REGISTRATION` (deferred: AccountDoc v2 migration), and the M5/M6 `PROVISION_EVENT_SOURCE` /
 * `REGISTER_ACTIVATOR_KEY` seams (deferred: bind the real adapters at integration). The unit tests inject mocks for
 * all of them, so the bind FSM + permission classifier + account-result + threat cases are fully exercised with NO
 * creds. The integration/owner deployment swaps the real adapters onto these tokens — a module change, not a service one.
 */
@Module({
  imports: [OrgModule],
  // ORDER MATTERS: the OAuth controller's literal paths must be matched before `ExpressConnectController`'s
  // `:attemptId/...` patterns, which would otherwise swallow `/mt/express/oauth/...` with `attemptId="oauth"`.
  controllers: [AzureInteractiveOAuthController, AzureInteractiveConnectController, MtOnboardingController, ExpressOAuthController, ExpressHandoffController, ExpressConnectController],
  providers: [
    AzureInteractiveConnectService, AzureInteractiveConnectionStore, AzureInteractiveVmService, EntraOidcProvider, AzureDirectoryHistoryRepo,
    MtOnboardingService,
    // M7 express connect. Registered HERE, not merely imported: a service the controller injects with no provider
    // makes the WHOLE app fail to boot, and unit tests that build the controller by hand cannot catch it — only an
    // e2e that assembles the real Nest graph can (the DI regression of 2026-07-27).
    ExpressConnectService,
    /**
     * The shared-grant attachment store. Registered HERE and EXPORTED below because this repo has now recorded
     * the same lesson four times: a provider a consumer injects but no module supplies makes the WHOLE app fail
     * to boot, and unit tests that construct the object by hand cannot see it (CLAUDE.md, 2026-07-27 ×2,
     * 2026-08-31, and again today when its e2e could not resolve it).
     */
    GrantConnectionRepo,
    // A CTOR DEP NEEDS THE COMPOSITION ROOT, not just the code — the miss that produced 237 e2e failures
    // across 41 suites on 2026-08-31 (CLAUDE.md). GrantConnectionRepo now depends on this one.
    GrantObservationRepo,
    ExpressAttemptRepo,
    ExpressTokenReader,
    ExpressOAuthStateRepo,
    ExpressConsentRepo,
    EntraJwksFetcher,
    ExpressHandoffRepo,
    ExpressGrantOperationRepo,
    ExpressTargetLeaseRepo,
    ExpressRecoveryService,
    MongoAccountsRepo,
    // Registered as a TOKEN (not left to the service's default) so a deployment — or a test — can substitute the
    // live ARM implementation without touching the service. The default refuses the write, which is the safe state.
    TenantResolver,
    ExpressTokenBroker,
    /**
     * The REAL ARM port when a client is configured, the honest mock otherwise.
     *
     * The real one is given a bearer supplier rather than the repositories: it never decrypts and never reads an
     * attempt, so the number of files that can turn stored ciphertext into a live credential stays at one
     * (`ExpressTokenBroker`). Which one a deployment got is decided here, in the open, rather than inferred from
     * an environment variable read inside the adapter.
     *
     * `discover` reads and is wired. `grant` is now WIRED in the real adapter and still cannot run by accident:
     * the two ARM writes sit behind `ALLOW_LIVE_ROLE_GRANT`, default OFF, per run (`express-grant-gate.ts`). The
     * mocked port keeps refusing outright, because a deployment with no client configured has no business
     * pretending a grant happened.
     */
    {
      provide: EXPRESS_ARM_PORT,
      inject: [ExpressTokenBroker],
      useFactory: (broker: ExpressTokenBroker) => (
        expressConfig()
          ? new EntraExpressArmPort(
            (orgId, attemptId) => broker.bearerFor({ orgId } as never, attemptId),
            (orgId, attemptId) => broker.principalIdFor({ orgId } as never, attemptId),
          )
          : new MockedExpressArmPort()
      ),
    },
    /**
     * The real adapter only when a client is actually configured; otherwise one that REFUSES.
     *
     * Chosen at composition rather than inside the adapter so which one a deployment got is visible here, in the
     * module, rather than inferred from an environment variable read three files away. The refusing default is
     * the same choice `MockedExpressArmPort` makes about its write, for the reason recorded there: a fake success
     * would report a connection that authorises nothing.
     */
    {
      provide: EXPRESS_TOKEN_ENDPOINT,
      useFactory: () => expressConfig()
        ? new EntraTokenEndpoint()
        : new UnconfiguredTokenEndpoint(),
    },
    MongoAuditRepo,
    { provide: ONBOARDING_BINDS, useFactory: (m: MongoService) => new MongoOnboardingBindsRegistry(m), inject: [MongoService] },
    { provide: IAC_ARTIFACTS, useFactory: (m: MongoService) => new MongoIacArtifactsRegistry(m), inject: [MongoService] },
    { provide: ONBOARDING_EVENTS, useFactory: () => new InProcessOnboardingEvents() },
    // SAFE-build defaults: every live cloud / cross-module / deferred boundary THROWS a clear contract error.
    { provide: CLOUD_PROBE, useClass: GateDCloudProbe },
    { provide: ACCOUNT_REGISTRATION, useClass: DeferredAccountRegistration },
    { provide: PROVISION_EVENT_SOURCE, useClass: DeferredProvisionEventSource },
    { provide: REGISTER_ACTIVATOR_KEY, useClass: DeferredRegisterActivatorKey },
  ],
  exports: [AzureInteractiveConnectService, MtOnboardingService, ExpressConnectService, GrantConnectionRepo, GrantObservationRepo],
})
export class MtOnboardingModule {}
