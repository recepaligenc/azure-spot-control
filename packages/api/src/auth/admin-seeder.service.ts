import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { MongoService } from '../mongo/mongo.service';
import { UserStore } from '../users/user-store.service';
import { AuthService } from './auth.service';
import { OrgService } from '../org/org.service';

/**
 * On first boot (no users yet), seed the admin from ADMIN_USERNAME/ADMIN_PASSWORD.
 * After that the env password is ignored — the hash lives in MongoDB.
 */
@Injectable()
export class AdminSeeder implements OnApplicationBootstrap {
  private readonly logger = new Logger(AdminSeeder.name);

  constructor(
    private readonly users: UserStore,
    private readonly mongo: MongoService,
    private readonly orgs: OrgService,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    if (!this.mongo.isConnected()) return; // Mongo is the user store now — nothing to seed without it
    const count = await this.users.count();
    if (count > 0) return;

    const username = process.env.ADMIN_USERNAME ?? 'admin';

    // Prefer a pre-computed argon2 hash (no plaintext in env); fall back to
    // hashing a one-time plaintext ADMIN_PASSWORD.
    const presetHash = process.env.ADMIN_PASSWORD_HASH;
    const password = process.env.ADMIN_PASSWORD;

    let passwordHash: string;
    if (presetHash) {
      if (!presetHash.startsWith('$argon2')) {
        this.logger.error('ADMIN_PASSWORD_HASH is not a valid argon2 hash — skipping admin seed.');
        return;
      }
      passwordHash = presetHash;
    } else if (password) {
      passwordHash = await AuthService.hash(password);
    } else {
      this.logger.warn(
        'No users exist and neither ADMIN_PASSWORD_HASH nor ADMIN_PASSWORD is set — ' +
          'set one once to seed the admin account.',
      );
      return;
    }

    const user = await this.users.create({ username, passwordHash, role: 'admin' });
    this.logger.log(`Seeded admin user "${username}".`);

    // Give the first admin a workspace so the multi-tenant SaaS shell renders. Without this the seeded admin — the
    // FIRST user — lands on "No organization" with NO self-serve path out (the empty-state says "ask an org admin to
    // invite you", but there is no other admin). Mirrors registration's ensureFirstOrg (auth.controller). Idempotent
    // + best-effort: a Mongo hiccup here must not crash boot (the admin user is already seeded; re-run provisions it).
    if (user) {
      try {
        // NB: UserStore.create returns the raw UserDoc (`_id`), not a SafeUser (`id`) — using `user.id` here silently
        // passes `undefined`, which lands as a membership with userId:null (the org is created but nobody owns it).
        await this.orgs.ensureFirstOrg(user._id, `${username}'s workspace`);
        this.logger.log(`Provisioned "${username}"'s first workspace (org-admin).`);
      } catch (err) {
        this.logger.error(`Failed to provision "${username}"'s first workspace: ${(err as Error).message}`);
      }
    }
  }
}
