import { generateOtpCode, hashOtp, verifyOtp, newOtpChallenge, OTP_LENGTH, OTP_MAX_ATTEMPTS } from './otp';

const PEPPER = 'server-pepper-secret';
const NOW = new Date('2026-06-25T12:00:00Z');

describe('auth/otp — email 2FA core (pure)', () => {
  it('generates a zero-padded N-digit code', () => {
    for (let i = 0; i < 200; i++) {
      const c = generateOtpCode();
      expect(c).toMatch(new RegExp(`^\\d{${OTP_LENGTH}}$`));
    }
  });

  it('stores the code HASHED, never plaintext', () => {
    const ch = newOtpChallenge('123456', PEPPER, NOW);
    expect(ch.codeHash).not.toContain('123456');
    expect(ch.codeHash).toBe(hashOtp('123456', PEPPER));
  });

  it('accepts the right code once, then refuses re-use (single-use is caller-marked)', () => {
    const ch = newOtpChallenge('123456', PEPPER, NOW);
    expect(verifyOtp(ch, '123456', PEPPER, NOW)).toMatchObject({ ok: true, reason: 'ok', attempts: 1 });
    // caller marks consumed; a re-verify is refused
    expect(verifyOtp({ ...ch, consumedAt: NOW }, '123456', PEPPER, NOW)).toMatchObject({ ok: false, reason: 'already-used' });
  });

  it('rejects a wrong code and increments attempts', () => {
    const ch = newOtpChallenge('123456', PEPPER, NOW);
    expect(verifyOtp(ch, '000000', PEPPER, NOW)).toMatchObject({ ok: false, reason: 'mismatch', attempts: 1 });
  });

  it('rejects after the TTL expires', () => {
    const ch = newOtpChallenge('123456', PEPPER, NOW);
    const later = new Date(NOW.getTime() + 11 * 60 * 1000);
    expect(verifyOtp(ch, '123456', PEPPER, later)).toMatchObject({ ok: false, reason: 'expired' });
  });

  it('locks out after max attempts — even the correct code no longer works', () => {
    const ch = newOtpChallenge('123456', PEPPER, NOW);
    expect(verifyOtp({ ...ch, attempts: OTP_MAX_ATTEMPTS }, '123456', PEPPER, NOW)).toMatchObject({ ok: false, reason: 'too-many-attempts' });
  });

  it('a different pepper never validates (hash is deployment-bound)', () => {
    const ch = newOtpChallenge('123456', PEPPER, NOW);
    expect(verifyOtp(ch, '123456', 'other-pepper', NOW)).toMatchObject({ ok: false, reason: 'mismatch' });
  });
});
