import { AdminSeeder } from './admin-seeder.service';
import { AuthService } from './auth.service';

function seederWith(userCount: number, connected = true) {
  const users = {
    count: jest.fn().mockResolvedValue(userCount),
    // MUST mirror the REAL UserStore.create return — a raw UserDoc with `_id` (NOT a SafeUser `id`). Using `id`
    // here is what masked the userId:null bug: the seeder reads `user._id`, so the mock must expose `_id`.
    create: jest.fn().mockResolvedValue({ _id: 'admin-uid', username: 'admin', passwordHash: 'h', role: 'admin', createdAt: new Date() }),
  };
  const mongo = { isConnected: () => connected };
  const orgs = { ensureFirstOrg: jest.fn().mockResolvedValue(undefined) };
  return { seeder: new AdminSeeder(users as never, mongo as never, orgs as never), users, orgs };
}

describe('AdminSeeder', () => {
  const saved = { hash: process.env.ADMIN_PASSWORD_HASH, pw: process.env.ADMIN_PASSWORD, user: process.env.ADMIN_USERNAME };
  let validHash: string;

  beforeAll(async () => {
    validHash = await AuthService.hash('whatever');
  });
  afterEach(() => {
    process.env.ADMIN_PASSWORD_HASH = saved.hash;
    process.env.ADMIN_PASSWORD = saved.pw;
    process.env.ADMIN_USERNAME = saved.user;
    jest.restoreAllMocks();
  });
  function clearEnv() {
    delete process.env.ADMIN_PASSWORD_HASH;
    delete process.env.ADMIN_PASSWORD;
    process.env.ADMIN_USERNAME = 'admin';
  }

  it('does nothing when Mongo is not connected (no user store)', async () => {
    clearEnv();
    process.env.ADMIN_PASSWORD = 'x';
    const { seeder, users } = seederWith(0, false);
    await seeder.onApplicationBootstrap();
    expect(users.create).not.toHaveBeenCalled();
  });

  it('does nothing when a user already exists', async () => {
    clearEnv();
    process.env.ADMIN_PASSWORD = 'x';
    const { seeder, users } = seederWith(1);
    await seeder.onApplicationBootstrap();
    expect(users.create).not.toHaveBeenCalled();
  });

  it('uses ADMIN_PASSWORD_HASH directly without re-hashing', async () => {
    clearEnv();
    process.env.ADMIN_PASSWORD_HASH = validHash;
    const hashSpy = jest.spyOn(AuthService, 'hash');
    const { seeder, users } = seederWith(0);
    await seeder.onApplicationBootstrap();
    expect(hashSpy).not.toHaveBeenCalled();
    expect(users.create).toHaveBeenCalledWith(expect.objectContaining({ passwordHash: validHash, role: 'admin' }));
  });

  it('refuses a non-argon2 ADMIN_PASSWORD_HASH (no user created)', async () => {
    clearEnv();
    process.env.ADMIN_PASSWORD_HASH = 'not-a-real-hash';
    const { seeder, users } = seederWith(0);
    await seeder.onApplicationBootstrap();
    expect(users.create).not.toHaveBeenCalled();
  });

  it('hashes a plaintext ADMIN_PASSWORD when no preset hash', async () => {
    clearEnv();
    process.env.ADMIN_PASSWORD = 'plaintext-pw';
    const hashSpy = jest.spyOn(AuthService, 'hash');
    const { seeder, users } = seederWith(0);
    await seeder.onApplicationBootstrap();
    expect(hashSpy).toHaveBeenCalledWith('plaintext-pw');
    expect(users.create).toHaveBeenCalled();
  });

  it('provisions the first admin a workspace (org-admin) after seeding — the multi-tenant bootstrap', async () => {
    clearEnv();
    process.env.ADMIN_PASSWORD = 'x';
    const { seeder, orgs } = seederWith(0);
    await seeder.onApplicationBootstrap();
    // mirrors registration's ensureFirstOrg(user.id, "<name>'s workspace") — without it the first admin is orphaned
    expect(orgs.ensureFirstOrg).toHaveBeenCalledWith('admin-uid', expect.stringContaining('workspace'));
  });

  it('does NOT provision a workspace when no admin is created (Mongo off / user exists / no password)', async () => {
    clearEnv(); // no password → no create
    const { seeder, users, orgs } = seederWith(0);
    await seeder.onApplicationBootstrap();
    expect(users.create).not.toHaveBeenCalled();
    expect(orgs.ensureFirstOrg).not.toHaveBeenCalled();
  });

  it('a workspace-provision failure does NOT crash boot (admin already seeded; best-effort)', async () => {
    clearEnv();
    process.env.ADMIN_PASSWORD = 'x';
    const { seeder, users, orgs } = seederWith(0);
    orgs.ensureFirstOrg.mockRejectedValueOnce(new Error('mongo hiccup'));
    await expect(seeder.onApplicationBootstrap()).resolves.toBeUndefined(); // swallowed, logged
    expect(users.create).toHaveBeenCalled();
  });

  it('does nothing when neither hash nor password is set', async () => {
    clearEnv();
    const { seeder, users } = seederWith(0);
    await seeder.onApplicationBootstrap();
    expect(users.create).not.toHaveBeenCalled();
  });
});
