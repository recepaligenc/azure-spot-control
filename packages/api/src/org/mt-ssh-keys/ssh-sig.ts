import { createHash, createPublicKey, verify as cryptoVerify, type KeyObject } from 'node:crypto';

/**
 * Strict SSHSIG (OpenSSH PROTOCOL.sshsig) verification over node:crypto — the W2 possession-challenge
 * verifier (design 2026-07-19 rev 4). PURE: no I/O, no DB. The profile is PINNED:
 *  - armor `SSH SIGNATURE`, magic `SSHSIG`, version 1, reserved empty, hash ∈ {sha256, sha512};
 *  - the SSHSIG-embedded public key must BYTE-EQUAL the saved key's blob (and its inner algorithm
 *    string must match the outer type token);
 *  - ed25519 raw · ecdsa nistp256/384/521 (curve must match the type, SHA-256/384/512) ·
 *    rsa-sha2-256/512 only (legacy ssh-rsa/SHA-1 REJECTED), RSA modulus ≥ 2048;
 *  - canonical lengths, every read bounded, COMPLETE consumption — trailing bytes reject.
 * Error codes are the user-actionable taxonomy from @idlezero/contracts (no internals leak).
 */
export type SshSigCode = 'malformed-signature' | 'unsupported-key-type' | 'signature-mismatch';
/** `detail` (when present) is a user-actionable, NON-secret elaboration — e.g. both public-key fingerprints
 *  on an embedded-key mismatch, so "keys match?" is answered by evidence, not guesswork (§3.7). */
export type SshSigResult = { ok: true } | { ok: false; code: SshSigCode; detail?: string };

const ARMOR_BEGIN = '-----BEGIN SSH SIGNATURE-----';
const ARMOR_END = '-----END SSH SIGNATURE-----';
const MAGIC = Buffer.from('SSHSIG');
const MAX_ARMORED_LEN = 16 * 1024; // matches SSH_SIGNATURE_MAX_LEN in @idlezero/contracts

class Malformed extends Error {}

/** Bounded big-endian SSH wire reader — every read checked against the remaining buffer. */
class Reader {
  private off = 0;
  constructor(private readonly buf: Buffer) {}
  bytes(n: number): Buffer {
    if (!Number.isInteger(n) || n < 0 || this.off + n > this.buf.length) throw new Malformed();
    const b = this.buf.subarray(this.off, this.off + n);
    this.off += n;
    return b;
  }
  u32(): number {
    return this.bytes(4).readUInt32BE(0);
  }
  string(): Buffer {
    return this.bytes(this.u32());
  }
  done(): boolean {
    return this.off === this.buf.length;
  }
}

const wireString = (b: Buffer): Buffer => {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(b.length, 0);
  return Buffer.concat([len, b]);
};

/** Strip an mpint's sign padding; reject negatives and non-canonical zero padding. */
function mpint(b: Buffer): Buffer {
  if (b.length === 0) return b;
  if (b[0] & 0x80) throw new Malformed(); // negative mpints never occur in signatures/keys we accept
  if (b[0] === 0x00) {
    if (b.length === 1) return b.subarray(1);
    if (!(b[1] & 0x80)) throw new Malformed(); // canonical: a leading zero only to clear the sign bit
    return b.subarray(1);
  }
  return b;
}

const b64url = (b: Buffer): string => b.toString('base64url');

type ParsedKey =
  | { type: 'ssh-ed25519'; key: KeyObject }
  | { type: 'ssh-rsa'; key: KeyObject; modulusBits: number }
  | { type: `ecdsa-sha2-nistp${256 | 384 | 521}`; key: KeyObject; curveBytes: number; hash: 'sha256' | 'sha384' | 'sha512' };

const ECDSA_PROFILE = {
  'ecdsa-sha2-nistp256': { crv: 'P-256', curveBytes: 32, hash: 'sha256' },
  'ecdsa-sha2-nistp384': { crv: 'P-384', curveBytes: 48, hash: 'sha384' },
  'ecdsa-sha2-nistp521': { crv: 'P-521', curveBytes: 66, hash: 'sha512' },
} as const;

/**
 * Parse an SSH public-key wire BLOB into a node KeyObject, enforcing that the blob's inner algorithm
 * string equals `expectedType` (the outer text token of the saved key). Throws Malformed / returns
 * null-like via exceptions mapped by the caller.
 */
