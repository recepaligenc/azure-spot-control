import { describe, expect, it } from 'vitest';
import { sha256Bytes, sshPublicKeyFingerprint } from '@idlezero/contracts';

// Known answers produced by the real tools on 2026-10-27: `printf abc | sha256sum` and `ssh-keygen -lf` on two freshly
// generated keys. The fingerprint here is only a client PRE-CHECK; these pin that it equals what OpenSSH prints.
const ED25519 = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIJfcNnb0Np0f+FksdNw2fZLBO4GCXRLL1Y6cQneT3bj1 paste@test';
const RSA = 'ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQCedT4Or24GVjfpWxXm2CkbZ5WuvUsfE/qPEDlx1wTdTp5yinTWobULFgn84aQOmpiEO/H0z7yI1C09/qjqwYkWqwob7U43GqqxTzZMZ1z50qwnsF4CmrXMpSnSPllX9DKJJ7Z8PP63WQHWehVsHf0Yj8fJQD+G9RPb0B5ax5nAFaXi3vquKAjP9VoDd10POKVsYcYhvbdRNT+Edvv0jEAzF0l+FkvuU9Zxy3JuD1jQC4od0dZSXNwkaWOp5rNaHG34NtIO56ZLgptmLVv5iv4Hbc96GklN9kkpOUEc9d2rdYCESnMUFQ6x5WFwYU7dJv0J4mCXmkcSyMRkgoEQVKfZ rsa@test';

describe('sshPublicKeyFingerprint — the OpenSSH SHA256 fingerprint, computed without a crypto API', () => {
  it('SHA-256 matches the FIPS known answers (one block, and the two-block padding case)', () => {
    const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
    expect(hex(sha256Bytes(new TextEncoder().encode('abc')))).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(hex(sha256Bytes(new Uint8Array(0)))).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    expect(hex(sha256Bytes(new TextEncoder().encode('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq')))).toBe('248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1');
  });
  it('equals `ssh-keygen -lf` for an ed25519 and an RSA key (the comment is not part of it)', () => {
    expect(sshPublicKeyFingerprint(ED25519)).toBe('SHA256:cn/DZFXHJuNU88TlpC9Dmc3LP1EnTd6CRuIBcpx5jRQ');
    expect(sshPublicKeyFingerprint(RSA)).toBe('SHA256:A1+1mW/lKlh6LkBCVXT4o5LFNChPPoEEW0qHn/qHBGg');
    expect(sshPublicKeyFingerprint(ED25519.replace(' paste@test', ''))).toBe('SHA256:cn/DZFXHJuNU88TlpC9Dmc3LP1EnTd6CRuIBcpx5jRQ');
    expect(sshPublicKeyFingerprint(`  ${ED25519}\n`)).toBe('SHA256:cn/DZFXHJuNU88TlpC9Dmc3LP1EnTd6CRuIBcpx5jRQ'); // outer whitespace only
  });
  it('a line without a decodable blob has NO fingerprint (null, never a guess)', () => {
    expect(sshPublicKeyFingerprint('')).toBeNull();
    expect(sshPublicKeyFingerprint('ssh-ed25519')).toBeNull();
    expect(sshPublicKeyFingerprint('ssh-ed25519 not*base64!')).toBeNull();
    expect(sshPublicKeyFingerprint('ssh-ed25519 A')).toBeNull(); // a length no base64 text can have
  });
});
