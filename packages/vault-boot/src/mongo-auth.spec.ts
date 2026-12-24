import { mongoAuthOptions } from './mongo-auth';

/** Happy path only (SEC-P1-006): the two normal configurations — a stack with a database login, and none. */
describe('mongoAuthOptions', () => {
  it('returns the login as driver options when a user name is configured', () => {
    expect(mongoAuthOptions({ MONGO_USER: 'spot_api', MONGO_PASSWORD: 'made-up-value', MONGO_DB: 'spotctl' })).toEqual({
      auth: { username: 'spot_api', password: 'made-up-value' },
      authSource: 'spotctl',
    });
  });

  it('logs in against the platform database it was given', () => {
    expect(mongoAuthOptions({ MONGO_USER: 'spot_gateway', MONGO_PASSWORD: 'made-up-value', MONGO_DB: 'other' }).authSource).toBe('other');
  });

  it('attempts no login when no user name is configured (tests, CI, a bare local database)', () => {
    expect(mongoAuthOptions({ MONGO_DB: 'spotctl' })).toEqual({});
  });
});
