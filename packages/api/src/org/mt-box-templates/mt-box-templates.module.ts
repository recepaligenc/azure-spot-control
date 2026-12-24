import { LandedCreateClosureController } from './landed-create-closure.controller';
import { LandedCreateClosureService } from './landed-create-closure.service';
import { LandedCreateVerifier, AzureLandedCreateVerifier } from './landed-create-verifier';
import { BillingModule } from '../../billing/billing.module';
import { Module } from '@nestjs/common';
import { AzureModule } from '../../azure/azure.module';
import { MongoModule } from '../../mongo/mongo.module';
import { BoxOperationsModule } from '../mt-vms/box-operations.module';
import { MtAzureCredentialFactory } from '../mt-reconcile/mt-azure-credential.factory';
import { MtSshKeysModule } from '../mt-ssh-keys/mt-ssh-keys.module';
import { OrgModule } from '../org.module';
import { MongoAccountsRepo } from '../repos/accounts.repo';
import { MongoAuditRepo } from '../repos/audit.repo';
import { MongoVmsRepo } from '../repos/vms.repo';
import { AzureBoxStorageReader, AzureKeptDiskReader, BoxStorageReader, KeptDiskReader } from './box-storage.reader';
import { BoxTemplatesRepo } from './box-templates.repo';
import { MtBoxTemplatesController, MtCreateAttemptsController } from './box-templates.controller';
import { BoxTemplatesService } from './box-templates.service';
import { CreateAttemptsService } from './create-attempts.service';
import { CreateEvidenceFactory } from './create-evidence';
import { CreateJourneyService } from './create-journey.service';
import { CreateProgressRecorder } from './create-progress.recorder';
import { CreateTombstonesRepo } from './create-tombstones.repo';
import { KeptDiskHoldsRepo } from './kept-disk-holds.repo';
import { KeptDiskReservation } from './kept-disk-reservation.service';

/**
 * REQ-BOX-TEMPLATE's module (T3; wired by T4: `app.module.ts` imports it and `MtVmsModule` imports AND re-exports it, so the
 * create path, the delete path, the kept-disk service and the reconcile worker (which imports `MtVmsModule`) all resolve the SAME
 * provider instances — a local re-provision would boot fine and see none of the others' state). Every repo here is stateless (each call
 * resolves the caller's org collection through `OrgStore`), so a local `MongoVmsRepo` / `MongoAccountsRepo` / audit repo holds
 * no per-instance state that could diverge from another module's copy. The Azure reads reuse `AzureDeleteOps` from the ONE
 * `BoxOperationsModule` (imported, never re-provided).
 *
 * The two ports (`BoxStorageReader`, `KeptDiskReader`) are bound to their Azure implementations. The recovery `AzureEvidence` and
 * the sweeper's `HoldProbe` come from `CreateEvidenceFactory`, over existing scoped identity reads and durable
 * GET-only operation receipts. Landed completion separately requires fresh original VM/disk identity and attachment
 * proof, or an explicitly audited org-admin attestation with distinct provenance. Neither completion path writes Azure.
 */
@Module({
  imports: [BillingModule, MongoModule, OrgModule, AzureModule, BoxOperationsModule, MtSshKeysModule],
  controllers: [MtBoxTemplatesController, MtCreateAttemptsController, LandedCreateClosureController],
  providers: [
    BoxTemplatesRepo, KeptDiskHoldsRepo, CreateTombstonesRepo, CreateProgressRecorder,
    LandedCreateClosureService, { provide: LandedCreateVerifier, useClass: AzureLandedCreateVerifier },
    KeptDiskReservation, CreateAttemptsService, BoxTemplatesService, CreateEvidenceFactory, CreateJourneyService,
    MongoVmsRepo, MongoAccountsRepo, MongoAuditRepo, MtAzureCredentialFactory,
    { provide: BoxStorageReader, useClass: AzureBoxStorageReader },
    { provide: KeptDiskReader, useClass: AzureKeptDiskReader },
  ],
  exports: [
    BoxTemplatesService, BoxTemplatesRepo, CreateAttemptsService, KeptDiskReservation, CreateProgressRecorder, CreateTombstonesRepo, KeptDiskHoldsRepo,
    CreateEvidenceFactory, CreateJourneyService,
  ],
})
export class MtBoxTemplatesModule {}
