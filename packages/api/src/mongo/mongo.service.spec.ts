import { MongoService } from './mongo.service';
function make() {
  const session = { withTransaction: jest.fn(async (fn: () => Promise<unknown>, _options?: unknown) => fn()), endSession: jest.fn().mockResolvedValue(undefined) };
  const mongo = new MongoService(); (mongo as unknown as { client: { startSession: () => typeof session } }).client = { startSession: () => session };
  return { mongo, session };
}
it('forwards the real driver transaction deadline and returns only the awaited callback result', async () => {
  const { mongo, session } = make(); const work = jest.fn().mockResolvedValue('complete');
  await expect(mongo.withTransaction(work, { timeoutMS: 2000 })).resolves.toBe('complete');
  expect(session.withTransaction).toHaveBeenCalledWith(expect.any(Function), { timeoutMS: 2000 });
  expect(work).toHaveBeenCalledWith(session); expect(session.endSession).toHaveBeenCalledTimes(1);
});
it('existing callers preserve default driver options', async () => {
  const { mongo, session } = make(); await mongo.withTransaction(async () => 1);
  expect(session.withTransaction).toHaveBeenCalledWith(expect.any(Function), undefined);
});
it('deadline failures propagate and always close the session without returning success', async () => {
  const { mongo, session } = make(); session.withTransaction.mockRejectedValueOnce(new Error('driver deadline'));
  await expect(mongo.withTransaction(async () => 'false-success', { timeoutMS: 2000 })).rejects.toThrow('driver deadline');
  expect(session.endSession).toHaveBeenCalledTimes(1);
});
