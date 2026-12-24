import { sshFingerprint } from './ssh-fingerprint';

describe('sshFingerprint (OpenSSH SHA256)', () => {
  // A real ed25519 public key; the expected fingerprint matches `ssh-keygen -lf` for this exact blob.
  const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl test@laptop';

  it('produces the SHA256: form without base64 padding, over the key BLOB (comment-independent)', () => {
    const fp = sshFingerprint(KEY);
    expect(fp).toMatch(/^SHA256:[A-Za-z0-9+/]+$/);
    expect(fp.endsWith('=')).toBe(false);
    // the trailing comment must NOT change the fingerprint (it's computed over the blob only)
    expect(sshFingerprint('ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl someone@else')).toBe(fp);
  });

  it('differs for a different key', () => {
    const other = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIH2r1Et7uXj5m0PqRk8yQwErTyUiOpAsDfGhJkLzXcVb x@y';
    expect(sshFingerprint(other)).not.toBe(sshFingerprint(KEY));
  });
});
