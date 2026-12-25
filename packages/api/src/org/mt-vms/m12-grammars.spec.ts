import { sshPublicKeyError, sshSourceCidrError, CREATE_BOX_SIZES, CREATE_BOX_MIN_SIZE, VM_SIZE_NAME_RE } from '../../../../contracts/src/m12-create-box';

/** The SHARED §4.8 grammars (contracts/m12-create-box) — tested here because @idlezero/contracts has no test runner;
 *  the api is the security-enforcing consumer (§5.1: server-side re-validation is the real gate). */
describe('m12 sshPublicKeyError', () => {
  const ED = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIB3BJ2mZ4pYQZ7f8Q2n9X1o5T6u7v8w9x0y1z2A3b4C5';
  it('accepts ed25519/rsa/ecdsa keys, with or without comment, tolerating outer whitespace ONLY', () => {
    expect(sshPublicKeyError(ED)).toBeNull();
    expect(sshPublicKeyError(`${ED} dev@laptop`)).toBeNull();
    expect(sshPublicKeyError(`  ${ED}\n`)).toBeNull(); // the trailing-newline paste artifact
    expect(sshPublicKeyError('ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABgQCx dev')).toBeNull();
    expect(sshPublicKeyError('ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTY=')).toBeNull();
  });
  it('names the problem precisely (never a bare "invalid")', () => {
    expect(sshPublicKeyError('')).toMatch(/empty/);
    expect(sshPublicKeyError('not-a-key')).toMatch(/ssh-ed25519 \| ssh-rsa/);
    expect(sshPublicKeyError('ssh-dss AAAA')).toMatch(/not a valid OpenSSH/); // dss deliberately unsupported
    expect(sshPublicKeyError('x'.repeat(5000))).toMatch(/exceeds 4096/);
  });
  it('rejects a PRIVATE key paste (never store or accept a secret in a public-key field)', () => {
    expect(sshPublicKeyError('-----BEGIN OPENSSH PRIVATE KEY-----')).not.toBeNull();
  });
});

describe('m12 sshSourceCidrError', () => {
  it('accepts canonical host /32 and network CIDRs', () => {
    expect(sshSourceCidrError('203.0.113.7/32')).toBeNull();
    expect(sshSourceCidrError('10.0.0.0/8')).toBeNull();
    expect(sshSourceCidrError(' 192.168.1.0/24 ')).toBeNull();
  });
  it('rejects internet-open and malformed inputs with named reasons', () => {
    expect(sshSourceCidrError('0.0.0.0/0')).toMatch(/never internet-open/);
    expect(sshSourceCidrError('1.2.3.4/7')).toMatch(/never internet-open/);
    expect(sshSourceCidrError('203.0.113.7')).toMatch(/not an IPv4 CIDR/);
    expect(sshSourceCidrError('300.0.113.7/32')).toMatch(/0–255/);
    expect(sshSourceCidrError('203.0.113.7/33')).toMatch(/\/8–\/32/);
  });
  it('rejects host bits under the mask, suggesting the canonical form (codex R2-MIN7)', () => {
    expect(sshSourceCidrError('203.0.113.7/24')).toMatch(/203\.0\.113\.0\/24/);
  });
});

describe('m12 VM_SIZE_NAME_RE (the ONE size-name grammar — create/resize/estimate/size-price/OData guard)', () => {
  it('accepts real Azure size names, INCLUDING hyphenated constrained-vCPU sizes (the live catalog serves them)', () => {
    expect(VM_SIZE_NAME_RE.test('Standard_D2as_v5')).toBe(true);
    expect(VM_SIZE_NAME_RE.test('Standard_E4-2s_v3')).toBe(true); // constrained-core — the owner-hit 400 (2026-07-19)
    expect(VM_SIZE_NAME_RE.test('Standard_M8-2ms')).toBe(true);
    expect(VM_SIZE_NAME_RE.test('Standard_GS4-8')).toBe(true);
    expect(VM_SIZE_NAME_RE.test('Standard_ND96amsr_A100_v4')).toBe(true);
  });
  it('stays OData-injection-safe: quote/space/operator shapes, empty and overlong are rejected', () => {
    expect(VM_SIZE_NAME_RE.test("D2as' or '1'='1")).toBe(false); // quote — the injection vector
    expect(VM_SIZE_NAME_RE.test('bad size')).toBe(false); // space
    expect(VM_SIZE_NAME_RE.test('a.b')).toBe(false); // dot — not part of the Azure size grammar
    expect(VM_SIZE_NAME_RE.test('')).toBe(false);
    expect(VM_SIZE_NAME_RE.test('x'.repeat(65))).toBe(false);
    expect(VM_SIZE_NAME_RE.test('x'.repeat(64))).toBe(true); // boundary
  });
});

describe('m12 size whitelist', () => {
  it('the min-size default is in the whitelist and B-series (no spot support) is absent', () => {
    expect(CREATE_BOX_SIZES).toContain(CREATE_BOX_MIN_SIZE);
    expect(CREATE_BOX_SIZES.some((s) => /^Standard_B/.test(s))).toBe(false);
  });
});
