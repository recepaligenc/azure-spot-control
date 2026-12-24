import { Module } from '@nestjs/common';
import { OrgModule } from '../../org/org.module';
import { UsersModule } from '../../users/users.module';
import { LoginRateLimiter } from '../login-rate-limiter.service';
import { OidcService } from './oidc.service';
import { SsoConfigService } from './sso-config.service';
import { OidcIdentityStore } from './oidc-identity.store';
import { OidcIdentityMapper } from './oidc-identity-mapper.service';
import { OIDC_PROVIDER } from './oidc-provider.port';
import { EntraOidcProvider } from './entra-oidc.provider';

/**
 * The W3 Entra-SSO module (AUTH-ARCHITECTURE §3b/§4.3/§7-W3). Coexists with local password+OTP login — it ADDS the
 * OIDC start/callback edge, never replaces the local path (reversible via AUTH_SSO_ENABLED → local-only).
 *
 * DI (the load-bearing lesson): OIDC_PROVIDER is a REAL provider (the HTTP EntraOidcProvider default; tests
 * override it with a mock). LoginRateLimiter is provided here (the auth module's is not exported); a per-module
 * instance is fine — the rate-limit is per-IP best-effort, not a shared invariant. UsersModule is @Global (UserStore)
 * and OrgModule exports OrgService, so the mapper resolves both through the container.
 */
@Module({
  imports: [OrgModule, UsersModule],
  // APP-CLOUD-20260926-R1: Entra is cloud authorization, never application login.
  // Keep legacy helpers for migration/tests; importing this module cannot expose app-login routes.
  controllers: [],
  providers: [
    OidcService,
    SsoConfigService,
    OidcIdentityStore,
    OidcIdentityMapper,
    LoginRateLimiter,
    { provide: OIDC_PROVIDER, useClass: EntraOidcProvider },
  ],
  exports: [OidcService, SsoConfigService, OidcIdentityStore],
})
export class OidcModule {}
