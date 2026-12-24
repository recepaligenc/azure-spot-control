import { Global, Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { OrgModule } from '../org/org.module';
import { UsersModule } from '../users/users.module';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { CsrfService } from './csrf.service';
import { LoginRateLimiter } from './login-rate-limiter.service';
import { EmailService } from './email.service';
import { AdminSeeder } from './admin-seeder.service';
import { SessionAuthGuard } from './session-auth.guard';
import { GatewayContextService } from './gateway-context.service';
import { RolesGuard } from './roles.guard';

// GLOBAL (gateway root-cause fix, 2026-07-07; route-level duplicates REMOVED 2026-07-23 — auth-guard-dedup):
// SessionAuthGuard authenticates every route SOLELY via this APP_GUARD registration (@Public() opts out).
// @Global keeps GatewayContextService resolvable in every module's DI context for the other guards.
@Global()
@Module({
  imports: [OrgModule, UsersModule],
  controllers: [AuthController],
  providers: [
    AuthService,
    CsrfService,
    LoginRateLimiter,
    EmailService,
    AdminSeeder,
    GatewayContextService,
    // Authenticate every route by default; opt out with @Public().
    { provide: APP_GUARD, useClass: SessionAuthGuard },
    // Then authorize: routes marked @Roles(...) require a matching session role.
    { provide: APP_GUARD, useClass: RolesGuard },
  ],
  exports: [CsrfService, GatewayContextService],
})
export class AuthModule {}
