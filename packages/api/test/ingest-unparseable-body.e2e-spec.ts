import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { assertMongoIfRequired } from './mongo-guard';
import { MongoService } from '../src/mongo/mongo.service';
import { IngestDeliveryRepo, UNMATCHED_COLLECTION } from '../src/mt-events/ingest-delivery.repo';

/**
 * A DELIVERY THE PARSER REFUSED IS STILL A DELIVERY.
 *
 * The delivery log promises "every delivery, including ones rejected before any event record existed". It had a
 * measured hole: a body the framework cannot parse is refused before the ingest handler runs, so nothing was
 * written — 400, zero rows, while the same endpoint with valid JSON is recorded as `UNKNOWN_ENDPOINT`. An
 * operator debugging "my webhook does nothing" then saw an empty log while the sender WAS hitting the endpoint.
 *
 * THE TEST IS SHAPED TO LOCALISE, not merely to detect. A reviewer's objection to my first measurement was that
 * "zero rows" proves a false-empty from the operator's surface without proving WHERE the action went missing —
 * a write attempted and rolled back, a swallowed insert error and a never-invoked recorder all look identical
 * from outside. So the recorder is SPIED: "never invoked" and "invoked but not persisted" are distinguished.
 */
describe('a delivery whose body cannot be parsed is still recorded', () => {
  let app: INestApplication;
  let mongoOn = false;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();
    mongoOn = app.get(MongoService).isConnected();
    assertMongoIfRequired(mongoOn);
  });
  afterAll(async () => { await app?.close(); });
  afterEach(() => { jest.restoreAllMocks(); });

  const ENDPOINT = 'es_unparseable00000000000000000000';
  const post = (body: string, path = `/api/ingest/azure/${ENDPOINT}`) =>
    request(app.getHttpServer()).post(path).set('content-type', 'application/json').send(body);

  it('the recorder IS invoked, the row IS persisted, and the 400 is unchanged', async () => {
    if (!mongoOn) return;
    const repo = app.get(IngestDeliveryRepo, { strict: false });
    const spy = jest.spyOn(repo, 'record');
    const coll = app.get(MongoService).registryCollection(UNMATCHED_COLLECTION);
    const before = await coll.countDocuments({ rejectCode: 'REFUSED_BEFORE_HANDLER' });

    await post('{"not closed"').expect(400); // unchanged: the observer never influences the response

    // The HTTP response precedes persistence. Await the real write, including index creation, rather than
    // a fixed delay that can expire under parallel load and leak the write into the next assertion.
    expect(spy).toHaveBeenCalled();
    await Promise.all(spy.mock.results.map((result) => result.value));

    expect(spy).toHaveBeenCalled();                       // "never invoked" is ruled out…
    expect(await coll.countDocuments({ rejectCode: 'REFUSED_BEFORE_HANDLER' })).toBe(before + 1); // …and so is "invoked, not persisted"

    const row = await coll.findOne({ rejectCode: 'REFUSED_BEFORE_HANDLER' }, { sort: { receivedAt: -1 } });
    expect(row?.outcome).toBe('rejected');
    expect(row?.httpStatus).toBe(400);
    // The endpoint id is DIGESTED. An unmatched row must never become a way to confirm which ids exist (T7).
    expect(row?.endpointId).not.toBe(ENDPOINT);
    // The unparsed bytes are NOT kept: attacker-chosen content, no diagnostic gain over headers + reject code.
    expect(row?.body ?? '').toBe('');
    spy.mockRestore();
  });

  it('and a NON-ingest malformed body is left entirely alone — the filter is shared', async () => {
    if (!mongoOn) return;
    const coll = app.get(MongoService).registryCollection(UNMATCHED_COLLECTION);
    const before = await coll.countDocuments({ rejectCode: 'REFUSED_BEFORE_HANDLER' });
    // CSRF refuses this before any parse, which is itself the point: a non-ingest rejection, ingest untouched.
    await post('{"not closed"', '/api/auth/login').expect(403);
    await new Promise((r) => setTimeout(r, 250));
    expect(await coll.countDocuments({ rejectCode: 'REFUSED_BEFORE_HANDLER' })).toBe(before);
  });

  it.each([
    ['a GET probe on the ingest path', 'GET' as const, `/api/ingest/azure/${'es_unparseable00000000000000000000'}`],
    ['a POST to a LONGER path', 'POST' as const, `/api/ingest/azure/${'es_unparseable00000000000000000000'}/extra`],
  ])('does NOT record %s — it was never a delivery', async (_n, method, path) => {
    /**
     * The first regex was not end-anchored and checked no method, so a probe and a longer path both became
     * delivery rows. Neither is a delivery, and recording them makes the log answer a question nobody asked
     * while an operator is reading it to find a real one (review, 2026-08-31).
     */
    if (!mongoOn) return;
    const coll = app.get(MongoService).registryCollection(UNMATCHED_COLLECTION);
    const before = await coll.countDocuments({ rejectCode: 'REFUSED_BEFORE_HANDLER' });
    const req = request(app.getHttpServer())[method === 'GET' ? 'get' : 'post'](path);
    await (method === 'GET' ? req : req.set('content-type', 'application/json').send('{"not closed"'));
    await new Promise((r) => setTimeout(r, 250));
    expect(await coll.countDocuments({ rejectCode: 'REFUSED_BEFORE_HANDLER' })).toBe(before);
  });

  it('and a NON-parse rejection on the ingest path is not recorded twice', async () => {
    if (!mongoOn) return;
    // Valid JSON to an unknown endpoint: the HANDLER runs and records it. The observer must stay out of it, or
    // the log would lie in the other direction — one delivery, two rows.
    const coll = app.get(MongoService).registryCollection(UNMATCHED_COLLECTION);
    const before = await coll.countDocuments({ rejectCode: 'REFUSED_BEFORE_HANDLER' });
    await post('{"ok":1}').expect(404);
    await new Promise((r) => setTimeout(r, 250));
    expect(await coll.countDocuments({ rejectCode: 'REFUSED_BEFORE_HANDLER' })).toBe(before);
  });
});
