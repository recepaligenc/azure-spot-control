import { Injectable } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import type { ClientSession, Document } from 'mongodb';
import { MongoService } from '../mongo/mongo.service';

/**
 * Platform users in MongoDB (the auth keystone of the Postgres→Mongo cut-over). Users are a GLOBAL registry
 * collection (`users`, NOT tenant data) — the same store the org memberships reference by `_id`. Replaces the
 * Prisma `User` model. `username` is unique (enforced by the registry index, reconcileRegistryIndexes).
 */
export interface UserDoc extends Document {
  _id: string;
  username: string;
  passwordHash: string;
  role: string; // platform role: 'admin' | 'operator' (least-privileged default), distinct from org roles
  createdAt: Date;
}

export interface SafeUser {
  id: string;
  username: string;
  role: string;
  createdAt: Date;
}
const toSafe = (u: UserDoc): SafeUser => ({ id: u._id, username: u.username, role: u.role, createdAt: u.createdAt });

@Injectable()
export class UserStore {
  constructor(private readonly mongo: MongoService) {}

  private col() {
    return this.mongo.registryCollection<UserDoc>('users');
  }

  async findByUsername(username: string): Promise<UserDoc | null> {
    return this.col().findOne({ username });
  }
  async findById(id: string, session?: ClientSession): Promise<UserDoc | null> {
    return this.col().findOne({ _id: id }, { session });
  }
  /**
   * Usernames for a set of user ids, in ONE query — for surfaces that name who did something (the activity feed).
   * Projects the username alone: nothing that reads a name should ever hold a password hash. An id with no user
   * (a removed account, or an actor that was never a user such as `system:reconcile`) is simply absent from the map.
   */
  async usernamesByIds(ids: readonly string[]): Promise<Map<string, string>> {
    const distinct = [...new Set(ids)];
    if (distinct.length === 0) return new Map();
    const rows = await this.col().find({ _id: { $in: distinct } } as never, { projection: { username: 1 } }).toArray();
    return new Map(rows.map((r) => [r._id, r.username]));
  }
  async count(): Promise<number> {
    return this.col().countDocuments({});
  }
  async countByRole(role: string, session?: ClientSession): Promise<number> {
    return this.col().countDocuments({ role }, { session });
  }
  async list(): Promise<SafeUser[]> {
    return (await this.col().find({}).sort({ createdAt: 1 }).toArray()).map(toSafe);
  }

  /**
   * Create a user (least-privileged role floor unless explicitly elevated — §5). Returns null if the username is
   * already taken (the unique index makes this race-safe — a concurrent create throws E11000 → null).
   */
  async create(input: { username: string; passwordHash: string; role?: string }): Promise<UserDoc | null> {
    const doc: UserDoc = { _id: 'u' + randomBytes(12).toString('hex'), username: input.username, passwordHash: input.passwordHash, role: input.role ?? 'operator', createdAt: new Date() };
    try {
      await this.col().insertOne(doc as never);
      return doc;
    } catch (err) {
      if ((err as { code?: number }).code === 11000) return null; // duplicate username
      throw err;
    }
  }

  async setRole(id: string, role: string, session?: ClientSession): Promise<boolean> {
    return (await this.col().updateOne({ _id: id }, { $set: { role } }, { session })).matchedCount === 1;
  }
  async remove(id: string, session?: ClientSession): Promise<boolean> {
    return (await this.col().deleteOne({ _id: id }, { session })).deletedCount === 1;
  }
}
