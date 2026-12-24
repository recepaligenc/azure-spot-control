import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { generateKeyPairSync } from 'node:crypto';
import { verifySshSig, verificationUnavailableReason } from './ssh-sig';
import { SSH_POSSESSION_NAMESPACE } from '../../../../contracts/src/m13-ssh-keys';

const FX = join(__dirname, '__fixtures__');
const payload = readFileSync(join(FX, 'payload.txt'));
const fx = (name: string) => readFileSync(join(FX, name), 'utf8');

// Differential fixtures: real `ssh-keygen -Y sign` output per accepted key type (see __fixtures__/README.md).
const CASES = [
  ['ed25519', 'key_ed25519.pub', 'sig_ed25519.sig'],
  ['rsa-2048 (rsa-sha2-512)', 'key_rsa.pub', 'sig_rsa.sig'],
  ['ecdsa nistp256', 'key_ecdsa256.pub', 'sig_ecdsa256.sig'],
  ['ecdsa nistp384', 'key_ecdsa384.pub', 'sig_ecdsa384.sig'],
  ['ecdsa nistp521', 'key_ecdsa521.pub', 'sig_ecdsa521.sig'],
] as const;

/** Build an SSH wire public-key blob line from raw parts (for negative cases no real tool would emit). */
const wire = (...parts: Buffer[]): Buffer => Buffer.concat(parts.map((p) => {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(p.length, 0);
  return Buffer.concat([len, p]);
}));

describe('verifySshSig — pinned SSHSIG profile (design 2026-07-19 rev 5)', () => {
  it.each(CASES)('accepts a genuine OpenSSH signature: %s', (_n, pub, sig) => {
    expect(verifySshSig(fx(sig), fx(pub), SSH_POSSESSION_NAMESPACE, payload)).toEqual({ ok: true });
  });

  it('rejects a signature made under a DIFFERENT namespace (relay/protocol-confusion guard)', () => {
    const r = verifySshSig(fx('sig_wrong_ns.sig'), fx('key_ed25519.pub'), SSH_POSSESSION_NAMESPACE, payload);
    expect(r).toEqual({ ok: false, code: 'signature-mismatch' });
  });

  it('rejects a valid signature verified against a DIFFERENT saved key — naming BOTH fingerprints (diagnosable §3.7)', () => {
    const r = verifySshSig(fx('sig_ed25519.sig'), fx('key_rsa.pub'), SSH_POSSESSION_NAMESPACE, payload);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.code).toBe('signature-mismatch');
    // detail carries the signing key's fingerprint AND the saved key's — public, non-secret evidence
    expect(r.detail).toMatch(/different key \(SHA256:[A-Za-z0-9+/]{43}\)/);
    expect(r.detail).toMatch(/this saved key is SHA256:[A-Za-z0-9+/]{43}/);
  });

  it('rejects when the message differs from what was signed', () => {
    const r = verifySshSig(fx('sig_ed25519.sig'), fx('key_ed25519.pub'), SSH_POSSESSION_NAMESPACE, Buffer.from('tampered'));
    expect(r).toEqual({ ok: false, code: 'signature-mismatch' });
  });

  it('rejects a truncated armored body as malformed (no crash)', () => {
    const lines = fx('sig_ed25519.sig').trim().split('\n');
    const cut = [lines[0], ...lines.slice(1, Math.max(2, lines.length - 3)), lines[lines.length - 1]].join('\n');
    expect(verifySshSig(cut, fx('key_ed25519.pub'), SSH_POSSESSION_NAMESPACE, payload).ok).toBe(false);
  });

  it('rejects trailing bytes after the SSHSIG envelope (complete-consumption rule)', () => {
    const lines = fx('sig_ed25519.sig').trim().split('\n');
    const raw = Buffer.from(lines.slice(1, -1).join(''), 'base64');
    const withTrailing = Buffer.concat([raw, Buffer.from([0x00])]).toString('base64');
    const rearmored = [lines[0], ...withTrailing.match(/.{1,70}/g)!, lines[lines.length - 1]].join('\n');
    expect(verifySshSig(rearmored, fx('key_ed25519.pub'), SSH_POSSESSION_NAMESPACE, payload))
      .toEqual({ ok: false, code: 'malformed-signature' });
  });

  it('rejects garbage, an empty string, and an oversized paste as malformed', () => {
    expect(verifySshSig('not a signature', fx('key_ed25519.pub'), SSH_POSSESSION_NAMESPACE, payload).ok).toBe(false);
    expect(verifySshSig('', fx('key_ed25519.pub'), SSH_POSSESSION_NAMESPACE, payload).ok).toBe(false);
    const huge = `-----BEGIN SSH SIGNATURE-----\n${'A'.repeat(20 * 1024)}\n-----END SSH SIGNATURE-----`;
    expect(verifySshSig(huge, fx('key_ed25519.pub'), SSH_POSSESSION_NAMESPACE, payload))
      .toEqual({ ok: false, code: 'malformed-signature' });
  });
});

describe('verificationUnavailableReason — semantic saved-key check (legacy grammar-only rows)', () => {
  it.each(CASES)('a healthy saved key is usable: %s', (_n, pub) => {
    expect(verificationUnavailableReason(fx(pub))).toBeNull();
  });

  it('names an unparseable blob (passes the textual grammar, fails semantic parse)', () => {
    // valid-looking base64 that is NOT an SSH wire blob
    expect(verificationUnavailableReason('ssh-ed25519 AAAAAAAA a@b')).toMatch(/not a parseable/i);
  });

  it('names an unsupported key type (crafted ssh-dss blob)', () => {
    const blob = wire(Buffer.from('ssh-dss'), Buffer.from([1, 2, 3]));
    expect(verificationUnavailableReason(`ssh-dss ${blob.toString('base64')} a@b`)).toMatch(/does not support/i);
  });

  it('names a weak RSA modulus (<2048 bits)', () => {
    const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 1024 });
    const jwk = publicKey.export({ format: 'jwk' }) as { n: string; e: string };
    const mp = (b64u: string) => {
      const b = Buffer.from(b64u, 'base64url');
      return b[0] & 0x80 ? Buffer.concat([Buffer.from([0]), b]) : b; // mpint sign padding
    };
    const blob = wire(Buffer.from('ssh-rsa'), mp(jwk.e), mp(jwk.n));
    expect(verificationUnavailableReason(`ssh-rsa ${blob.toString('base64')} weak@rsa`)).toMatch(/2048/);
  });

  it('a type/blob algorithm mismatch is unparseable (outer token must equal the inner algo string)', () => {
    const edBlob = fx('key_ed25519.pub').trim().split(/\s+/)[1];
    expect(verificationUnavailableReason(`ssh-rsa ${edBlob} a@b`)).toMatch(/not a parseable/i);
  });
});
