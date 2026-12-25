import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { MongoService } from '../src/mongo/mongo.service';
import { mongoRequired, isLocalTestMongo, localTestMongoPort, isIsolatedTestMongo } from './mongo-guard';

/**
 * GUARD against a silent false-green. Every multi-tenant isolation e2e begins with `if (!mongoOn) return;` so the
 * suite can run unit-style without Mongo. The hazard (it actually bit us): a MISCONFIGURED MONGO_URI — e.g.
 * `?replicaSet=rs0` against the dockerized single-node rs, which advertises an unreachable container hostname —
 * leaves the app's Mongo DISCONNECTED, so EVERY isolation test skips and the run is green while proving nothing.
 *
 * This test fails LOUDLY when MONGO_URI is set but the connection didn't establish — turning a misconfig into a
 * red run instead of a hollow green. (When MONGO_URI is unset, it's an intentional no-Mongo run → it no-ops.)
 */
describe('e2e Mongo connectivity guard', () => {
  let app: INestApplication;
  let mongoOn = false;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();
    mongoOn = app.get(MongoService).isConnected();
  }, 60000);

  afterAll(async () => { await app?.close(); });

  it('when Mongo e2e is required, Mongo MUST be connected (else the isolation suite would silently skip)', () => {
    // "required" = MONGO_URI is set (a Mongo run was intended) OR E2E_MONGO_REQUIRED=1 (explicit CI contract — this
    // ALSO catches the case where MONGO_URI was accidentally OMITTED from the documented command, codex).
    // Single source of truth: ./mongo-guard (shared with every isolation spec's beforeAll guard).
    const required = mongoRequired();
    if (!required) return; // intentional no-Mongo run — the isolation tests legitimately skip; nothing to assert.
    expect(mongoOn).toBe(true); // required but not connected ⇒ misconfigured/omitted URI ⇒ fail loudly (use directConnection=true)
  });
});

describe('explicit isolated local Mongo endpoint boundary', () => {
  const base = { NODE_ENV: 'test', MONGO_URI: 'mongodb://127.0.0.1:27018/test?directConnection=true', MONGO_DB: 'idlezero_e2e_0123456789abcdef_w1' };
  it.each([
    ['default reserved endpoint', {}, true],
    ['explicit second endpoint', { E2E_LOCAL_MONGO_PORT: '27019', MONGO_URI: 'mongodb://127.0.0.1:27019/test?directConnection=true' }, true],
    ['second endpoint without opt-in', { MONGO_URI: 'mongodb://127.0.0.1:27019/test' }, false],
    ['wrong selected endpoint', { E2E_LOCAL_MONGO_PORT: '27019' }, false],
    ['application database', { MONGO_DB: 'idlezero' }, false],
    ['application database of an installation that was not moved yet', { MONGO_DB: 'spotctl' }, false], // rename-keep
    ['missing worker identity', { MONGO_DB: 'idlezero_e2e_0123456789abcdef' }, false],
    ['remote host', { MONGO_URI: 'mongodb://example.invalid:27018/test' }, false],
    ['host suffix spoof', { MONGO_URI: 'mongodb://localhost.example.invalid:27018/test' }, false],
    ['credentials', { MONGO_URI: 'mongodb://fixture:secret@127.0.0.1:27018/test' }, false],
    ['production process', { NODE_ENV: 'production' }, false],
    ['unsupported port', { E2E_LOCAL_MONGO_PORT: '27020', MONGO_URI: 'mongodb://127.0.0.1:27020/test' }, false],
    ['CI endpoint is not a local-port override', { E2E_LOCAL_MONGO_PORT: '27017', MONGO_URI: 'mongodb://127.0.0.1:27017/test' }, false],
  ] as const)('%s', (_name, over, accepted) => {
    expect(isLocalTestMongo({ ...base, ...over })).toBe(accepted);
  });
  it('rejects arbitrary port configuration rather than converting it to a default', () => {
    expect(localTestMongoPort({ E2E_LOCAL_MONGO_PORT: '--option' })).toBeNull();
  });
});

describe('explicit CI Mongo endpoint boundary', () => {
  const base = { NODE_ENV: 'test', CI: 'true', MONGO_URI: 'mongodb://127.0.0.1:27017/test?directConnection=true', MONGO_DB: 'idlezero_test_w1' };
  it.each([
    ['reserved CI worker', {}, true], ['CI flag required', { CI: 'false' }, false],
    ['application database refused', { MONGO_DB: 'idlezero' }, false],
    ['application database of an installation that was not moved yet refused', { MONGO_DB: 'spotctl' }, false], // rename-keep
    ['worker identity required', { MONGO_DB: 'idlezero_test' }, false],
    ['remote CI host refused', { MONGO_URI: 'mongodb://example.invalid:27017/test' }, false],
    ['credentials refused', { MONGO_URI: 'mongodb://fixture:secret@127.0.0.1:27017/test' }, false],
    ['production process refused', { NODE_ENV: 'production' }, false],
  ] as const)('%s', (_name, over, accepted) => { expect(isIsolatedTestMongo({ ...base, ...over })).toBe(accepted); });
});
