import { Global, Module } from '@nestjs/common';
import { MtDomainsModule } from './mt-domains.module';
import { MtDomainsService } from './mt-domains.service';
import { BOX_ADDRESS_PORT, type BoxAddressPort } from './box-address.port';

/**
 * UI-F-008 — provides the ONE token a create maps its wake address through (`BOX_ADDRESS_PORT`); UI-F-011 — and a delete
 * releases it through.
 *
 * Global, because `MtVmsModule → MtDomainsModule` would close the loop MtDomainsModule → MtActivatorModule → MtReconcileModule →
 * MtVmsModule. The seam is limited to this one token. The adapter is stateless: it forwards to the `MtDomainsService` instance
 * `MtDomainsModule` provides (imported, never re-provided), so the create and the Domains screen run the same service.
 * Imported once, in app.module.ts; test/mt-create-box.e2e-spec.ts proves the token resolves in the booted app.
 */
@Global()
@Module({
  imports: [MtDomainsModule],
  providers: [
    {
      provide: BOX_ADDRESS_PORT,
      inject: [MtDomainsService],
      useFactory: (domains: MtDomainsService): BoxAddressPort => ({
        ensure: (ctx, domainId, sub, boxAzureId) => domains.ensureBoxAddress(ctx, domainId, sub, boxAzureId),
        release: (ctx, boxAzureId) => domains.releaseBoxAddresses(ctx, boxAzureId),
      }),
    },
  ],
  exports: [BOX_ADDRESS_PORT],
})
export class MtBoxAddressModule {}
