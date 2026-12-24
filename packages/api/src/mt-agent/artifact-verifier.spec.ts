import { signArtifactManifest, verifyArtifactManifest, sha256Hex } from './artifact-verifier';
import type { SignedArtifactManifest } from '../../../contracts/src/m9-1-devbox-agent';

const KEY = 'pinned-artifact-verification-key-xxxx';
const ARTIFACT = Buffer.from('the-agent-binary-bytes');
const DIGEST = sha256Hex(ARTIFACT);

function manifest(version: string): SignedArtifactManifest {
  return signArtifactManifest(DIGEST, version, KEY);
}

describe('verifyArtifactManifest (§3.5 codex F7 — signed-artifact provenance, pure over fixtures)', () => {
  it('verifies a good signed manifest+digest against the pinned key', () => {
    expect(verifyArtifactManifest(manifest('1.4.0'), ARTIFACT, KEY, '1.0.0')).toEqual({ ok: true });
  });

  it('REJECTS a bad signature (manifest signed with a different key) → bad-signature (T7)', () => {
    const forged = signArtifactManifest(DIGEST, '1.4.0', 'attacker-key-yyyyyyyyyyyyyyyyyyyy');
    expect(verifyArtifactManifest(forged, ARTIFACT, KEY, '1.0.0')).toEqual({ ok: false, reason: 'bad-signature' });
  });

  it('REJECTS a digest mismatch (manifest digest ≠ the actual artifact bytes) → digest-mismatch', () => {
    const m = manifest('1.4.0');
    const tampered = Buffer.from('a-swapped-malicious-binary');
    expect(verifyArtifactManifest(m, tampered, KEY, '1.0.0')).toEqual({ ok: false, reason: 'digest-mismatch' });
  });

  it('REJECTS a DOWNGRADE below the agentVersionMin floor → downgrade (the binary is never run)', () => {
    expect(verifyArtifactManifest(manifest('0.9.0'), ARTIFACT, KEY, '1.0.0')).toEqual({ ok: false, reason: 'downgrade' });
  });

  it('accepts when version EQUALS the floor (>= is allowed)', () => {
    expect(verifyArtifactManifest(manifest('1.0.0'), ARTIFACT, KEY, '1.0.0')).toEqual({ ok: true });
  });

  it('REJECTS a malformed manifest (missing fields) → malformed', () => {
    expect(verifyArtifactManifest({ digest: '', version: '1.0.0', signature: 'x' }, ARTIFACT, KEY, '1.0.0')).toEqual({ ok: false, reason: 'malformed' });
    expect(verifyArtifactManifest({ digest: DIGEST, version: '', signature: 'x' }, ARTIFACT, KEY, '1.0.0')).toEqual({ ok: false, reason: 'malformed' });
  });

  it('no floor configured (undefined) → any signed+matching artifact verifies', () => {
    expect(verifyArtifactManifest(manifest('0.0.1'), ARTIFACT, KEY, undefined)).toEqual({ ok: true });
  });
});
