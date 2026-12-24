import { createHash } from 'node:crypto';

/**
 * The OpenSSH SHA256 fingerprint of a public key line (`ssh-ed25519 AAAA... [comment]`). Pure.
 * OpenSSH computes it over the RAW base64-decoded key blob (the middle field), then base64 WITHOUT padding,
 * prefixed `SHA256:` — matching `ssh-keygen -lf`. The key format is validated by sshPublicKeyError before this
 * runs, so the blob field is present and base64.
 */
export function sshFingerprint(publicKey: string): string {
  const blob = publicKey.trim().split(/\s+/)[1] ?? '';
  const digest = createHash('sha256').update(Buffer.from(blob, 'base64')).digest('base64');
  return `SHA256:${digest.replace(/=+$/, '')}`;
}
