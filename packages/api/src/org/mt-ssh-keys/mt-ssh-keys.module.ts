import { Module } from '@nestjs/common';
import { OrgModule } from '../org.module';
import { MtSshKeysController } from './mt-ssh-keys.controller';
import { MtSshKeysService } from './mt-ssh-keys.service';
import { SshPossessionService } from './ssh-possession.service';

/** M13 saved SSH keys (owner GATE-B 2026-07-10) + W2 possession verification (design 2026-07-19). OrgModule
 *  provides OrgStore (org keys) + the guards; MongoService (the personal registry + the global challenge/slot
 *  collections) is global. Non-secret public keys only. */
@Module({
  imports: [OrgModule],
  controllers: [MtSshKeysController],
  providers: [MtSshKeysService, SshPossessionService],
  exports: [MtSshKeysService],
})
export class MtSshKeysModule {}
