import { assertNoRetiredSettings, retiredSettingProblems, RetiredSettingError } from './retired-settings';

describe('settings renamed with the product stop a start while an old name is set', () => {
  it('a clean environment passes, with or without the new names', () => {
    expect(retiredSettingProblems({})).toEqual([]);
    expect(retiredSettingProblems({ IDLEZERO_ALLOW_LIVE_CREATE: '1', IDLEZERO_RETIRED_SETTINGS: '  ', MONGO_DB: 'idlezero' })).toEqual([]);
    expect(() => assertNoRetiredSettings({ MONGO_DB: 'a-name-the-installer-chose' })).not.toThrow();
  });

  it.each(['SPOT_ALLOW_LIVE_CREATE', 'SPOT_ALLOW_LIVE_NETWORK_MUTATION', 'SPOT_ALLOW_LIVE_ON_DEMAND_CREATE'])(
    '%s in the service environment is refused: set, set to an empty value, and set beside the new name', (name) => {
      const renamed = name.replace('SPOT_', 'IDLEZERO_');
      for (const env of [{ [name]: '1' }, { [name]: '' }, { [name]: '1', [renamed]: '1' }]) {
        const problems = retiredSettingProblems(env);
        expect(problems).toHaveLength(1);
        expect(problems[0]).toContain(`${name} is set. It is now ${renamed}`);
      }
    });

  it('an old name that only the host has reaches the service through the compose tripwire', () => {
    const problems = retiredSettingProblems({ IDLEZERO_RETIRED_SETTINGS: 'SPOT_ALLOW_LIVE_CREATE  SPOT_ALLOW_LIVE_NETWORK_MUTATION' });
    expect(problems.map((p) => p.split(' ')[0])).toEqual(['SPOT_ALLOW_LIVE_CREATE', 'SPOT_ALLOW_LIVE_NETWORK_MUTATION']);
  });

  it('a tripwire with a word nobody knows is refused, never read as clean', () => {
    expect(retiredSettingProblems({ IDLEZERO_RETIRED_SETTINGS: 'something-else' })).toHaveLength(1);
  });

  it('the database name from before the rename, set explicitly, is refused', () => {
    expect(retiredSettingProblems({ MONGO_DB: 'spotctl' })[0]).toContain('MONGO_DB is set to "spotctl"');
  });

  it('the error lists every problem and shows no value', () => {
    const run = () => assertNoRetiredSettings({ SPOT_ALLOW_LIVE_CREATE: 'value-that-must-not-appear', MONGO_DB: 'spotctl' });
    expect(run).toThrow(RetiredSettingError);
    try { run(); } catch (e) {
      const message = (e as Error).message;
      expect(message).toContain('IDLEZERO_ALLOW_LIVE_CREATE');
      expect(message).toContain('MONGO_DB');
      expect(message).not.toContain('value-that-must-not-appear');
    }
  });
});
