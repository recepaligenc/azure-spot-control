import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { ArtifactVerifyResult, SignedArtifactManifest } from '../../../contracts/src/m9-1-devbox-agent';

/**
 * M9.1 — the signed-agent-artifact PROVENANCE verifier (design §3.5 codex F7). PURE over a manifest + the
 * artifact bytes + a pinned verification key; fixture-tested with NO live VM. The install runs this BEFORE first
 * execution and aborts on a bad/absent signature, a digest mismatch, or a downgrade below `agentVersionMin`, so a
 * tampered/known-bad binary is never run (the trustworthy provenance signal — unlike the report's self-asserted
 * `agentVersion`, which root can forge). The LIVE install that actually runs the verified binary is GATE-D (§6).
 *
 * The mocked-build signing primitive is symmetric (HMAC over `${digest}.${version}`) so it is unit-testable; the
 * production primitive is a cosign/Sigstore-style asymmetric signature behind the SAME `verifierKey` seam.
 */

/** sha256 of bytes as lowercase hex — the artifact digest the manifest pins. */
export function sha256Hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function b64url(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Sign a manifest (TEST/release helper) — HMAC over the canonical `${digest}.${version}` payload. */
export function signArtifactManifest(digest: string, version: string, verifierKey: string): SignedArtifactManifest {
  const signature = b64url(createHmac('sha256', verifierKey).update(`${digest}.${version}`).digest());
  return { digest, version, signature };
}

/**
 * Compare two dotted version strings numerically segment-by-segment (a lightweight semver-ish compare; no
 * pre-release handling — the floor is a plain `x.y.z`). Returns <0 / 0 / >0.
 */
function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map((n) => parseInt(n, 10) || 0);
  const pb = b.split('.').map((n) => parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/**
 * Verify a signed manifest against the pinned key + the actual artifact bytes + an optional version floor. Order:
 * malformed → signature → digest → downgrade. A bad signature is checked BEFORE the digest so a forged manifest
 * is rejected as `bad-signature` (not leaked as a digest detail).
 */
export function verifyArtifactManifest(
  manifest: SignedArtifactManifest,
  artifactBytes: Buffer,
  verifierKey: string,
  agentVersionMin: string | undefined,
): ArtifactVerifyResult {
  if (!manifest || typeof manifest.digest !== 'string' || !manifest.digest ||
      typeof manifest.version !== 'string' || !manifest.version ||
      typeof manifest.signature !== 'string' || !manifest.signature) {
    return { ok: false, reason: 'malformed' };
  }
  const expected = b64url(createHmac('sha256', verifierKey).update(`${manifest.digest}.${manifest.version}`).digest());
  const a = Buffer.from(manifest.signature);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return { ok: false, reason: 'bad-signature' };
  if (sha256Hex(artifactBytes) !== manifest.digest) return { ok: false, reason: 'digest-mismatch' };
  if (agentVersionMin && compareVersions(manifest.version, agentVersionMin) < 0) return { ok: false, reason: 'downgrade' };
  return { ok: true };
}
