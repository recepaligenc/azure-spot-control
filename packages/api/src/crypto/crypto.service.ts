import { Injectable } from '@nestjs/common';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

/**
 * AES-256-GCM for secrets at rest (service-principal client secrets).
 * Key comes from SECRETS_KEY (32 bytes, base64, optional `base64:` prefix).
 * Payload format: iv.tag.ciphertext (all base64). Tampering fails the auth tag.
 */
@Injectable()
export class CryptoService {
  private readonly key: Buffer | null;

  /**
   * Is this service actually able to encrypt?
   *
   * Constructing it proves nothing — the key may be absent, and `encrypt` only says so when it is called. A
   * caller that has already spent something irreversible by then (an authorization code, say) cannot take it
   * back, so the ones that care ask FIRST (independent review, 2026-09-10).
   */
  get ready(): boolean {
    return this.key !== null;
  }

  constructor() {
    const raw = process.env.SECRETS_KEY;
    if (!raw) {
      this.key = null;
      return;
    }
    const key = Buffer.from(raw.replace(/^base64:/, ''), 'base64');
    if (key.length !== 32) {
      throw new Error('SECRETS_KEY must decode to exactly 32 bytes (base64)');
    }
    this.key = key;
  }

  get configured(): boolean {
    return this.key !== null;
  }

  encrypt(plaintext: string): string {
    if (!this.key) throw new Error('SECRETS_KEY is not configured');
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    const enc = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return [iv, tag, enc].map((b) => b.toString('base64')).join('.');
  }

  decrypt(payload: string): string {
    if (!this.key) throw new Error('SECRETS_KEY is not configured');
    const [ivB, tagB, encB] = payload.split('.');
    if (!ivB || !tagB || !encB) throw new Error('Malformed ciphertext');
    const decipher = createDecipheriv('aes-256-gcm', this.key, Buffer.from(ivB, 'base64'));
    decipher.setAuthTag(Buffer.from(tagB, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(encB, 'base64')), decipher.final()]).toString(
      'utf8',
    );
  }
}
