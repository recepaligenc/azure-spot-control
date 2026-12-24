import { describe, expect, it } from '@jest/globals';
import { mapRegistrationState } from './provider-registration';

/**
 * The value under test comes from OUTSIDE the process (Azure), so the hostile table is run explicitly and every row
 * has a stated disposition — not a list of things to reject, a list of questions answered (§1.6.1 rule 3).
 *
 * The load-bearing rule: anything unreadable becomes `unknown`, never a guess. Both guesses do harm — `registered`
 * is a false green that surfaces at the customer's last step, and `not-registered` sends them to change their
 * subscription on our say-so.
 */
describe('mapRegistrationState — the happy answers', () => {
  it('reads Registered as registered, and asks nothing of the operator', () => {
    const r = mapRegistrationState({ registrationState: 'Registered' });
    expect(r.verdict).toBe('registered');
    expect(r.action).toBeNull();
    expect(r.reason).toBeNull();
  });

  it('reads NotRegistered as not-registered, and says exactly what to do about it', () => {
    const r = mapRegistrationState({ registrationState: 'NotRegistered' });
    expect(r.verdict).toBe('not-registered');
    // Naming the remedy is the whole point of the check — a verdict with no action is a dead end.
    expect(r.action).toMatch(/Resource providers/i);
    expect(r.action).toMatch(/Register/);
  });

  it('reads Registering as in-progress — waiting is the action, not registering again', () => {
    expect(mapRegistrationState({ registrationState: 'Registering' }).verdict).toBe('in-progress');
    expect(mapRegistrationState({ registrationState: 'Registering' }).action).toMatch(/Wait/i);
  });

  it('treats Unregistering as in-progress, NOT as not-registered — the state is still moving', () => {
    // Corrected after review: during a transition the provider is neither registered nor cleanly unregistered, so
    // answering `not-registered` is a false assertion a consumer could branch on. The ACTION still tells the
    // operator what they will have to do.
    const r = mapRegistrationState({ registrationState: 'Unregistering' });
    expect(r.verdict).toBe('in-progress');
    expect(r.action).toMatch(/register it again/i);
  });

  it('does not tell an operator to WAIT while registration completes — Microsoft says not to block on it', () => {
    const r = mapRegistrationState({ registrationState: 'Registering' });
    expect(r.action).toMatch(/go ahead/i);
    expect(r.action).not.toMatch(/^Wait/i);
  });

  it('accepts any casing — ARM is not consistent about it, and refusing would be a FALSE unknown', () => {
    for (const v of ['REGISTERED', 'registered', 'ReGiStErEd', ' Registered ']) {
      expect(mapRegistrationState({ registrationState: v }).verdict).toBe('registered');
    }
  });
});

describe('mapRegistrationState — the hostile table, one row per disposition', () => {
  const unreadable: Array<[string, unknown]> = [
    ['absent body', undefined],
    ['null body', null],
    ['missing field', {}],
    ['empty string', { registrationState: '' }],
    ['whitespace only', { registrationState: '   ' }],
    ['wrong type: number', { registrationState: 7 }],
    ['wrong type: object', { registrationState: { state: 'Registered' } }],
    ['wrong type: array', { registrationState: ['Registered'] }],
    ['wrong type: null', { registrationState: null }],
    ['wrong type: boolean', { registrationState: true }],
    ['a string body', 'Registered'],
    ['unfamiliar value', { registrationState: 'Deleted' }],
  ];

  it.each(unreadable)('%s → unknown, never a guess in either direction', (_label, input) => {
    const r = mapRegistrationState(input);
    expect(r.verdict).toBe('unknown');
    expect(r.action).toBeNull();
  });

  it.each(unreadable)('%s → carries a reason, so an unknown is never silent', (_label, input) => {
    expect(mapRegistrationState(input).reason).toEqual(expect.stringMatching(/\S/));
  });

  it('names the unfamiliar value it saw, so the next reader can act rather than re-investigate', () => {
    expect(mapRegistrationState({ registrationState: 'Deleted' }).reason).toContain('Deleted');
  });

  it('does NOT echo a caller-shaped blob back into the message (§5.4)', () => {
    const r = mapRegistrationState({ registrationState: { secretish: 'do-not-echo' } });
    expect(r.reason).not.toContain('do-not-echo');
    expect(r.reason).toContain('object');
  });
});
