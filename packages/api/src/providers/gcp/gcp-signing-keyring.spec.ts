import { createPublicKey, generateKeyPairSync } from 'node:crypto';
import { calculateJwkThumbprint } from 'jose';
import { gcpSigningConfigurationMetadata, parseGcpSigningKeyring } from './gcp-signing-keyring';
const issuer = 'https://issuer.example/gcp';
const pair = () => generateKeyPairSync('ec', { namedCurve: 'P-256' });
const a = pair(), b = pair();
const pem = (key = a.privateKey) => key.export({ format: 'pem', type: 'pkcs8' }).toString();
const old = { kid: 'old', privateKeyPem: pem() }, next = { kid: 'next', privateKeyPem: pem(b.privateKey) };
const ring = () => ({ v: 1, defaultKid: 'old', legacyKid: 'old', keys: [old, next] });
const env = (value: unknown = ring()): NodeJS.ProcessEnv => ({ GCP_WIF_ISSUER: issuer, GCP_WIF_SIGNING_KEYRING_JSON: JSON.stringify(value) });
describe('bounded GCP signing keyring config', () => {
  it('exports the sorted public union with RFC7638 thumbprints, never private material', async () => {
    const parsed = parseGcpSigningKeyring(env())!;
    expect(parsed.publicJwks.keys.map(k => k.kid)).toEqual(['next', 'old']);
    expect(parsed.keys.get('old')!.thumbprint).toBe(await calculateJwkThumbprint(parsed.keys.get('old')!.publicJwk));
    const output = JSON.stringify(gcpSigningConfigurationMetadata(env()));
    expect(output).not.toMatch(/PRIVATE KEY|privateKey|"d"/);
    expect(output).toContain('"canSign":true');
    expect(JSON.stringify(parsed.publicJwks)).not.toMatch(/PRIVATE KEY|"d"/);
    expect(parseGcpSigningKeyring(env({ ...ring(), keys: [next, old], defaultKid: 'next' }))!.publicDigest).toBe(parsed.publicDigest);
  });
  it('supports exact legacy compatibility and rejects conflicting canonical-plus-legacy configs', () => {
    const legacy = { GCP_WIF_ISSUER: issuer, GCP_WIF_KEY_ID: 'old', GCP_WIF_SIGNING_KEY_PEM: pem() };
    expect(parseGcpSigningKeyring(legacy)).toMatchObject({ source: 'legacy', defaultKid: 'old', legacyKid: 'old' });
    expect(parseGcpSigningKeyring({ ...legacy, ...env() })).toMatchObject({ source: 'keyring' });
    expect(() => parseGcpSigningKeyring({ ...legacy, ...env(), GCP_WIF_KEY_ID: 'next' })).toThrow(/configuration is invalid/);
    expect(() => parseGcpSigningKeyring({ ...legacy, ...env(), GCP_WIF_SIGNING_KEYRING_JSON: '{' })).toThrow(/configuration is invalid/);
  });
  it('allows public-only retention but not a public-only default or legacy signing key', () => {
    const publicJwk = createPublicKey(b.privateKey).export({ format: 'jwk' });
    const retained = { kid: 'next', publicJwk };
    expect(parseGcpSigningKeyring(env({ ...ring(), keys: [old, retained] }))!.keys.get('next')!.privateKey).toBeNull();
    expect(() => parseGcpSigningKeyring(env({ ...ring(), keys: [old, retained], defaultKid: 'next' }))).toThrow();
    expect(() => parseGcpSigningKeyring(env({ ...ring(), keys: [old, retained], legacyKid: 'next' }))).toThrow();
  });
  it('rejects noncanonical coordinate padding bits and sorts public kids independently of locale', () => {
    const publicJwk = b.publicKey.export({ format: 'jwk' });
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const x = publicJwk.x!;
    const altered = x.slice(0, -1) + alphabet[alphabet.indexOf(x.at(-1)!) + 1];
    expect(Buffer.from(altered, 'base64url')).toEqual(Buffer.from(x, 'base64url'));
    expect(() => parseGcpSigningKeyring(env({ ...ring(), keys: [old, { kid: 'next', publicJwk: { ...publicJwk, x: altered } }] }))).toThrow();
    const c = pair();
    const parsed = parseGcpSigningKeyring(env({ v: 1, defaultKid: 'Z', keys: [
      { ...old, kid: 'Z' }, { ...next, kid: 'a' }, { kid: '_', privateKeyPem: pem(c.privateKey) },
    ] }))!;
    expect(parsed.publicJwks.keys.map(key => key.kid)).toEqual(['Z', '_', 'a']);
  });
  it.each([
    ['empty', { ...ring(), keys: [] }], ['too many', { ...ring(), keys: Array(9).fill(old) }],
    ['duplicate kid', { ...ring(), keys: [old, { ...next, kid: 'old' }] }],
    ['duplicate key material', { ...ring(), keys: [old, { ...old, kid: 'another' }] }],
    ['unknown field', { ...ring(), surprise: 'ignored?' }], ['invalid kid', { ...ring(), keys: [{ ...old, kid: 'bad kid' }] }],
    ['absent default', { ...ring(), defaultKid: 'missing' }],
    ['SEC1', { ...ring(), keys: [{ ...old, privateKeyPem: a.privateKey.export({ format: 'pem', type: 'sec1' }).toString() }] }],
    ['public plus private', { ...ring(), keys: [{ ...old, publicJwk: a.publicKey.export({ format: 'jwk' }) }] }],
    ['private JWK', { ...ring(), keys: [old, { kid: 'next', publicJwk: b.privateKey.export({ format: 'jwk' }) }] }],
  ])('rejects %s without exposing material in the error', (_name, value) => {
    expect(() => parseGcpSigningKeyring(env(value))).toThrow('Google Cloud workload signing configuration is invalid');
    expect(gcpSigningConfigurationMetadata(env(value))).toMatchObject({ configured: true, valid: false, keys: [] });
  });
  it.each(['rsa', 'P-384'])('rejects %s keys consistently', kind => {
    const key = kind === 'rsa' ? generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey : generateKeyPairSync('ec', { namedCurve: kind }).privateKey;
    expect(() => parseGcpSigningKeyring(env({ ...ring(), keys: [{ ...old, privateKeyPem: pem(key) }] }))).toThrow();
  });
  it('rejects oversized input, invalid issuer and reuse of the gateway context key', () => {
    expect(() => parseGcpSigningKeyring({ ...env(), GCP_WIF_SIGNING_KEYRING_JSON: ' '.repeat(65537) })).toThrow();
    for (const value of ['http://issuer.example', 'https://user:secret@issuer.example', issuer + '?q=x', issuer + '/']) {
      expect(() => parseGcpSigningKeyring({ ...env(), GCP_WIF_ISSUER: value })).toThrow();
    }
    expect(() => parseGcpSigningKeyring({ ...env(), GATEWAY_CONTEXT_PUBLIC_KEY: a.publicKey.export({ format: 'pem', type: 'spki' }).toString() })).toThrow();
    expect(parseGcpSigningKeyring({})).toBeNull();
    expect(gcpSigningConfigurationMetadata({})).toMatchObject({ configured: false, valid: false });
  });
});
