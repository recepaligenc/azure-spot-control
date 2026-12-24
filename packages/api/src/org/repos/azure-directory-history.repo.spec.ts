import { AzureDirectoryHistoryRepo } from './azure-directory-history.repo';

/**
 * HIST-RACE-01 (2026-10-04): concurrent first-time `forget` upserts race on insert. Observed in the e2e suite as
 * one E11000 out of 110 parallel calls once Microsoft connections began persisting (timing, not logic, changed).
 */
const actor = { orgId: 'org1', userId: 'user1' };
const TENANT = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const duplicate = Object.assign(new Error('E11000 duplicate key error'), { code: 11000 });

function repo(updateOne: jest.Mock) {
  const store = { ensureProvisioned: jest.fn(async () => undefined), for: () => ({ collection: () => ({ updateOne }) }) };
  return new AzureDirectoryHistoryRepo(store as never);
}

describe('remember survives the same race (review N8)', () => {
  it('lets the owner-fenced update decide after a concurrent first insert won', async () => {
    const updateOne = jest.fn().mockRejectedValueOnce(duplicate).mockResolvedValueOnce({ matchedCount: 1 });
    await expect(repo(updateOne).remember(actor, TENANT, 'Contoso', new Date())).resolves.toBe(true);
    expect(updateOne).toHaveBeenCalledTimes(2);
  });

  it('still answers false when the row under this key is not this actor\'s (round 3, O3)', async () => {
    // The insert race resolves to "row exists", but the owner-fenced update does not match a foreign row.
    const updateOne = jest.fn().mockRejectedValueOnce(duplicate).mockResolvedValueOnce({ matchedCount: 0 });
    await expect(repo(updateOne).remember(actor, TENANT, 'Contoso', new Date())).resolves.toBe(false);
  });
});

describe('forget survives the first-insert race', () => {
  it('retries once when a concurrent first upsert won the insert', async () => {
    const updateOne = jest.fn().mockRejectedValueOnce(duplicate).mockResolvedValueOnce({ matchedCount: 1 });
    await expect(repo(updateOne).forget(actor, TENANT)).resolves.toBeUndefined();
    expect(updateOne).toHaveBeenCalledTimes(2);
    expect(updateOne.mock.calls[1][0]).toEqual(updateOne.mock.calls[0][0]); // the SAME owner-fenced write
  });

  it('reports a second duplicate (a row under this key that is not this actor\'s) instead of looping', async () => {
    const updateOne = jest.fn().mockRejectedValue(duplicate);
    await expect(repo(updateOne).forget(actor, TENANT)).rejects.toMatchObject({ code: 11000 });
    expect(updateOne).toHaveBeenCalledTimes(2);
  });

  it('does not retry other failures', async () => {
    const updateOne = jest.fn().mockRejectedValue(Object.assign(new Error('timeout'), { code: 50 }));
    await expect(repo(updateOne).forget(actor, TENANT)).rejects.toMatchObject({ code: 50 });
    expect(updateOne).toHaveBeenCalledTimes(1);
  });
});
