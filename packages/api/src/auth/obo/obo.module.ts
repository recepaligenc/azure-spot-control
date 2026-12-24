/**
 * The OBO module (AUTH-ARCHITECTURE §3d, W4) — registers the interactive-only OBO layer: the in-memory delegated-token
 * cache, the OBO service, and the exchange seam. The default binding performs the real Microsoft OBO request.
 * Entra app configuration and live verification remain deployment prerequisites; refusals never fall back to
 * workload credentials.
 *
 * EXPORTS the cache + service so the auth/oidc edge can capture the subject token at the SSO callback and evict on
 * logout, and mt-vms can drive the interactive start/stop through OboService.
 *
 * T7 boundary (precise, codex): this module is `@Global`, so the OBO providers are AVAILABLE for injection everywhere —
 * but availability is NOT dependency. The 24/7 reconcile worker never obtains a user token because (1)
 * `MtReconcileService`'s constructor injects NO OboService/DelegatedTokenCache (asserted by a test), and (2) the worker
 * is injected a `WorkerSeamFactory` whose `.power` is a `WorkerPowerPort` lacking the delegated `*-AsUser` methods, so a
 * worker op cannot even NAME a user-delegated op (a `tsc` boundary). The gate is those two structural facts, not the
 * module graph — a background op cannot reach a user token even though the OBO providers are globally registered.
 */
import { Global, Module } from '@nestjs/common';
import { DelegatedTokenCache } from './delegated-token-cache.service';
import { OboService } from './obo.service';
import { OBO_EXCHANGE } from './obo-exchange.port';
import { EntraOboExchange } from './entra-obo-exchange';

// @Global so the in-memory `DelegatedTokenCache` is ONE shared singleton across the OIDC edge (captures the subject
// token at callback), the auth edge (evicts on logout), and mt-vms (reads it for the interactive op). An
// in-memory cache MUST be a single instance — a per-module copy would lose the captured subject token.
@Global()
@Module({
  providers: [
    DelegatedTokenCache,
    OboService,
    // The LIVE exchange is W4-live/GATE-D (owner-run: needs the app's delegated ARM API-permission consent in Entra).
    // Real HTTP provider; tests may override this seam.
    { provide: OBO_EXCHANGE, useClass: EntraOboExchange },
  ],
  exports: [DelegatedTokenCache, OboService],
})
export class OboModule {}
