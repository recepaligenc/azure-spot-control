import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { MongoClient } from 'mongodb';
import { createServer, connect, type Server, type Socket } from 'node:net';
import { configureApp } from './app.setup';
import { ApiSessionStore } from './auth/api-session-store.service';
import { CsrfService } from './auth/csrf.service';

/** Real Nest + configureApp + connect-mongo; the database connection alone is local/fake. */
describe('API cookie session store belongs to the application shutdown lifecycle', () => {
  const names = ['NODE_ENV', 'MONGO_URI', 'MONGO_DB', 'SESSION_SECRET'] as const;
  const saved = Object.fromEntries(names.map(name => [name, process.env[name]]));
  let app: INestApplication | undefined;
  let close: jest.Mock<Promise<void>, []>, client: MongoClient;
  let connection: jest.SpyInstance;
  beforeEach(() => {
    Object.assign(process.env, { NODE_ENV: 'test', MONGO_URI: 'mongodb://127.0.0.1:1/test-only-unused', MONGO_DB: 'test-session-lifecycle', SESSION_SECRET: 'session-lifecycle-test-secret-at-least-32-characters' });
    close = jest.fn(async () => undefined);
    client = { db: () => ({ collection: () => ({ createIndex: async () => 'expires_1' }) }), close } as unknown as MongoClient;
    connection = jest.spyOn(MongoClient, 'connect').mockResolvedValue(client);
  });
  afterEach(async () => {
    await app?.close().catch(() => undefined); app = undefined;
    jest.restoreAllMocks();
    for (const name of names) { if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name]; }
  });
  async function boot(configure = true, initialize = true) {
    const module = await Test.createTestingModule({ providers: [CsrfService, ApiSessionStore] }).compile();
    app = module.createNestApplication(); if (configure) configureApp(app); if (initialize) await app.init();
    return app;
  }
  it('closes a real locally owned socket after app.close even when no request used the middleware', async () => {
    let server: Server | undefined, socket: Socket | undefined, peer: Socket | undefined;
    try {
      server = createServer(accepted => { peer = accepted; });
      await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
      const address = server.address(); if (!address || typeof address === 'string') throw new Error('Local TCP fixture did not start');
      socket = connect(address.port, '127.0.0.1');
      await new Promise<void>((resolve, reject) => { socket!.once('connect', resolve); socket!.once('error', reject); });
      close.mockImplementation(async () => { socket!.destroy(); });
      const running = await boot();
      expect(socket.destroyed).toBe(false);
      expect(running.get(ApiSessionStore).getStore()).toBe(running.get(ApiSessionStore).getStore());
      await running.close();
      expect(connection).toHaveBeenCalledTimes(1); expect(close).toHaveBeenCalledTimes(1); expect(socket.destroyed).toBe(true);
    } finally {
      socket?.destroy(); peer?.destroy();
      if (server) await new Promise<void>(resolve => server!.close(() => resolve()));
    }
  });
  it('awaits the actual store close promise and repeated shutdown closes the owned client only once', async () => {
    let release!: () => void, entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; }), wait = new Promise<void>(resolve => { release = resolve; });
    close.mockImplementation(() => { entered(); return wait; });
    const running = await boot(), owner = running.get(ApiSessionStore);
    let completed = false;
    const shutdown = running.close().then(() => { completed = true; });
    try {
      await started; expect(completed).toBe(false);
      expect(owner.onApplicationShutdown()).toBe(owner.onApplicationShutdown());
      expect(() => owner.getStore()).toThrow('shutting down');
    } finally { release(); await shutdown; }
    await owner.onApplicationShutdown(); expect(close).toHaveBeenCalledTimes(1);
  });
  it('awaits a pending session connection before closing it', async () => {
    let resolveConnection!: (client: MongoClient) => void;
    connection.mockReturnValue(new Promise<MongoClient>(resolve => { resolveConnection = resolve; }));
    const running = await boot(true, false);
    let completed = false;
    const shutdown = running.close().then(() => { completed = true; });
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(completed).toBe(false); expect(close).not.toHaveBeenCalled();
    resolveConnection(client); await shutdown; expect(close).toHaveBeenCalledTimes(1);
  });
  it('awaits TTL initialization before closing the driver', async () => {
    let release!: () => void, entered!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    connection.mockResolvedValue({ db: () => ({ collection: () => ({ createIndex: () => { entered(); return wait; } }) }), close } as unknown as MongoClient);
    const running = await boot(true, false); await started;
    const shutdown = running.close();
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(close).not.toHaveBeenCalled(); release(); await shutdown;
    expect(close).toHaveBeenCalledTimes(1);
  });
  it('closes the owned client when TTL initialization fails without leaving an unhandled task', async () => {
    connection.mockResolvedValue({ db: () => ({ collection: () => ({ createIndex: async () => { throw new Error('test TTL failure'); } }) }), close } as unknown as MongoClient);
    const running = await boot(true, false);
    await expect(running.init()).rejects.toThrow('API session store initialization failed');
    expect(close).toHaveBeenCalledTimes(1);
  });
  it('does not open an unused session connection during application disposal', async () => {
    const running = await boot(false); await running.close();
    expect(connection).not.toHaveBeenCalled(); expect(close).not.toHaveBeenCalled();
  });
  it('propagates close failure instead of claiming clean disposal', async () => {
    close.mockRejectedValue(new Error('test close failed'));
    const running = await boot();
    await expect(running.close()).rejects.toThrow('test close failed');
    expect(close).toHaveBeenCalledTimes(1);
  });
});
