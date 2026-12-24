/**
 * Unit tests for WorkerHeartbeatRepo.
 *
 * Tests all four methods: upsert, get (found + not-found), getAll, delete.
 * Uses a mock GlobalRegistryProvider to avoid database dependencies.
 */
import { WorkerHeartbeatRepo, type WorkerHeartbeatDoc } from './worker-heartbeat.repo';

/** Creates a mock GlobalRegistryProvider with a configurable collection. */
function makeMockProvider(coll: {
  updateOne?: jest.Mock;
  findOne?: jest.Mock;
  find?: jest.Mock;
  deleteOne?: jest.Mock;
}) {
  return {
    registryCollection: jest.fn(() => coll),
  } as unknown as { registryCollection: jest.Mock };
}

describe('WorkerHeartbeatRepo', () => {
  const orgId = 'org-123';
  const now = '2026-10-15T10:00:00.000Z';

  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date(now));
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  describe('upsert', () => {
    it('creates a new heartbeat document with upsert', async () => {
      const updateOne = jest.fn().mockResolvedValue({ matchedCount: 0, upsertedCount: 1 });
      const provider = makeMockProvider({ updateOne });
      const repo = new WorkerHeartbeatRepo(provider as never);

      await repo.upsert(orgId, {
        lastRunAt: now,
        lastSuccessAt: now,
        consecutiveFailures: 0,
      });

      expect(updateOne).toHaveBeenCalledTimes(1);
      const [filter, update, opts] = updateOne.mock.calls[0];
      expect(filter).toEqual({ _id: orgId });
      expect(update.$set).toMatchObject({
        orgId,
        lastRunAt: now,
        lastSuccessAt: now,
        consecutiveFailures: 0,
        updatedAt: now,
      });
      expect(opts).toEqual({ upsert: true });
    });

    it('updates an existing heartbeat document', async () => {
      const updateOne = jest.fn().mockResolvedValue({ matchedCount: 1, modifiedCount: 1 });
      const provider = makeMockProvider({ updateOne });
      const repo = new WorkerHeartbeatRepo(provider as never);

      await repo.upsert(orgId, {
        lastRunAt: now,
        lastSuccessAt: null,
        consecutiveFailures: 3,
      });

      expect(updateOne).toHaveBeenCalledTimes(1);
      const [filter, update] = updateOne.mock.calls[0];
      expect(filter).toEqual({ _id: orgId });
      expect(update.$set).toMatchObject({
        orgId,
        lastRunAt: now,
        lastSuccessAt: null,
        consecutiveFailures: 3,
        updatedAt: now,
      });
    });

    it('sets updatedAt to the current time', async () => {
      const updateOne = jest.fn().mockResolvedValue({ matchedCount: 1 });
      const provider = makeMockProvider({ updateOne });
      const repo = new WorkerHeartbeatRepo(provider as never);

      const laterTime = '2026-10-15T12:30:00.000Z';
      jest.setSystemTime(new Date(laterTime));

      await repo.upsert(orgId, {
        lastRunAt: now,
        lastSuccessAt: now,
        consecutiveFailures: 0,
      });

      const [, update] = updateOne.mock.calls[0];
      expect(update.$set.updatedAt).toBe(laterTime);
    });
  });

  describe('get', () => {
    it('returns the heartbeat document when found', async () => {
      const doc: WorkerHeartbeatDoc = {
        _id: orgId,
        orgId,
        lastRunAt: now,
        lastSuccessAt: now,
        consecutiveFailures: 0,
        updatedAt: now,
      };
      const findOne = jest.fn().mockResolvedValue(doc);
      const provider = makeMockProvider({ findOne });
      const repo = new WorkerHeartbeatRepo(provider as never);

      const result = await repo.get(orgId);

      expect(findOne).toHaveBeenCalledWith({ _id: orgId });
      expect(result).toEqual(doc);
    });

    it('returns null when the heartbeat is not found', async () => {
      const findOne = jest.fn().mockResolvedValue(null);
      const provider = makeMockProvider({ findOne });
      const repo = new WorkerHeartbeatRepo(provider as never);

      const result = await repo.get('nonexistent-org');

      expect(findOne).toHaveBeenCalledWith({ _id: 'nonexistent-org' });
      expect(result).toBeNull();
    });
  });

  describe('getAll', () => {
    it('returns all heartbeat documents', async () => {
      const docs: WorkerHeartbeatDoc[] = [
        {
          _id: 'org-1',
          orgId: 'org-1',
          lastRunAt: now,
          lastSuccessAt: now,
          consecutiveFailures: 0,
          updatedAt: now,
        },
        {
          _id: 'org-2',
          orgId: 'org-2',
          lastRunAt: now,
          lastSuccessAt: null,
          consecutiveFailures: 2,
          updatedAt: now,
        },
      ];
      const find = jest.fn().mockReturnValue({
        toArray: jest.fn().mockResolvedValue(docs),
      });
      const provider = makeMockProvider({ find });
      const repo = new WorkerHeartbeatRepo(provider as never);

      const result = await repo.getAll();

      expect(find).toHaveBeenCalledWith({});
      expect(result).toEqual(docs);
      expect(result).toHaveLength(2);
    });

    it('returns an empty array when no heartbeats exist', async () => {
      const find = jest.fn().mockReturnValue({
        toArray: jest.fn().mockResolvedValue([]),
      });
      const provider = makeMockProvider({ find });
      const repo = new WorkerHeartbeatRepo(provider as never);

      const result = await repo.getAll();

      expect(result).toEqual([]);
    });
  });

  describe('delete', () => {
    it('returns true when a document was deleted', async () => {
      const deleteOne = jest.fn().mockResolvedValue({ deletedCount: 1 });
      const provider = makeMockProvider({ deleteOne });
      const repo = new WorkerHeartbeatRepo(provider as never);

      const result = await repo.delete(orgId);

      expect(deleteOne).toHaveBeenCalledWith({ _id: orgId });
      expect(result).toBe(true);
    });

    it('returns false when no document was deleted (not found)', async () => {
      const deleteOne = jest.fn().mockResolvedValue({ deletedCount: 0 });
      const provider = makeMockProvider({ deleteOne });
      const repo = new WorkerHeartbeatRepo(provider as never);

      const result = await repo.delete('nonexistent-org');

      expect(deleteOne).toHaveBeenCalledWith({ _id: 'nonexistent-org' });
      expect(result).toBe(false);
    });
  });

  describe('error handling', () => {
    it('propagates error when updateOne throws', async () => {
      const updateOne = jest.fn().mockRejectedValue(new Error('connection refused'));
      const provider = makeMockProvider({ updateOne });
      const repo = new WorkerHeartbeatRepo(provider as never);

      await expect(repo.upsert(orgId, {
        lastRunAt: now,
        lastSuccessAt: now,
        consecutiveFailures: 0,
      })).rejects.toThrow('connection refused');

      expect(updateOne).toHaveBeenCalledTimes(1);
    });

    it('propagates error when findOne throws', async () => {
      const findOne = jest.fn().mockRejectedValue(new Error('timeout'));
      const provider = makeMockProvider({ findOne });
      const repo = new WorkerHeartbeatRepo(provider as never);

      await expect(repo.get(orgId)).rejects.toThrow('timeout');

      expect(findOne).toHaveBeenCalledTimes(1);
    });

    it('propagates error when find().toArray() throws', async () => {
      const find = jest.fn().mockReturnValue({
        toArray: jest.fn().mockRejectedValue(new Error('cursor error')),
      });
      const provider = makeMockProvider({ find });
      const repo = new WorkerHeartbeatRepo(provider as never);

      await expect(repo.getAll()).rejects.toThrow('cursor error');

      expect(find).toHaveBeenCalledTimes(1);
    });

    it('propagates error when deleteOne throws', async () => {
      const deleteOne = jest.fn().mockRejectedValue(new Error('write concern failed'));
      const provider = makeMockProvider({ deleteOne });
      const repo = new WorkerHeartbeatRepo(provider as never);

      await expect(repo.delete(orgId)).rejects.toThrow('write concern failed');

      expect(deleteOne).toHaveBeenCalledTimes(1);
    });
  });
});
