// M13 — Saved SSH keys (add once, reuse on every Create Box). Two scopes (owner GATE-B 2026-07-10):
//   • 'user'  — PERSONAL keys, visible only to their owner, spanning that user's orgs (global registry).
//   • 'org'   — SHARED keys any org member may pick; org-admin curates them (per-org tenant collection).
// SSH PUBLIC keys are NON-secret — safe to store + display; the format is re-validated with the SHARED §4.8
// grammar (sshPublicKeyError from m12-create-box) on save, and the server stamps an OpenSSH SHA256 fingerprint.
// Shapes + a pure label validator + `sshPublicKeyFingerprint`, a PURE PRE-CHECK of the OpenSSH fingerprint (no Node
// or browser crypto API — it must run in the api, the web app and the mock alike). The fingerprint the SERVER stamps
// stays the authority; this one only lets a client compare a pasted key with a box's fingerprints BEFORE it saves
// anything (REQ-BOX-TEMPLATE, design §3.3a). m12 owns the key grammar, this module the SAVED-key shapes.

export const SSH_KEY_SCOPES = ['user', 'org'] as const;
export type SshKeyScopeV1 = (typeof SSH_KEY_SCOPES)[number];

/** Max length of the human label the user gives a saved key (e.g. "laptop", "work desktop"). */
export const SSH_KEY_LABEL_MAX = 60;

/**
 * W2 possession verification (2026-07-19 design rev 4): the stamp means "verification submitted by
 * <userId> at <verifiedAt>" — NEVER "this human owns the key" and NEVER "can connect to a box".
 * `displayNameSnapshot` never mutates; former-member status is DERIVED at read time.
 */
export interface SshKeyVerificationV1 {
  verifiedAt: string; // ISO
  verifiedBy: { userId: string; displayNameSnapshot: string };
}

/** A saved SSH public key as returned to the UI. NON-secret. `fingerprint` is the OpenSSH `SHA256:...` form. */
export interface SavedSshKeyV1 {
  v: 1;
  id: string;
  scope: SshKeyScopeV1;
  label: string;
  publicKey: string;
  /** OpenSSH SHA256 fingerprint (e.g. `SHA256:abc…`) — server-computed, used for dedupe + display. */
  fingerprint: string;
  createdAt: string; // ISO
  /** Present iff a possession challenge was completed (W2) — advisory, never a gate. */
  verification?: SshKeyVerificationV1;
}

/** GET /mt/ssh-keys → the picker's two groups for the active org + current user. */
export interface SshKeyListV1 {
  v: 1;
  /** The current user's PERSONAL keys (scope 'user'). */
  personal: SavedSshKeyV1[];
  /** The active org's SHARED keys (scope 'org'). */
  org: SavedSshKeyV1[];
  /** Whether the caller may create/delete ORG keys (org-admin) — the UI disables the 'org' save option otherwise. */
  canManageOrg: boolean;
}

/** POST /mt/ssh-keys body. */
export interface SaveSshKeyRequestV1 {
  scope: SshKeyScopeV1;
  label: string;
  publicKey: string;
}

// ---- W2 possession challenge (design rev 4) ----

/** The SSHSIG namespace — immutable + versioned; a signature under any other namespace is rejected. */
export const SSH_POSSESSION_NAMESPACE = 'azure-spot-vm/key-possession/v1';
/** Prefix of the single shell-safe signed token: `spotctl-possession-v1.<base64url(canonical JSON)>`. */
export const SSH_POSSESSION_PAYLOAD_PREFIX = 'spotctl-possession-v1.';
/** Challenge TTL (single-use, atomically consumed server-side). */
export const SSH_CHALLENGE_TTL_MS = 5 * 60_000;
/** Max size of the pasted armored SSHSIG block accepted by the verify endpoint. */
export const SSH_SIGNATURE_MAX_LEN = 16 * 1024;

/** POST /mt/ssh-keys/:id/verify-challenge?scope= → the copyable challenge. */
export interface SshVerifyChallengeV1 {
  v: 1;
  challengeId: string;
  /** The exact string to sign — ONE token, alphabet [A-Za-z0-9_.-], shell-safe inside single quotes. */
  payloadToken: string;
  /** Complete copy-paste command (`printf %s '<token>' | ssh-keygen -Y sign -f <key> -n <ns> -`). */
  command: string;
  expiresAt: string; // ISO
}

/** POST /mt/ssh-keys/:id/verify?scope= body. */
export interface SshVerifyRequestV1 {
  challengeId: string;
  /** The whole `-----BEGIN SSH SIGNATURE----- … -----END SSH SIGNATURE-----` block. */
  signature: string;
}

/** User-actionable verify failures (400 payloads carry one of these; out-of-scope ids are a plain 404). */
export const SSH_VERIFY_ERROR_CODES = [
  'expired-or-used-challenge',
  'signature-mismatch',
  'malformed-signature',
  'unsupported-key-type',
] as const;
export type SshVerifyErrorCodeV1 = (typeof SSH_VERIFY_ERROR_CODES)[number];

// ---- W3 per-box installed status (design rev 6) ----

/**
 * Per-assigned-key verdict shown on box detail. COMPARISON verdicts only — raw observed fingerprints
 * are never exposed; keys observed on the box but not assigned surface only as `unassignedObservedCount`.
 * Evidence-freshness: an old ✓ never renders as fresh — stale/non-ok observations read as `unknown`.
 */
