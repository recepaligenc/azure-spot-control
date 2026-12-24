import { Global, Module } from '@nestjs/common';
import { VaultClient } from './vault-client.service';

/**
 * @Global so the ONE VaultClient (the runtime KV-v2 seam) is injectable everywhere without re-importing — the same
 * pattern as CryptoService. Per-account cloud credentials go through it (org+user-scoped `secret/orgs/<org>/accounts/
 * <acct>`); when Vault is unconfigured (bare dev) VaultClient.configured is false and callers keep their prior path.
 */
@Global()
@Module({
  providers: [VaultClient],
  exports: [VaultClient],
})
export class VaultModule {}