export function parseSshPublicKeyBlob(blob: Buffer, expectedType: string): ParsedKey {
  const r = new Reader(blob);
  const algo = r.string().toString('utf8');
  if (algo !== expectedType) throw new Malformed();
  if (algo === 'ssh-ed25519') {
    const pk = r.string();
    if (pk.length !== 32 || !r.done()) throw new Malformed();
    const key = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: b64url(pk) }, format: 'jwk' });
    return { type: 'ssh-ed25519', key };
  }
  if (algo === 'ssh-rsa') {
    const e = mpint(r.string());
    const n = mpint(r.string());
    if (e.length === 0 || n.length === 0 || !r.done()) throw new Malformed();
    const key = createPublicKey({ key: { kty: 'RSA', n: b64url(n), e: b64url(e) }, format: 'jwk' });
    const modulusBits = key.asymmetricKeyDetails?.modulusLength ?? 0;
    return { type: 'ssh-rsa', key, modulusBits };
  }
  if (algo in ECDSA_PROFILE) {
    const prof = ECDSA_PROFILE[algo as keyof typeof ECDSA_PROFILE];
    const curveName = r.string().toString('utf8'); // e.g. "nistp256" — must match the algo suffix
    if (`ecdsa-sha2-${curveName}` !== algo) throw new Malformed();
    const point = r.string();
    if (!r.done()) throw new Malformed();
    if (point.length !== 1 + 2 * prof.curveBytes || point[0] !== 0x04) throw new Malformed(); // uncompressed only
    const x = point.subarray(1, 1 + prof.curveBytes);
    const y = point.subarray(1 + prof.curveBytes);
    const key = createPublicKey({ key: { kty: 'EC', crv: prof.crv, x: b64url(x), y: b64url(y) }, format: 'jwk' });
    return { type: algo as keyof typeof ECDSA_PROFILE, key, curveBytes: prof.curveBytes, hash: prof.hash };
  }
  throw new Unsupported();
}

class Unsupported extends Error {}

/** Extract the base64 blob from a saved `<type> <base64> [comment]` public-key line (canonical decode only). */
export function savedKeyBlob(savedPublicKey: string): { type: string; blob: Buffer } {
  const parts = savedPublicKey.trim().split(/\s+/);
  if (parts.length < 2) throw new Malformed();
  const b64 = parts[1];
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) throw new Malformed();
  const blob = Buffer.from(b64, 'base64');
  // canonical round-trip: a lossy decode (stray bits, wrong padding) must reject, not silently pass
  if (blob.length === 0 || blob.toString('base64').replace(/=+$/, '') !== b64.replace(/=+$/, '')) throw new Malformed();
  return { type: parts[0], blob };
}

/** Pad a stripped mpint out to the curve's fixed width for ieee-p1363 verification. */
function fixedWidth(b: Buffer, width: number): Buffer {
  if (b.length > width) throw new Malformed();
  if (b.length === width) return b;
  return Buffer.concat([Buffer.alloc(width - b.length), b]);
}

/**
 * Verify an armored SSHSIG over `message` against the SAVED public key (never a key from the request).
 * `namespace` is the pinned application namespace; anything else rejects.
 */
