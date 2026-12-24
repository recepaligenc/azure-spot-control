/**
 * Email-OTP 2nd-factor core (PURE, §3.6 — no I/O). A login = password ✓ → a one-time numeric code emailed →
 * code ✓ → session (DOMAIN-BILLING.md §5). Codes are short-TTL, single-use, attempt-capped, and stored HASHED
 * (never plaintext); verification is constant-time. The storage + email + login wiring sit on top of this.
 */
import { createHash, randomInt, timingSafeEqual } from 'node:crypto';

export const OTP_LENGTH = 6;
export const OTP_TTL_MS = 10 * 60 * 1000; // 10 minutes
export const OTP_MAX_ATTEMPTS = 5; // then the challenge is dead — re-request a code

/** A cryptographically-random zero-padded N-digit code. */
export function generateOtpCode(): string {
  return randomInt(0, 10 ** OTP_LENGTH).toString().padStart(OTP_LENGTH, '0');
}

/** Hash an OTP for at-rest storage. A server `pepper` (secret) binds the hash to this deployment; sha256 is fine
 *  for a short-lived, rate-limited, single-use code (argon2 is for long-lived passwords). */
export function hashOtp(code: string, pepper: string): string {
  return createHash('sha256').update(`${pepper}:${code}`).digest('hex');
}

export interface OtpChallenge {
  codeHash: string;
  expiresAt: Date;
  attempts: number;
  consumedAt?: Date | null; // single-use: set once verified
}
export type OtpVerifyReason = 'ok' | 'expired' | 'too-many-attempts' | 'already-used' | 'mismatch';
export interface OtpVerifyResult {
  ok: boolean;
  reason: OtpVerifyReason;
  attempts: number; // the attempt count AFTER this try (persist it)
}

/**
 * Pure verification decision for a stored challenge. Order matters: a consumed/expired/locked challenge never
 * even compares the code. A wrong code increments attempts; a right code passes and should be marked consumed by
 * the caller (single-use). Constant-time compare avoids leaking how-close-the-guess.
 */
export function verifyOtp(challenge: OtpChallenge, submitted: string, pepper: string, now: Date): OtpVerifyResult {
  if (challenge.consumedAt) return { ok: false, reason: 'already-used', attempts: challenge.attempts };
  if (now >= challenge.expiresAt) return { ok: false, reason: 'expired', attempts: challenge.attempts };
  if (challenge.attempts >= OTP_MAX_ATTEMPTS) return { ok: false, reason: 'too-many-attempts', attempts: challenge.attempts };
  const a = Buffer.from(hashOtp(submitted, pepper), 'hex');
  const b = Buffer.from(challenge.codeHash, 'hex');
  const match = a.length === b.length && timingSafeEqual(a, b);
  return match ? { ok: true, reason: 'ok', attempts: challenge.attempts + 1 } : { ok: false, reason: 'mismatch', attempts: challenge.attempts + 1 };
}

/** Build a fresh challenge for a generated code (caller stores it + emails the plaintext code). */
export function newOtpChallenge(code: string, pepper: string, now: Date): OtpChallenge {
  return { codeHash: hashOtp(code, pepper), expiresAt: new Date(now.getTime() + OTP_TTL_MS), attempts: 0, consumedAt: null };
}
