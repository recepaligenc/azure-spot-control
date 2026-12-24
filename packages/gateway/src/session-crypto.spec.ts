import { createSessionCrypto, parseSessionKeyring } from './session-crypto';

const first = Buffer.alloc(32, 1).toString('base64');
const second = Buffer.alloc(32, 2).toString('base64');
describe('gateway session encryption keyring', () => {
  it.each([undefined, '{}', '{', JSON.stringify({ activeKid: 'a', keys: { a: 'short' } }), JSON.stringify({ activeKid: 'missing', keys: { a: first } }), JSON.stringify({ activeKid: 'a', keys: { a: first, b: first } })])('fails closed for invalid key configuration', value => {
    expect(() => parseSessionKeyring(value)).toThrow('GATEWAY_SESSION_KEYRING_JSON');
  });
  it('encrypts nondeterministically and decrypts across a process restart', async () => {
    const cfg = { activeKid: 'a', keys: { a: first } };
    const crypto = createSessionCrypto(cfg);
    const one = await crypto.encrypt('secret refresh token');
    const two = await crypto.encrypt('secret refresh token');
    expect(one).not.toContain('secret refresh token');
    expect(one).not.toEqual(two);
    await expect(createSessionCrypto(cfg).decrypt(one)).resolves.toBe('secret refresh token');
  });
  it('rotation reads an old key and writes only the active new key', async () => {
    const old = await createSessionCrypto({ activeKid: 'a', keys: { a: first } }).encrypt('payload');
    const rotated = createSessionCrypto({ activeKid: 'b', keys: { a: first, b: second } });
    await expect(rotated.decrypt(old)).resolves.toBe('payload');
    expect(await rotated.encrypt('payload')).toMatch(/^gw-session:v1:b:/);
    await expect(createSessionCrypto({ activeKid: 'b', keys: { b: second } }).decrypt(old)).rejects.toThrow(/key is unavailable/);
  });
  it('rejects plaintext, unknown version, wrong key and tampered ciphertext without reflecting secrets', async () => {
    const crypto = createSessionCrypto({ activeKid: 'a', keys: { a: first } });
    const encrypted = await crypto.encrypt('PRIVATE');
    for (const bad of ['PRIVATE', encrypted.replace(':v1:', ':v2:'), encrypted.replace(':a:', ':unknown:'), encrypted.slice(0, -8) + 'AAAAAAAA']) {
      await expect(crypto.decrypt(bad)).rejects.toThrow('gateway session ciphertext is invalid or its key is unavailable');
    }
    await expect(createSessionCrypto({ activeKid: 'a', keys: { a: second } }).decrypt(encrypted)).rejects.toThrow(/invalid/);
  });
});