export type BoxSshKeyVerdictV1 = 'reported-installed' | 'not-in-last-report' | 'unknown' | 'not-reported';

export interface BoxAssignedSshKeyV1 {
  fingerprint: string;
  /** Label of the saved key it matched at create time (raw pasted keys have none). */
  label?: string;
  savedKeyId?: string;
  verdict: BoxSshKeyVerdictV1;
  /** Server receive time of the observation the verdict is based on (absent for `not-reported`). */
  observedAt?: string; // ISO
  /** Why the verdict is `unknown`: stale · unavailable · permission-denied · too-many · truncated. */
  reason?: string;
}

export interface BoxSshKeysV1 {
  assigned: BoxAssignedSshKeyV1[];
  /** Fresh-ok observations only: how many observed keys match NO assigned key (count, never fingerprints). */
  unassignedObservedCount?: number;
}

/**
 * Validate the label (pure — the UI assists, the server re-checks). Non-empty, ≤ max, printable single line.
 * Returns a precise message or null when valid.
 */
export function sshKeyLabelError(raw: string): string | null {
  if (typeof raw !== 'string') return 'label is required';
  const s = raw.trim();
  if (s.length === 0) return 'give the key a short label (e.g. "laptop")';
  if (s.length > SSH_KEY_LABEL_MAX) return `label must be ≤ ${SSH_KEY_LABEL_MAX} characters`;
  // single line of printable text — reject control chars / newlines (Cc), allow everything else
  if (/\p{Cc}/u.test(s)) return 'label must be a single line of printable text';
  return null;
}

// ---- OpenSSH SHA256 fingerprint (pure, dependency-free) ----

const SHA256_PRIMES: number[] = (() => {
  const out: number[] = [];
  for (let n = 2; out.length < 64; n += 1) if (out.every((p) => n % p !== 0)) out.push(n);
  return out;
})();
// FIPS 180-4 constants: the first 32 bits of the fractional parts of the cube roots (K) and square roots (H0) of the primes.
const SHA256_K = SHA256_PRIMES.map((p) => Math.floor((Math.cbrt(p) % 1) * 2 ** 32) >>> 0);
const SHA256_H0 = SHA256_PRIMES.slice(0, 8).map((p) => Math.floor((Math.sqrt(p) % 1) * 2 ** 32) >>> 0);

const rotr = (x: number, n: number): number => ((x >>> n) | (x << (32 - n))) >>> 0;

/** SHA-256 of `bytes` (FIPS 180-4). Exported for the fingerprint's known-answer test only. */
export function sha256Bytes(bytes: Uint8Array): Uint8Array {
  const bitLen = bytes.length * 8;
  const padded = new Uint8Array(((bytes.length + 9 + 63) >> 6) << 6);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 8, Math.floor(bitLen / 2 ** 32));
  view.setUint32(padded.length - 4, bitLen >>> 0);
  const h = SHA256_H0.slice();
  const w = new Array<number>(64);
  for (let off = 0; off < padded.length; off += 64) {
    for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(off + i * 4);
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, hh] = h;
    for (let i = 0; i < 64; i += 1) {
      const t1 = (hh + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + SHA256_K[i] + w[i]) >>> 0;
      const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) >>> 0;
      hh = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    h[0] = (h[0] + a) >>> 0; h[1] = (h[1] + b) >>> 0; h[2] = (h[2] + c) >>> 0; h[3] = (h[3] + d) >>> 0;
    h[4] = (h[4] + e) >>> 0; h[5] = (h[5] + f) >>> 0; h[6] = (h[6] + g) >>> 0; h[7] = (h[7] + hh) >>> 0;
  }
  const out = new Uint8Array(32);
  const ov = new DataView(out.buffer);
  h.forEach((v, i) => ov.setUint32(i * 4, v));
  return out;
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function base64Decode(raw: string): Uint8Array | null {
  const s = raw.replace(/=+$/, '');
  if (s.length === 0 || s.length % 4 === 1) return null;
  const out: number[] = [];
  let acc = 0;
  let bits = 0;
  for (const ch of s) {
    const v = B64.indexOf(ch);
    if (v < 0) return null;
    acc = (acc << 6) | v;
    bits += 6;
    if (bits >= 8) { bits -= 8; out.push((acc >> bits) & 0xff); }
  }
  return Uint8Array.from(out);
}

function base64EncodeNoPad(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    out += B64[(n >> 18) & 63] + B64[(n >> 12) & 63];
    if (i + 1 < bytes.length) out += B64[(n >> 6) & 63];
    if (i + 2 < bytes.length) out += B64[n & 63];
  }
  return out;
}

/**
 * The OpenSSH fingerprint (`SHA256:<base64 without padding>`, what `ssh-keygen -lf` prints) of a one-line public key
 * (`<type> <base64 blob> [comment]`), or null when the line has no decodable blob. A PRE-CHECK for a client; the
 * fingerprint the server stamps is authoritative.
 */
export function sshPublicKeyFingerprint(publicKey: string): string | null {
  const parts = publicKey.trim().split(/\s+/);
  if (parts.length < 2) return null;
  const blob = base64Decode(parts[1]);
  return blob ? `SHA256:${base64EncodeNoPad(sha256Bytes(blob))}` : null;
}
