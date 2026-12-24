import { ConflictException, Injectable } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import * as argon2 from 'argon2';
import { UserStore } from '../users/user-store.service';

export interface AuthedUser {
  id: string;
  username: string;
  role: string;
}

// A REAL argon2id hash (lazily computed once, cached) — verified against on an UNKNOWN username so the "no such
// user" path runs the same argon2.verify work as a real user, with no fast-path timing oracle (codex).
let dummyHashPromise: Promise<string> | undefined;
const dummyHash = (): Promise<string> => (dummyHashPromise ??= argon2.hash('no-such-user-' + randomBytes(16).toString('hex'), { type: argon2.argon2id }));

@Injectable()
export class AuthService {
  constructor(private readonly users: UserStore) {} // MongoDB-backed (Postgres→Mongo cut-over)

  /**
   * Verify credentials. Returns the user on success, null otherwise.
   * On unknown username we still spend ~hash time to avoid a timing oracle
   * that distinguishes "no such user" from "wrong password".
   */
  async validate(username: string, password: string): Promise<AuthedUser | null> {
    const user = await this.users.findByUsername(username);
    if (!user) {
      await argon2.verify(await dummyHash(), password).catch(() => undefined); // same verify path as a real user (no timing oracle)
      return null;
    }
    let ok = false;
    try {
      ok = await argon2.verify(user.passwordHash, password);
    } catch {
      ok = false;
    }
    if (!ok) return null;
    return { id: user._id, username: user.username, role: user.role };
  }

  /**
   * Self-serve registration at the LEAST-privileged role (never admin — §5 fail-safe). IDEMPOTENT / RESUMABLE
   * (codex): the user and their first org are separate writes, so a retry with the SAME credentials RESUMES
   * rather than 409s — the caller then idempotently ensures the first org. A retry with a DIFFERENT password
   * means the name is genuinely taken → 409. This makes a half-completed onboarding recoverable, not an orphan.
   */
  async register(username: string, password: string): Promise<AuthedUser> {
    const existing = await this.users.findByUsername(username);
    if (existing) {
      const ok = await argon2.verify(existing.passwordHash, password).catch(() => false);
      if (!ok) throw new ConflictException('username is already taken'); // not the original registrant
      return { id: existing._id, username: existing.username, role: existing.role }; // resume — caller ensures the org
    }
    const passwordHash = await AuthService.hash(password);
    const created = await this.users.create({ username, passwordHash, role: 'operator' });
    if (!created) throw new ConflictException('username is already taken'); // concurrent race (unique index)
    return { id: created._id, username: created.username, role: created.role };
  }

  static hash(password: string): Promise<string> {
    return argon2.hash(password, { type: argon2.argon2id });
  }
}
