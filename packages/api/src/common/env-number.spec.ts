import { envNumber } from './env-number';

/**
 * The hostile-value table for a numeric setting (global §1.6, author rule 3), each row with its disposition. The
 * defect it closes: `Number('')` is 0 and `Number('abc')` is NaN, and both were accepted by the sites this replaces —
 * a hot `setInterval` loop, or a watch that never finds anything due.
 */
describe('envNumber — one validity rule for numeric settings', () => {
  const KEY = 'SPOT_TEST_ENV_NUMBER';
  const ALT = 'SPOT_TEST_ENV_NUMBER_ALT';
  const set = (v: string | undefined, k = KEY) => { if (v === undefined) delete process.env[k]; else process.env[k] = v; };
  afterEach(() => { set(undefined); set(undefined, ALT); });

  it.each([
    ['absent → fallback (the normal case)', undefined, 42],
    ['empty string → fallback, NOT 0', '', 42],
    ['whitespace → fallback', '   ', 42],
    ['zero → fallback (below the positive floor)', '0', 42],
    ['negative → fallback', '-5', 42],
    ['not a number → fallback, NOT NaN', 'abc', 42],
    ['the literal NaN → fallback', 'NaN', 42],
    ['Infinity → fallback (not finite)', 'Infinity', 42],
    ['a valid value is used', '120000', 120000],
    ['surrounding whitespace is tolerated', ' 90 ', 90],
    ['exponent notation is a number', '1e3', 1000],
    ['above the largest timer delay → fallback, NOT a 1ms timer', '3000000000', 42],
    ['exactly the largest timer delay is accepted', '2147483647', 2147483647],
  ] as const)('%s', (_label, raw, expected) => {
    set(raw);
    expect(envNumber(KEY, 42)).toBe(expected);
  });

  it('integer settings refuse a fraction; the floor is configurable and inclusive', () => {
    set('12.5');
    expect(envNumber(KEY, 7, { integer: true })).toBe(7);
    expect(envNumber(KEY, 7)).toBe(12.5);
    set('60000');
    expect(envNumber(KEY, 1, { min: 60_000 })).toBe(60_000);
    set('59999');
    expect(envNumber(KEY, 1, { min: 60_000 })).toBe(1);
  });

  it('a site with a tighter physical ceiling passes it: a TTL in days must fit Mongo\'s 32-bit seconds', () => {
    set('24856');
    expect(envNumber(KEY, 30, { integer: true, max: 24_855 })).toBe(30);
    set('24855');
    expect(envNumber(KEY, 30, { integer: true, max: 24_855 })).toBe(24_855);
  });

  it('the first SET name wins — a blank first name falls through to the second (legacy aliases)', () => {
    set('', KEY);
    set('3000', ALT);
    expect(envNumber([KEY, ALT], 1)).toBe(3000);
    set('5000', KEY);
    expect(envNumber([KEY, ALT], 1)).toBe(5000);
    // an INVALID first name does NOT fall through to the second: it was set, so it is reported and the fallback used
    set('oops', KEY);
    expect(envNumber([KEY, ALT], 1)).toBe(1);
  });
});
