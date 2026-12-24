import { createHash, generateKeyPairSync, sign as cryptoSign, type KeyObject } from 'node:crypto';

/**
 * Hermetic ed25519 SSHSIG signer for e2e (no ssh-keygen dependency at test time — the DIFFERENTIAL
 * coverage against real OpenSSH output lives in ssh-sig.spec.ts's committed fixtures). Produces the
 * exact PROTOCOL.sshsig envelope the W2 verifier pins: magic SSHSIG · v1 · embedded key · namespace ·
 * empty reserved · sha512 · ssh-ed25519 raw signature.
 */
const wireString = (b: Buffer): Buffer => {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(b.length, 0);
  return Buffer.concat([len, b]);
};
const u32 = (n: number): Buffer => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n, 0);
  return b;
};

export interface TestSshKey {
  /** The `ssh-ed25519 <base64> <comment>` line to save via the API. */
  publicKeyLine: string;
  /** Produce an armored SSHSIG over `payload` under `namespace`. */
  sign: (payload: string, namespace?: string) => string;
}

export function makeEd25519Signer(comment = 'e2e@possession'): TestSshKey {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const jwk = publicKey.export({ format: 'jwk' }) as { x: string };
  const raw = Buffer.from(jwk.x, 'base64url'); // 32-byte public key
  const blob = Buffer.concat([wireString(Buffer.from('ssh-ed25519')), wireString(raw)]);
  return {
    publicKeyLine: `ssh-ed25519 ${blob.toString('base64')} ${comment}`,
    sign: (payload: string, namespace = 'azure-spot-vm/key-possession/v1') =>
      armor(signEnvelope(privateKey, blob, payload, namespace)),
  };
}

function signEnvelope(privateKey: KeyObject, blob: Buffer, payload: string, namespace: string): Buffer {
  const ns = Buffer.from(namespace);
  const reserved = Buffer.alloc(0);
  const hashAlg = Buffer.from('sha512');
  const digest = createHash('sha512').update(Buffer.from(payload)).digest();
  const signedData = Buffer.concat([
    Buffer.from('SSHSIG'), wireString(ns), wireString(reserved), wireString(hashAlg), wireString(digest),
  ]);
  const rawSig = cryptoSign(null, signedData, privateKey); // ed25519: 64 bytes
  const sigWire = Buffer.concat([wireString(Buffer.from('ssh-ed25519')), wireString(rawSig)]);
  return Buffer.concat([
    Buffer.from('SSHSIG'), u32(1), wireString(blob), wireString(ns), wireString(reserved),
    wireString(hashAlg), wireString(sigWire),
  ]);
}

function armor(raw: Buffer): string {
  const b64 = raw.toString('base64').match(/.{1,70}/g)!.join('\n');
  return `-----BEGIN SSH SIGNATURE-----\n${b64}\n-----END SSH SIGNATURE-----`;
}
