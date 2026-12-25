import { apiMongoAuth } from './api-login';

describe('the API database login (OSS-P2-005 wave 4 step 2)', () => {
  it('uses the name in the program with the password from Vault, whatever name the environment holds', () => {
    expect(apiMongoAuth({ MONGO_USER: 'idlezero_api', MONGO_PASSWORD: 'made-up-value', MONGO_DB: 'idlezero' })).toEqual({
      auth: { username: 'idlezero_api2', password: 'made-up-value' }, authSource: 'idlezero',
    });
  });

  it('attempts no login without a password (tests, CI, a bare local database)', () => {
    expect(apiMongoAuth({ MONGO_USER: 'idlezero_api', MONGO_DB: 'idlezero' })).toEqual({});
  });
});
