import type { INestApplication } from '@nestjs/common';
import { UserStore } from '../src/users/user-store.service';

/**
 * Seed (idempotent) a platform user into MongoDB for e2e — the Postgres→Mongo cut-over replacement for the old
 * `prisma.user.upsert`. Takes an already-hashed password (matching the existing `passwordHash` test locals).
 * Returns the user id. Requires Mongo connected (auth is Mongo-backed now).
 */
export async function seedUser(app: INestApplication, username: string, passwordHash: string, role = 'operator'): Promise<string> {
  const users = app.get(UserStore);
  const existing = await users.findByUsername(username);
  if (existing) {
    if (existing.role !== role) await users.setRole(existing._id, role);
    return existing._id;
  }
  return (await users.create({ username, passwordHash, role }))!._id;
}
