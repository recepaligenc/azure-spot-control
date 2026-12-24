/**
 * GATE-D live-tag-write guard tests (Wave 3, design Decision B codex MAJOR 3). The live SDK tag write sits behind the
 * default-off `ALLOW_LIVE_TAG_WRITES` flag; with it OFF the guard throws (so ZERO SDK write can fire), with it ON the
 * guard passes (the owner's out-of-band real run). Pure env-flag logic.
 */
import { assertLiveTagWriteAllowed, liveTagWritesAllowed, LiveTagWriteGatedError } from './live-tag-write-gate';

describe('live-tag-write-gate — GATE-D operationalized (default OFF)', () => {
  const original = process.env.ALLOW_LIVE_TAG_WRITES;
  afterEach(() => {
    if (original === undefined) delete process.env.ALLOW_LIVE_TAG_WRITES;
    else process.env.ALLOW_LIVE_TAG_WRITES = original;
  });

  it('is OFF by default (flag unset) → throws a typed LiveTagWriteGatedError', () => {
    delete process.env.ALLOW_LIVE_TAG_WRITES;
    expect(liveTagWritesAllowed()).toBe(false);
    expect(() => assertLiveTagWriteAllowed('mergeScheduleTags')).toThrow(LiveTagWriteGatedError);
    expect(() => assertLiveTagWriteAllowed('mergeScheduleTags')).toThrow(/ALLOW_LIVE_TAG_WRITES/);
  });

  it('is OFF for any value other than the exact string "true" (false / 1 / yes do NOT enable it)', () => {
    for (const v of ['false', '1', 'yes', 'TRUE', '']) {
      process.env.ALLOW_LIVE_TAG_WRITES = v;
      expect(liveTagWritesAllowed()).toBe(false);
      expect(() => assertLiveTagWriteAllowed('op')).toThrow(LiveTagWriteGatedError);
    }
  });

  it('is ON only when explicitly set to "true" (the owner out-of-band flip) → does not throw', () => {
    process.env.ALLOW_LIVE_TAG_WRITES = 'true';
    expect(liveTagWritesAllowed()).toBe(true);
    expect(() => assertLiveTagWriteAllowed('mergeScheduleTags')).not.toThrow();
  });

  it('the error names the operation + the flag, never leaks anything sensitive', () => {
    const err = new LiveTagWriteGatedError('mergeScheduleTags');
    expect(err.name).toBe('LiveTagWriteGatedError');
    expect(err.message).toContain('mergeScheduleTags');
    expect(err.message).toContain('ALLOW_LIVE_TAG_WRITES');
  });
});
