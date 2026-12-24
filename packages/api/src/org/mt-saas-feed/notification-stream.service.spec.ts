import type { OrgStore } from '../org-store';
import { NotificationStreamService } from './notification-stream.service';
import type { NotificationStreamStore } from './notification-stream.store';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; }); return { promise, resolve };
}
function harness() {
  const pending = deferred<null>();
  const source = {
    resumeToken: { _data: 'checkpoint' },
    tryNext: jest.fn().mockResolvedValueOnce(null).mockImplementation(() => pending.promise),
    close: jest.fn(async () => { pending.resolve(null); }),
  };
  const watch = jest.fn().mockReturnValue(source);
  const journal = {
    acquire: jest.fn().mockResolvedValue({ lease: { orgId: 'orga', owner: 'owner', fence: 1 }, state: {} }),
    capture: jest.fn().mockResolvedValue(undefined), reset: jest.fn().mockResolvedValue(undefined),
    release: jest.fn().mockResolvedValue(undefined), read: jest.fn().mockResolvedValue({ cursor: 'orga.epoch.0', changed: false }),
  };
  const orgs = { for: jest.fn().mockReturnValue({ collection: jest.fn().mockReturnValue({ watch }) }) };
  const service = new NotificationStreamService(orgs as unknown as OrgStore, journal as unknown as NotificationStreamStore);
  return { source, watch, journal, orgs, service };
}
describe('Notification capture lifetime and fail-closed source recovery', () => {
  it('resets a genuinely expired resume token once before publishing a new healthy position', async () => {
    const h = harness();
    const failed = { tryNext: jest.fn().mockRejectedValue({ code: 286 }), close: jest.fn().mockResolvedValue(undefined) };
    h.watch.mockReturnValueOnce(failed);
    const release = await h.service.connect('orga');
    expect(h.journal.reset).toHaveBeenCalledTimes(1);
    expect(failed.close).toHaveBeenCalled(); expect(h.journal.capture).toHaveBeenCalledWith(expect.anything(), h.source.resumeToken, false);
    release(); await h.service.onModuleDestroy();
  });
  it('does not turn permission/network failures into a new authoritative epoch', async () => {
    const h = harness(); h.source.tryNext.mockReset().mockRejectedValueOnce({ code: 13 });
    await expect(h.service.connect('orga')).rejects.toEqual({ code: 13 });
    expect(h.journal.reset).not.toHaveBeenCalled(); expect(h.journal.capture).not.toHaveBeenCalled();
    await h.service.onModuleDestroy();
  });
  it('shutdown drains a checkpoint write already in flight and refuses the delayed/new admissions', async () => {
    const h = harness(), entered = deferred<void>(), finish = deferred<void>();
    h.journal.capture.mockImplementationOnce(() => { entered.resolve(); return finish.promise; });
    const connected = h.service.connect('orga').then(() => 'admitted', () => 'refused');
    await entered.promise;
    let stopped = false; const stopping = h.service.onModuleDestroy().then(() => { stopped = true; });
    await Promise.resolve(); expect(stopped).toBe(false);
    finish.resolve(); await stopping;
    expect(await connected).toBe('refused'); expect(h.journal.release).toHaveBeenCalledTimes(1);
    await expect(h.service.connect('orga')).rejects.toThrow('busy');
  });
  it('bounds responses per tenant and releases its capacity without opening duplicate local source cursors', async () => {
    const h = harness(); const releases = [];
    for (let i = 0; i < 8; i++) releases.push(await h.service.connect('orga'));
    await expect(h.service.connect('orga')).rejects.toThrow('busy');
    expect(h.watch).toHaveBeenCalledTimes(1);
    for (const release of releases) release();
    const again = await h.service.connect('orga'); again(); await h.service.onModuleDestroy();
  });
  it('bounds the distinct source map to32 and does not leak the rejected org admission', async () => {
    const h = harness();
    h.watch.mockImplementation(() => {
      const pending = deferred<null>();
      return { resumeToken: { _data: 'checkpoint' },
        tryNext: jest.fn().mockResolvedValueOnce(null).mockImplementation(() => pending.promise),
        close: jest.fn(async () => { pending.resolve(null); }) };
    });
    const releases = [];
    for (let i = 0; i < 32; i++) releases.push(await h.service.connect('org' + i));
    await expect(h.service.connect('org32')).rejects.toThrow('capture busy');
    expect(h.watch).toHaveBeenCalledTimes(32);
    for (const release of releases) release(); await h.service.onModuleDestroy();
  });
});
