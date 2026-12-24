import { Body, Controller, Delete, Get, Param, Post, Query, UseGuards } from '@nestjs/common';
import { IsIn, IsString, MaxLength, MinLength } from 'class-validator';
import { OrgContextGuard } from '../org-context.guard';
import { CurrentOrg } from '../current-org.decorator';
import type { OrgContext } from '../org.service';
import { MtSshKeysService } from './mt-ssh-keys.service';
import { SshPossessionService } from './ssh-possession.service';
import {
  SSH_KEY_LABEL_MAX, SSH_KEY_SCOPES, SSH_SIGNATURE_MAX_LEN,
  type SavedSshKeyV1, type SshKeyListV1, type SshKeyScopeV1, type SshVerifyChallengeV1,
} from '../../../../contracts/src/m13-ssh-keys';

class SaveSshKeyDto {
  @IsIn(SSH_KEY_SCOPES as readonly string[], { message: 'scope must be user or org' }) scope!: SshKeyScopeV1;
  @IsString() @MinLength(1) @MaxLength(SSH_KEY_LABEL_MAX + 20) label!: string; // fine bound; sshKeyLabelError re-checks
  @IsString() @MinLength(1) @MaxLength(4096) publicKey!: string;
}

class VerifySshKeyDto {
  @IsString() @MinLength(1) @MaxLength(64) challengeId!: string;
  // body cap (design rev 5): the 16 KiB armored block + small JSON overhead; the service re-checks precisely.
  @IsString() @MinLength(1) @MaxLength(SSH_SIGNATURE_MAX_LEN + 1024) signature!: string;
}

/**
 * Saved SSH keys (M13, owner GATE-B 2026-07-10). Auth + active-org required (personal keys are still resolved in
 * the org-authenticated session; org keys are per-org). Org-scope WRITES are org-admin-gated INSIDE the service
 * (not @OrgRoles here) because a NON-admin may still create/list/delete their OWN personal keys on these routes.
 */
@Controller('mt/ssh-keys')
@UseGuards(OrgContextGuard)
export class MtSshKeysController {
  constructor(
    private readonly svc: MtSshKeysService,
    private readonly possession: SshPossessionService,
  ) {}

  @Get()
  list(@CurrentOrg() ctx: OrgContext): Promise<SshKeyListV1> {
    return this.svc.list(ctx);
  }

  @Post()
  save(@CurrentOrg() ctx: OrgContext, @Body() dto: SaveSshKeyDto): Promise<SavedSshKeyV1> {
    return this.svc.save(ctx, dto);
  }

  @Delete(':id')
  async remove(
    @CurrentOrg() ctx: OrgContext,
    @Param('id') id: string,
    @Query('scope') scope: string,
  ): Promise<{ ok: true }> {
    await this.svc.remove(ctx, (scope === 'org' ? 'org' : 'user') as SshKeyScopeV1, id);
    return { ok: true };
  }

  // ---- W2 possession verification (design 2026-07-19 rev 6). AuthZ inside the service:
  // personal → owner; org → org-admin for issue/complete/clear. Advisory — never a gate. ----

  @Post(':id/verify-challenge')
  issueChallenge(
    @CurrentOrg() ctx: OrgContext,
    @Param('id') id: string,
    @Query('scope') scope: string,
  ): Promise<SshVerifyChallengeV1> {
    return this.possession.issueChallenge(ctx, (scope === 'org' ? 'org' : 'user') as SshKeyScopeV1, id);
  }

  @Post(':id/verify')
  verify(
    @CurrentOrg() ctx: OrgContext,
    @Param('id') id: string,
    @Query('scope') scope: string,
    @Body() dto: VerifySshKeyDto,
  ): Promise<SavedSshKeyV1> {
    return this.possession.verify(ctx, (scope === 'org' ? 'org' : 'user') as SshKeyScopeV1, id, dto);
  }

  @Delete(':id/verification')
  clearVerification(
    @CurrentOrg() ctx: OrgContext,
    @Param('id') id: string,
    @Query('scope') scope: string,
  ): Promise<SavedSshKeyV1> {
    return this.possession.clearVerification(ctx, (scope === 'org' ? 'org' : 'user') as SshKeyScopeV1, id);
  }
}
