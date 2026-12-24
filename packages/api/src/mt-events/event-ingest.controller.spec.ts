import { HttpException } from '@nestjs/common';
import { EventIngestController } from './event-ingest.controller';
import { EventIngestError } from './mt-events.service';

function make(ingestImpl?: jest.Mock, optionsImpl?: jest.Mock) {
  const events = {
    ingest: ingestImpl ?? jest.fn().mockResolvedValue({ ok: true, accepted: 1, deduped: 0 }),
    optionsValidate: optionsImpl ?? jest.fn().mockResolvedValue({ allowedOrigin: 'eventgrid.azure.net', allowedRate: 100 }),
  };
  // The delivery log is a fire-and-forget side channel: the controller must behave identically with or without it,
  // so this fake just records what it was asked to write.
  const deliveries = { record: jest.fn().mockResolvedValue(undefined) };
  return { ctrl: new EventIngestController(events as never, deliveries as never), events, deliveries };
}

const req = (raw = '[]') => ({ rawBody: Buffer.from(raw) }) as never;

describe('EventIngestController (the session-less ingest edge — design §4.1)', () => {
  describe('happy path', () => {
    it('passes the raw body + headers to the service and returns its envelope', async () => {
      const { ctrl, events } = make();
      const res = await ctrl.ingest('azure', 'es123', { 'x-spot-secret': 's' }, [{ id: 'e' }], req('[{"id":"e"}]'));
      expect(res).toEqual({ ok: true, accepted: 1, deduped: 0 });
      // The first five arguments are the original contract and must not drift. The two after them were added with
      // the delivery log: a trace the service fills in, and the correlation id the controller minted so the log row
      // and the per-event records carry the SAME id and can be joined.
      expect(events.ingest).toHaveBeenCalledWith(
        'azure', 'es123', { 'x-spot-secret': 's' }, [{ id: 'e' }], Buffer.from('[{"id":"e"}]'),
        expect.objectContaining({ resolved: false, actions: [] }),
        expect.stringMatching(/^evt-[0-9a-f]{24}$/),
      );
    });

    it('writes ONE delivery-log row for an accepted delivery, carrying the same correlation id', async () => {
      const { ctrl, deliveries } = make();
      await ctrl.ingest('azure', 'es123', { 'content-type': 'application/json' }, [{ id: 'e' }], req('[{"id":"e"}]'));
      expect(deliveries.record).toHaveBeenCalledTimes(1);
      const row = deliveries.record.mock.calls[0][0];
      expect(row).toMatchObject({ outcome: 'accepted', httpStatus: 200, provider: 'azure' });
      expect(row._id).toMatch(/^evt-[0-9a-f]{24}$/);
    });
  });

  describe('the delivery log records what USED to vanish (the reason it exists)', () => {
    it('a non-VM Azure event is logged as IGNORED/not-a-vm-event, not as malformed', async () => {
      // A resource-group-scoped subscription legitimately receives tag writes, storage changes and the event
      // subscription's own creation. Filing those as `malformed` buries the rare genuinely-broken payload.
      const ingest = jest.fn().mockImplementation(async (_p, _e, _h, _b, _r, trace) => {
        trace.actions.push({ action: 'ignored', reason: 'not-a-vm-event', vmAzureId: '/subscriptions/s/resourceGroups/rg' });
        trace.eventsTotal = 1; trace.accepted = 0; trace.deduped = 0;
        return { ok: true, accepted: 0, deduped: 0 };
      });
      const { ctrl, deliveries } = make(ingest);
      await ctrl.ingest('azure', 'es123', {}, [{ id: 'e' }], req('[{"id":"e"}]'));
      const row = deliveries.record.mock.calls[0][0];
      expect(row.actions[0]).toMatchObject({ action: 'ignored', reason: 'not-a-vm-event' });
      expect(JSON.stringify(row.actions)).not.toContain('malformed');
    });

    it('logs a REJECTED delivery — previously a 401 left only an opaque warn line', async () => {
      const boom = jest.fn().mockRejectedValue(new EventIngestError('unauthorized', 'BAD_AUTH', 401));
      const { ctrl, deliveries } = make(boom);
      await expect(
        ctrl.ingest('azure', 'es123', { 'x-spot-signature': 'wrong' }, [], req('[]')),
      ).rejects.toBeInstanceOf(HttpException);
      const row = deliveries.record.mock.calls[0][0];
      expect(row).toMatchObject({ outcome: 'rejected', httpStatus: 401, rejectCode: 'BAD_AUTH' });
      // The signature was PRESENT but wrong — a different fault from "no signature header at all", and the row must
      // say which without ever storing the value.
      expect(row.headers.present['x-spot-signature']).toBe(true);
      expect(JSON.stringify(row)).not.toContain('wrong');
    });

    it('logs an UNKNOWN endpoint WITHOUT storing the guessed id, and with no tenant attached', async () => {
      const boom = jest.fn().mockRejectedValue(new EventIngestError('not found', 'UNKNOWN_ENDPOINT', 404));
      const { ctrl, deliveries } = make(boom);
      await expect(ctrl.ingest('azure', 'SECRETGUESS', {}, [], req('[]'))).rejects.toBeInstanceOf(HttpException);
      const row = deliveries.record.mock.calls[0][0];
      expect(row.orgId).toBeUndefined(); // no tenant resolved → must NOT land in anyone's org collection
      expect(row.endpointId).not.toContain('SECRETGUESS');
      expect(row.endpointId.startsWith('unresolved:')).toBe(true);
    });

    it('a FAILING delivery log never changes the response — Event Grid must not be made to retry', async () => {
      // The whole point of the guard: a logging fault is invisible to the sender.
      const { ctrl, deliveries } = make();
      deliveries.record.mockRejectedValue(new Error('mongo down'));
      const res = await ctrl.ingest('azure', 'es123', {}, [{ id: 'e' }], req('[{"id":"e"}]'));
      expect(res).toEqual({ ok: true, accepted: 1, deduped: 0 });
    });

    it('a THROWING log builder never changes the response either', async () => {
      const { ctrl, deliveries } = make();
      deliveries.record.mockImplementation(() => { throw new Error('sync boom'); });
      const res = await ctrl.ingest('azure', 'es123', {}, [{ id: 'e' }], req('[{"id":"e"}]'));
      expect(res).toEqual({ ok: true, accepted: 1, deduped: 0 });
    });
  });

  describe('error mapping — single envelope, correct status, no leak (T1/T7)', () => {
    it('maps BAD_AUTH → 401 with the { error, code } envelope', async () => {
      const ingest = jest.fn().mockRejectedValue(new EventIngestError('unauthorized', 'BAD_AUTH', 401));
      const { ctrl } = make(ingest);
      await expect(ctrl.ingest('azure', 'es', {}, [], req())).rejects.toBeInstanceOf(HttpException);
      try {
        await ctrl.ingest('azure', 'es', {}, [], req());
      } catch (e) {
        const ex = e as HttpException;
        expect(ex.getStatus()).toBe(401);
        expect(ex.getResponse()).toEqual({ error: 'unauthorized', code: 'BAD_AUTH' });
      }
    });

    it('maps UNKNOWN_ENDPOINT → 404 (generic, no existence leak)', async () => {
      const ingest = jest.fn().mockRejectedValue(new EventIngestError('not found', 'UNKNOWN_ENDPOINT', 404));
      const { ctrl } = make(ingest);
      try {
        await ctrl.ingest('azure', 'es', {}, [], req());
      } catch (e) {
        expect((e as HttpException).getStatus()).toBe(404);
      }
    });

    it('maps SUB_MISMATCH → 422', async () => {
      const ingest = jest.fn().mockRejectedValue(new EventIngestError('subscription mismatch', 'SUB_MISMATCH', 422));
      const { ctrl } = make(ingest);
      try {
        await ctrl.ingest('azure', 'es', {}, [], req());
      } catch (e) {
        expect((e as HttpException).getStatus()).toBe(422);
      }
    });

    it('an UNEXPECTED (non-typed) error becomes a generic 500 — never leaks a stack/internal (§5.4)', async () => {
      const ingest = jest.fn().mockRejectedValue(new Error('mongo exploded with secret detail'));
      const { ctrl } = make(ingest);
      try {
        await ctrl.ingest('azure', 'es', {}, [], req());
      } catch (e) {
        const ex = e as HttpException;
        expect(ex.getStatus()).toBe(500);
        expect(JSON.stringify(ex.getResponse())).not.toContain('mongo exploded');
      }
    });

    it('an unknown provider segment → 404 (no leak), service never called', async () => {
      const { ctrl, events } = make();
      try {
        await ctrl.ingest('digitalocean', 'es', {}, [], req());
      } catch (e) {
        expect((e as HttpException).getStatus()).toBe(404);
      }
      expect(events.ingest).not.toHaveBeenCalled();
    });
  });

  describe('CloudEvents OPTIONS handshake (T7)', () => {
    it('a KNOWN+active endpoint → 200 + the WebHook-Allowed-Origin/Rate headers', async () => {
      const { ctrl } = make();
      const res = { setHeader: jest.fn(), status: jest.fn().mockReturnThis(), end: jest.fn() } as never;
      await ctrl.validateOptions('azure', 'es123', 'eventgrid.azure.net', res);
      expect((res as { setHeader: jest.Mock }).setHeader).toHaveBeenCalledWith('WebHook-Allowed-Origin', 'eventgrid.azure.net');
      expect((res as { status: jest.Mock }).status).toHaveBeenCalledWith(200);
    });

    it('an UNKNOWN endpoint → 404 with NO header echo (no existence leak)', async () => {
      const { ctrl } = make(undefined, jest.fn().mockResolvedValue(null));
      const res = { setHeader: jest.fn(), status: jest.fn().mockReturnThis(), end: jest.fn() } as never;
      await ctrl.validateOptions('azure', 'esNOPE', 'eventgrid.azure.net', res);
      expect((res as { status: jest.Mock }).status).toHaveBeenCalledWith(404);
      expect((res as { setHeader: jest.Mock }).setHeader).not.toHaveBeenCalled();
    });

    it('an UNKNOWN provider segment on OPTIONS → 404 (generic), service never called — NOT an uncaught 500 (T7)', async () => {
      const optionsImpl = jest.fn();
      const { ctrl } = make(undefined, optionsImpl);
      const res = { setHeader: jest.fn(), status: jest.fn().mockReturnThis(), end: jest.fn() } as never;
      await ctrl.validateOptions('digitalocean', 'es123', 'eventgrid.azure.net', res);
      expect((res as { status: jest.Mock }).status).toHaveBeenCalledWith(404);
      expect((res as { setHeader: jest.Mock }).setHeader).not.toHaveBeenCalled();
      expect(optionsImpl).not.toHaveBeenCalled(); // bailed before the service — no differential timing/work
    });
  });
});
