import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import type { Document } from 'mongodb';
import { MongoService } from '../../mongo/mongo.service';
import { OrgStore } from '../org-store';
import type { OrgContext } from '../org.service';
import { sshFingerprint } from './ssh-fingerprint';
import { SshPossessionService } from './ssh-possession.service';
// VALUE imports via the relative contract file (repo convention — see mt-vms.controller.ts note).
import { sshKeyLabelError, type SavedSshKeyV1, type SshKeyListV1, type SshKeyScopeV1 } from '../../../../contracts/src/m13-ssh-keys';
import { sshPublicKeyError } from '../../../../contracts/src/m12-create-box';

/** Personal keys live in a GLOBAL registry keyed by userId (span a user's orgs). Org keys live in the per-org
 *  tenant collection `o_<org>_ssh_keys`. Both hold NON-secret public keys only. */
interface SshKeyDoc extends Document {
  _id: string;
  scope: SshKeyScopeV1;
  ownerId?: string; // set for personal (scope 'user') registry rows
  orgId?: string; // stamped on ORG (tenant) rows by TenantRepo.stamp — the integrity invariant (codex)
  label: string;
  publicKey: string;
  fingerprint: string;
  createdAt: Date;
  /** W2 possession verification stamp (advisory) — written only by SshPossessionService's transaction. */
  verification?: { verifiedAt: Date; verifiedBy: { userId: string; displayNameSnapshot: string } };
}

const PERSONAL_REGISTRY = 'user_ssh_keys';
const toSaved = (d: SshKeyDoc): SavedSshKeyV1 => ({
  v: 1, id: d._id, scope: d.scope, label: d.label, publicKey: d.publicKey, fingerprint: d.fingerprint, createdAt: d.createdAt.toISOString(),
  ...(d.verification
    ? { verification: { verifiedAt: d.verification.verifiedAt.toISOString(), verifiedBy: d.verification.verifiedBy } }
    : {}),
});
const newId = () => 'k' + randomBytes(12).toString('hex');

@Injectable()
export class MtSshKeysService {
  constructor(
    private readonly mongo: MongoService,
    private readonly orgStore: OrgStore,
    private readonly possession: SshPossessionService,
  ) {}

  private personal() {
    return this.mongo.registryCollection<SshKeyDoc>(PERSONAL_REGISTRY);
  }
  private orgKeys(ctx: OrgContext) {
    return this.orgStore.for(ctx.orgId).collection<SshKeyDoc>('ssh_keys');
  }
  private canManageOrg(ctx: OrgContext): boolean {
    return ctx.role === 'org-admin';
  }

  /** The picker's two groups for the active org + current user. */
  async list(ctx: OrgContext): Promise<SshKeyListV1> {
    const [personal, org] = await Promise.all([
      this.personal().find({ scope: 'user', ownerId: ctx.userId }).sort({ createdAt: 1 }).toArray(),
      this.orgKeys(ctx).find({ scope: 'org' }).sort({ createdAt: 1 }).toArray(),
    ]);
    return { v: 1, personal: personal.map(toSaved), org: org.map(toSaved), canManageOrg: this.canManageOrg(ctx) };
  }

  /**
   * Save a key. Validates the SHARED §4.8 grammar + label; stamps the OpenSSH fingerprint; dedupes by fingerprint
   * within the scope (re-saving the same key returns the existing row, never a duplicate). ORG scope requires
   * org-admin (fail closed). Personal keys are owned by the current user only.
   */
  async save(ctx: OrgContext, input: { scope: SshKeyScopeV1; label: string; publicKey: string }): Promise<SavedSshKeyV1> {
    const keyErr = sshPublicKeyError(input.publicKey);
    if (keyErr) throw new BadRequestException(keyErr);
    const labelErr = sshKeyLabelError(input.label);
    if (labelErr) throw new BadRequestException(labelErr);
    if (input.scope !== 'user' && input.scope !== 'org') throw new BadRequestException('scope must be user or org');
    if (input.scope === 'org' && !this.canManageOrg(ctx)) {
      throw new ForbiddenException('only an org-admin may save a shared org key');
    }
    const publicKey = input.publicKey.trim();
    const fingerprint = sshFingerprint(publicKey);
    const label = input.label.trim();

    if (input.scope === 'user') {
      const existing = await this.personal().findOne({ scope: 'user', ownerId: ctx.userId, fingerprint });
      if (existing) return toSaved(existing);
      const doc: SshKeyDoc = { _id: newId(), scope: 'user', ownerId: ctx.userId, label, publicKey, fingerprint, createdAt: new Date() };
      try {
        await this.personal().insertOne(doc);
      } catch (e) {
        // concurrent double-POST lost the unique-index race → return the row that won (codex: authoritative dedupe)
        if ((e as { code?: number }).code !== 11000) throw e;
        const won = await this.personal().findOne({ scope: 'user', ownerId: ctx.userId, fingerprint });
        if (won) return toSaved(won);
        throw e;
      }
      return toSaved(doc);
    }
    const repo = this.orgStore.for(ctx.orgId);
    const existing = await repo.collection<SshKeyDoc>('ssh_keys').findOne({ scope: 'org', fingerprint });
    if (existing) return toSaved(existing);
    // STAMP the owning org (tenant integrity invariant — checkIntegrity asserts doc.orgId === the collection's org).
    const doc = repo.stamp<SshKeyDoc>({ _id: newId(), scope: 'org', label, publicKey, fingerprint, createdAt: new Date() });
    try {
      await repo.collection<SshKeyDoc>('ssh_keys').insertOne(doc);
    } catch (e) {
      if ((e as { code?: number }).code !== 11000) throw e;
      const won = await repo.collection<SshKeyDoc>('ssh_keys').findOne({ scope: 'org', fingerprint });
      if (won) return toSaved(won);
      throw e;
    }
    return toSaved(doc);
  }

  /**
   * Delete a saved key. Personal: only the owner. Org: org-admin only. 404 when not found in the caller's scope.
   * W2 (design rev 6): the delete is a TRANSACTIONAL CASCADE — key row + its outstanding possession challenges +
   * its slot doc (an unconditional same-_id write serializes against a concurrent challenge issuance).
   */
  async remove(ctx: OrgContext, scope: SshKeyScopeV1, id: string): Promise<void> {
    if (scope !== 'user' && scope !== 'org') throw new BadRequestException('scope must be user or org');
    if (scope === 'org' && !this.canManageOrg(ctx)) {
      throw new ForbiddenException('only an org-admin may delete a shared org key');
    }
    const deleted = await this.possession.deleteKeyCascade(ctx, scope, id);
    if (!deleted) throw new NotFoundException('key not found');
  }
}
