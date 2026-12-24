import { createWebCryptoAdapter, type CryptoAdapter } from 'connect-mongo';

export interface SessionKeyring { activeKid: string; keys: Record<string, string> }
const PREFIX = 'gw-session:v1:';
const KID = /^[A-Za-z0-9_-]{1,32}$/;

/** Strict schema; errors deliberately contain no input or key material. Cookie signing uses a DIFFERENT key. */
export function parseSessionKeyring(raw: string | undefined): SessionKeyring {
  const invalid = () => new Error('gateway config: GATEWAY_SESSION_KEYRING_JSON must contain an activeKid and 1–8 distinct 32-byte base64 keys');
  if (!raw || raw.length > 8192) throw invalid();
  let value: unknown;
  try { value = JSON.parse(raw); } catch { throw invalid(); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid();
  const { activeKid, keys } = value as Record<string, unknown>;
  if (typeof activeKid !== 'string' || !KID.test(activeKid) || !keys || typeof keys !== 'object' || Array.isArray(keys)) throw invalid();
  const entries = Object.entries(keys);
  if (entries.length < 1 || entries.length > 8 || !Object.hasOwn(keys, activeKid)) throw invalid();
  const seen = new Set<string>();
  for (const [kid, key] of entries) {
    if (!KID.test(kid) || typeof key !== 'string' || !/^[A-Za-z0-9+/]{43}=$/.test(key) || Buffer.from(key, 'base64').length !== 32 || Buffer.from(key, 'base64').toString('base64') !== key || seen.has(key)) throw invalid();
    seen.add(key);
  }
  return { activeKid, keys: Object.fromEntries(entries) as Record<string, string> };
}

/** Versioned envelope over connect-mongo's maintained AES-GCM adapter. No plaintext fallback. */
export function createSessionCrypto(keyring: SessionKeyring): CryptoAdapter {
  const checked = parseSessionKeyring(JSON.stringify(keyring));
  const adapters = new Map(Object.entries(checked.keys).map(([kid, key]) => [kid, createWebCryptoAdapter({ secret: Buffer.from(key, 'base64') })]));
  return {
    async encrypt(plaintext: string): Promise<string> {
      const kid = checked.activeKid;
      return `${PREFIX}${kid}:${await adapters.get(kid)!.encrypt(JSON.stringify({ kid, plaintext }))}`;
    },
    async decrypt(ciphertext: string): Promise<string> {
      try {
        if (typeof ciphertext !== 'string' || !ciphertext.startsWith(PREFIX)) throw new Error();
        const rest = ciphertext.slice(PREFIX.length);
        const split = rest.indexOf(':');
        const kid = rest.slice(0, split);
        const adapter = adapters.get(kid);
        if (split < 1 || !adapter) throw new Error();
        const result: unknown = JSON.parse(await adapter.decrypt(rest.slice(split + 1)));
        if (!result || typeof result !== 'object' || (result as { kid?: unknown }).kid !== kid || typeof (result as { plaintext?: unknown }).plaintext !== 'string') throw new Error();
        return (result as { plaintext: string }).plaintext;
      } catch { throw new Error('gateway session ciphertext is invalid or its key is unavailable'); }
    },
  };
}

export function isSessionCiphertext(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith(PREFIX);
}
