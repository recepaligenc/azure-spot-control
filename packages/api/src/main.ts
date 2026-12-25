import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { configureApp } from './app.setup';
import { loadVaultSecretsIntoEnv } from './secrets/vault-secrets';
import { assertNoRetiredSettings } from '../../vault-boot/src/index';
import { envNumber } from './common/env-number';
import { installGracefulShutdown } from './common/graceful-shutdown';

/** Graceful shutdown budget (ms). Kept 5 s UNDER Docker's stop_grace_period (30 s, docker-compose.yml) so the app's
 *  own forced exit — logged — always comes before the container runtime's silent SIGKILL. */
const SHUTDOWN_TIMEOUT_MS = 25_000;

async function bootstrap(): Promise<void> {
  // Before anything is read or opened: a setting name from before the rename stops the start (a live gate that is
  // silently ignored, or the old database name, would be worse than not starting).
  assertNoRetiredSettings();
  // FIRST: pull platform secrets from Vault into process.env, BEFORE AppModule loads. AppModule is imported DYNAMICALLY
  // (below) — NOT statically at the top — because @nestjs/config's `ConfigModule.forRoot({ validate })` runs validateEnv
  // EAGERLY at module-load time (app.module.js top-level), which for a static import would fire before this loader and
  // throw "SESSION_SECRET Required". No-op when VAULT_ADDR/token are unset (bare dev); fail-closed if Vault is set but
  // unreachable/sealed.
  const boot = new Logger('Bootstrap');
  const secrets = await loadVaultSecretsIntoEnv();
  if (secrets.source === 'vault') boot.log(`Loaded ${secrets.loaded.length} secret(s) from Vault (secret/idlezero-api)`);

  const { AppModule } = await import('./app.module'); // deferred: app.module (→ validateEnv) loads AFTER the secrets
  const app = await NestFactory.create(AppModule, {
    logger: ['log', 'warn', 'error'],
    rawBody: true, // Stripe webhook signature verification needs the raw request bytes (req.rawBody)
  });

  configureApp(app);

  // Graceful shutdown is owned by the ONE signal handler at the end of bootstrap — deliberately NOT
  // app.enableShutdownHooks(): that registers Nest's own SIGTERM/SIGINT listener, which runs the same hooks and then
  // re-raises the signal, so with both installed every hook ran twice at once and the re-raise could kill the process
  // while the bounded app.close() was still draining.

  const port = envNumber('API_PORT', 3000, { integer: true, max: 65_535 });
  // Bind host: default 0.0.0.0 (the container is reached over the compose network). A host-run dev API (VS Code
  // "Run All") sets API_HOST=127.0.0.1 so its dev-only inlined secrets/admin creds are NOT exposed on the LAN (codex).
  const host = process.env.API_HOST ?? '0.0.0.0';
  await app.listen(port, host);
  boot.log(`API listening on ${host}:${port} (prefix /api)`);

  // Signal handling (SIGTERM/SIGINT → bounded app.close() → exit) lives in common/graceful-shutdown.ts, where its
  // behaviour is documented and tested with a real signal. SHUTDOWN_TIMEOUT_MS is shorter than Docker's
  // stop_grace_period (30 s in docker-compose.yml) so the forced exit is logged before SIGKILL could arrive.
  installGracefulShutdown(app, {
    timeoutMs: SHUTDOWN_TIMEOUT_MS,
    log: (message) => boot.log(message),
    error: (message) => boot.error(message),
  });
}

void bootstrap();
