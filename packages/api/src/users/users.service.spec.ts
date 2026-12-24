import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { UsersService } from './users.service';

const user = (over: Record<string, unknown> = {}) => ({ _id: 'u1', username: 'ali', role: 'admin', passwordHash: 'h', createdAt: new Date(), ...over });

function harness(opts: { found?: Record<string, unknown> | null; adminCount?: number }) {
  const audit = { insertOne: jest.fn() };
  const users = {
    list: jest.fn().mockResolvedValue([
      { id: 'u1', username: 'ali', role: 'admin', createdAt: new Date() },
      { id: 'u2', username: 'deniz', role: 'operator', createdAt: new Date() },
    ]),
    findById: jest.fn().mockResolvedValue(opts.found === undefined ? user() : opts.found),
    countByRole: jest.fn().mockResolvedValue(opts.adminCount ?? 2),
    setRole: jest.fn().mockResolvedValue(true),
    remove: jest.fn().mockResolvedValue(true),
  };
  const mongo = {
    registryCollection: () => ({ ...audit, updateOne: jest.fn() }),
    withTransaction: (fn: (s: unknown) => unknown) => fn(undefined),
  };
  return { svc: new UsersService(users as never, mongo as never), users, audit };
}

describe('UsersService (Mongo-backed)', () => {
  it('list() returns safe users (no passwordHash)', async () => {
    const { svc } = harness({});
    const list = await svc.list();
    expect(list).toHaveLength(2);
    expect(list[0]).toEqual({ id: 'u1', username: 'ali', role: 'admin', lastActive: null });
    expect(list[0]).not.toHaveProperty('passwordHash');
  });

  it('setRole() updates a role and writes an audit row', async () => {
    const { svc, users, audit } = harness({ found: user({ _id: 'u2', username: 'deniz', role: 'operator' }), adminCount: 2 });
    const r = await svc.setRole('u2', 'finops', 'user:admin');
    expect(r.role).toBe('finops');
    expect(users.setRole).toHaveBeenCalledWith('u2', 'finops', undefined);
    expect(audit.insertOne).toHaveBeenCalledWith(expect.objectContaining({ action: 'user-role', detail: 'deniz → finops' }), expect.anything());
  });

  it('setRole() rejects an unknown role → BadRequest, no write', async () => {
    const { svc, users } = harness({ found: user() });
    await expect(svc.setRole('u1', 'superuser', 'user:admin')).rejects.toBeInstanceOf(BadRequestException);
    expect(users.setRole).not.toHaveBeenCalled();
  });

  it('setRole() refuses to demote the LAST admin → Conflict (409), no write', async () => {
    const { svc, users, audit } = harness({ found: user({ role: 'admin' }), adminCount: 1 });
    await expect(svc.setRole('u1', 'operator', 'user:admin')).rejects.toBeInstanceOf(ConflictException);
    expect(users.setRole).not.toHaveBeenCalled();
    expect(audit.insertOne).not.toHaveBeenCalled();
  });

  it('setRole() allows demoting an admin when another admin remains', async () => {
    const { svc } = harness({ found: user({ role: 'admin' }), adminCount: 2 });
    expect((await svc.setRole('u1', 'operator', 'user:admin')).role).toBe('operator');
  });

  it('setRole() on an unknown user → NotFound', async () => {
    const { svc } = harness({ found: null });
    await expect(svc.setRole('nope', 'operator', 'user:admin')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('remove() refuses to remove the LAST admin → Conflict (409), no delete', async () => {
    const { svc, users } = harness({ found: user({ role: 'admin' }), adminCount: 1 });
    await expect(svc.remove('u1', 'user:admin')).rejects.toBeInstanceOf(ConflictException);
    expect(users.remove).not.toHaveBeenCalled();
  });

  it('remove() deletes a non-last user and audits', async () => {
    const { svc, users, audit } = harness({ found: user({ _id: 'u2', username: 'deniz', role: 'operator' }), adminCount: 2 });
    await svc.remove('u2', 'user:admin');
    expect(users.remove).toHaveBeenCalledWith('u2', undefined);
    expect(audit.insertOne).toHaveBeenCalledWith(expect.objectContaining({ action: 'user-remove', detail: 'deniz' }), expect.anything());
  });

  it('remove() on an unknown user → NotFound', async () => {
    const { svc } = harness({ found: null });
    await expect(svc.remove('nope', 'user:admin')).rejects.toBeInstanceOf(NotFoundException);
  });
});
