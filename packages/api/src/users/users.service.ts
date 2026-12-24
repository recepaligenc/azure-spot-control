import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { MongoService } from '../mongo/mongo.service';
import { UserStore } from './user-store.service';
import { isRole } from '../auth/roles.constant';

export interface SafeUser {
  id: string;
  username: string;
  role: string;
  lastActive: string | null; // not tracked yet → null (honest)
}

/**
 * Platform user administration (the admin Users page), MongoDB-backed. Preserves the last-admin invariant
 * (§5: never demote/remove the final admin) ATOMICALLY: the count→write runs in a transaction serialized by a
 * shared lock doc (guarded()), so two concurrent demotes/removes can't race to zero admins. Role-change/removal
 * is audited to the `platform_audit` registry collection.
 */
@Injectable()
export class UsersService {
  constructor(
    private readonly users: UserStore,
    private readonly mongo: MongoService,
  ) {}

  async list(): Promise<SafeUser[]> {
    return (await this.users.list()).map((u) => ({ id: u.id, username: u.username, role: u.role, lastActive: null }));
  }

  async setRole(id: string, role: string, actor: string): Promise<SafeUser> {
    if (!isRole(role)) throw new BadRequestException('Unknown role');
    const username = await this.guarded(async (session) => {
      const target = await this.users.findById(id, session);
      if (!target) throw new NotFoundException('User not found');
      if (target.role === 'admin' && role !== 'admin' && (await this.users.countByRole('admin', session)) <= 1) {
        throw new ConflictException('Cannot demote the last admin'); // §5 invariant
      }
      await this.users.setRole(id, role, session);
      await this.audit(actor, 'user-role', `${target.username} → ${role}`, session);
      return target.username;
    });
    return { id, username, role, lastActive: null };
  }

  async remove(id: string, actor: string): Promise<void> {
    await this.guarded(async (session) => {
      const target = await this.users.findById(id, session);
      if (!target) throw new NotFoundException('User not found');
      if (target.role === 'admin' && (await this.users.countByRole('admin', session)) <= 1) {
        throw new ConflictException('Cannot remove the last admin'); // §5 invariant
      }
      await this.users.remove(id, session);
      await this.audit(actor, 'user-remove', target.username, session);
    });
  }

  /**
   * Run an admin-mutation inside a transaction SERIALIZED by a shared lock doc ($inc → write conflict → retry),
   * so the last-admin count→write can't race two concurrent demotes/removes to a zero-admin state (codex).
   */
  private guarded<T>(fn: (session: import('mongodb').ClientSession) => Promise<T>): Promise<T> {
    return this.mongo.withTransaction(async (session) => {
      await this.mongo.registryCollection<{ _id: string; seq: number }>('platform_locks').updateOne({ _id: 'admin-guard' }, { $inc: { seq: 1 } }, { upsert: true, session });
      return fn(session);
    });
  }

  private async audit(actor: string, action: string, detail: string, session: import('mongodb').ClientSession): Promise<void> {
    await this.mongo.registryCollection('platform_audit').insertOne({ actor, action, detail, at: new Date() } as never, { session });
  }
}
