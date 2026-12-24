import { randomBytes } from 'node:crypto';
import { CryptoService } from './crypto.service';

describe('CryptoService', () => {
  const prevKey = process.env.SECRETS_KEY;

  beforeAll(() => {
    process.env.SECRETS_KEY = randomBytes(32).toString('base64');
  });
  afterAll(() => {
    process.env.SECRETS_KEY = prevKey;
  });

  it('round-trips a secret', () => {
    const c = new CryptoService();
    const secret = 'super-secret-client-value-123';
    expect(c.decrypt(c.encrypt(secret))).toBe(secret);
  });

  it('produces different ciphertext each time (random IV)', () => {
    const c = new CryptoService();
    expect(c.encrypt('x')).not.toBe(c.encrypt('x'));
  });

  it('detects tampering via the auth tag', () => {
    const c = new CryptoService();
    const enc = c.encrypt('hello');
    const [iv, tag, ct] = enc.split('.');
    const flipped = Buffer.from(ct, 'base64');
    flipped[0] ^= 0xff;
    const tampered = [iv, tag, flipped.toString('base64')].join('.');
    expect(() => c.decrypt(tampered)).toThrow();
  });

  it('rejects a wrong-length key', () => {
    const prev = process.env.SECRETS_KEY;
    process.env.SECRETS_KEY = Buffer.from('too-short').toString('base64');
    expect(() => new CryptoService()).toThrow(/32 bytes/);
    process.env.SECRETS_KEY = prev;
  });
});