export function verifySshSig(armored: string, savedPublicKey: string, namespace: string, message: Buffer): SshSigResult {
  try {
    if (typeof armored !== 'string' || armored.length > MAX_ARMORED_LEN) return { ok: false, code: 'malformed-signature' };
    const lines = armored.trim().split(/\r?\n/).map((l) => l.trim());
    if (lines[0] !== ARMOR_BEGIN || lines[lines.length - 1] !== ARMOR_END) return { ok: false, code: 'malformed-signature' };
    const body = lines.slice(1, -1).join('');
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(body)) return { ok: false, code: 'malformed-signature' };
    const raw = Buffer.from(body, 'base64');

    const r = new Reader(raw);
    if (!r.bytes(6).equals(MAGIC)) return { ok: false, code: 'malformed-signature' };
    if (r.u32() !== 1) return { ok: false, code: 'malformed-signature' };
    const embeddedKey = r.string();
    const nsBytes = r.string();
    const reserved = r.string();
    const hashAlg = r.string().toString('utf8');
    const sigWire = r.string();
    if (!r.done()) return { ok: false, code: 'malformed-signature' }; // trailing bytes reject
    if (reserved.length !== 0) return { ok: false, code: 'malformed-signature' };
    if (nsBytes.toString('utf8') !== namespace) return { ok: false, code: 'signature-mismatch' };
    if (hashAlg !== 'sha256' && hashAlg !== 'sha512') return { ok: false, code: 'malformed-signature' };

    // The embedded key must BE the saved key (byte-equal blob) — a valid signature by any OTHER key
    // must read as "does not match this key", never as success. DIAGNOSABLE (§3.7): both fingerprints
    // (public, non-secret) are named, so a user whose local key differs from the saved row SEES it.
    const saved = savedKeyBlob(savedPublicKey);
    if (!embeddedKey.equals(saved.blob)) {
      const fp = (b: Buffer) => 'SHA256:' + createHash('sha256').update(b).digest('base64').replace(/=+$/, '');
      // Claim-accurate wording (codex): the embedded blob is REQUEST-supplied and not yet validated, so say
      // what is known — the signature EMBEDS a different key — never "was made by" (a crafted SSHSIG could
      // embed an arbitrary blob).
      return {
        ok: false, code: 'signature-mismatch',
        detail: `the signature embeds a different key (${fp(embeddedKey)}) — this saved key is ${fp(saved.blob)}. Check the -f path: it must point at the private key of THIS saved public key`,
      };
    }
    const parsed = parseSshPublicKeyBlob(saved.blob, saved.type);

    // signed_data = MAGIC || namespace || reserved || hash_alg || H(message)
    const digest = createHash(hashAlg).update(message).digest();
    const signedData = Buffer.concat([
      MAGIC, wireString(nsBytes), wireString(reserved), wireString(Buffer.from(hashAlg)), wireString(digest),
    ]);

    const sr = new Reader(sigWire);
    const sigAlgo = sr.string().toString('utf8');
    const sigBlob = sr.string();
    if (!sr.done()) return { ok: false, code: 'malformed-signature' };

    if (parsed.type === 'ssh-ed25519') {
      if (sigAlgo !== 'ssh-ed25519' || sigBlob.length !== 64) return { ok: false, code: 'signature-mismatch' };
      return cryptoVerify(null, signedData, parsed.key, sigBlob) ? { ok: true } : { ok: false, code: 'signature-mismatch' };
    }
    if (parsed.type === 'ssh-rsa') {
      if (parsed.modulusBits < 2048) return { ok: false, code: 'unsupported-key-type' };
      // rsa-sha2-* ONLY — a legacy `ssh-rsa` (SHA-1) signature algorithm is rejected outright.
      const rsaHash = sigAlgo === 'rsa-sha2-256' ? 'sha256' : sigAlgo === 'rsa-sha2-512' ? 'sha512' : null;
      if (!rsaHash) return { ok: false, code: 'signature-mismatch' };
      return cryptoVerify(rsaHash, signedData, parsed.key, sigBlob) ? { ok: true } : { ok: false, code: 'signature-mismatch' };
    }
    // ECDSA: the signature algorithm must equal the key type (no cross-curve confusion).
    if (sigAlgo !== parsed.type) return { ok: false, code: 'signature-mismatch' };
    const br = new Reader(sigBlob);
    const rr = mpint(br.string());
    const ss = mpint(br.string());
    if (!br.done()) return { ok: false, code: 'malformed-signature' };
    const p1363 = Buffer.concat([fixedWidth(rr, parsed.curveBytes), fixedWidth(ss, parsed.curveBytes)]);
    const okv = cryptoVerify(parsed.hash, signedData, { key: parsed.key, dsaEncoding: 'ieee-p1363' }, p1363);
    return okv ? { ok: true } : { ok: false, code: 'signature-mismatch' };
  } catch (e) {
    if (e instanceof Unsupported) return { ok: false, code: 'unsupported-key-type' };
    return { ok: false, code: 'malformed-signature' };
  }
}

/**
 * Semantic check of a SAVED key row for verification availability (legacy rows passed only the textual
 * grammar): parseable blob + supported type + (RSA) modulus ≥ 2048. Returns null when usable, else the
 * precise unavailability reason (shown in the UI as "verification unavailable — …", never a crash).
 */
export function verificationUnavailableReason(savedPublicKey: string): string | null {
  try {
    const { type, blob } = savedKeyBlob(savedPublicKey);
    const parsed = parseSshPublicKeyBlob(blob, type);
    if (parsed.type === 'ssh-rsa' && parsed.modulusBits < 2048) return 'stored RSA key is smaller than 2048 bits';
    return null;
  } catch (e) {
    if (e instanceof Unsupported) return 'stored key type does not support verification';
    return 'stored key is not a parseable OpenSSH public key';
  }
}
