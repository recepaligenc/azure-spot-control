import { createHmac } from 'node:crypto';
import {
  presentedStaticSecret,
  verifyStaticSecret,
  verifyRelayHmac,
  verifyEntraClaims,
  type EntraClaims,
  type EntraPin,
} from './ingest-auth';

describe('verifyStaticSecret — timing-safe static per-source secret (authMode eventgrid-secret, design §4.1)', () => {
  it('accepts the exact secret', () => {
    expect(verifyStaticSecret('s3cret-value', 's3cret-value')).toBe(true);
  });

  it('rejects a wrong secret', () => {
    expect(verifyStaticSecret('s3cret-value', 'wrong')).toBe(false);
  });

  it('rejects a missing / empty presented secret (fail closed)', () => {
    expect(verifyStaticSecret('s3cret-value', '')).toBe(false);
    expect(verifyStaticSecret('s3cret-value', undefined)).toBe(false);
  });

  it('rejects when the expected secret is blank (a misconfigured source can never match anything)', () => {
    expect(verifyStaticSecret('', 'anything')).toBe(false);
    expect(verifyStaticSecret('', '')).toBe(false);
  });

  it('rejects a length-mismatched secret without leaking via timing (constant-time path)', () => {
    expect(verifyStaticSecret('short', 'a-much-longer-presented-secret')).toBe(false);
  });
});

describe('verifyRelayHmac — one HMAC over the delivery time and the body (authMode hmac-relay only, SEC-P2-017)', () => {
  const KEY = 'relay-shared-key';
  const TIME = '1798243200';
  const BODY = Buffer.from('{"events":[{"id":"evt-1"}]}', 'utf8');
  // the signed text is written out here, not taken from the code, so that this pins what a sender must compute
  const sign = (time: string, body: Buffer, key = KEY) =>
    'v2=' + createHmac('sha256', key).update(Buffer.concat([Buffer.from(`v2.${time}.`), body])).digest('hex');
  const good = sign(TIME, BODY);

  it('accepts a correct signature over the time and the raw body', () => {
    expect(verifyRelayHmac(BODY, TIME, good, KEY)).toBe(true);
  });

  it('refuses a time that was changed after signing', () => {
    expect(verifyRelayHmac(BODY, '1798243201', good, KEY)).toBe(false);
  });

  it('refuses a changed body and a wrong key', () => {
    expect(verifyRelayHmac(Buffer.from('{"events":[{"id":"evt-TAMPERED"}]}'), TIME, good, KEY)).toBe(false);
    expect(verifyRelayHmac(BODY, TIME, good, 'wrong-key')).toBe(false);
    expect(verifyRelayHmac(BODY, TIME, sign(TIME, BODY, ''), '')).toBe(false);
  });

  it('refuses the old v1 form, which did not cover the time', () => {
    const hex = createHmac('sha256', KEY).update(BODY).digest('hex');
    expect(verifyRelayHmac(BODY, TIME, `v1=${hex}`, KEY)).toBe(false);
    expect(verifyRelayHmac(BODY, TIME, `v2=${hex}`, KEY)).toBe(false);
  });

  it.each([undefined, null, '', 'v2=', 'v2=deadbeef', good.slice(3), good.slice(0, -1)])(
    'refuses a missing, cut or malformed signature (%s)', (signature) => {
      expect(verifyRelayHmac(BODY, TIME, signature, KEY)).toBe(false);
    });

  it.each([undefined, null, '', '0', '-1798243200', '1798243200.5', ' 1798243200', '1798243200\n', '1.8e9', '1798243200, 1798243200', '1798243200000'])(
    'refuses a missing or malformed time even when that exact text was signed (%j)', (time) => {
      expect(verifyRelayHmac(BODY, time, sign(String(time ?? ''), BODY), KEY)).toBe(false);
    });

  it('refuses an empty raw body even when the signature over it is right', () => {
    const empty = Buffer.from('');
    expect(verifyRelayHmac(empty, TIME, sign(TIME, empty), KEY)).toBe(false);
  });
});

describe('verifyEntraClaims — Entra JWT claim validation (authMode eventgrid-entra; codex R2-M3)', () => {
  const PIN: EntraPin = {
    issuer: 'https://login.microsoftonline.com/tenant-1/v2.0',
    tenantId: 'tenant-1',
    audience: 'api://spot-gatekeeper',
    authorizedAppIds: ['eventgrid-principal-1'],
  };
  function claims(over: Partial<EntraClaims> = {}): EntraClaims {
    return {
      iss: PIN.issuer,
      tid: PIN.tenantId,
      aud: PIN.audience,
      azp: 'eventgrid-principal-1',
      appid: 'eventgrid-principal-1',
      exp: Math.floor(Date.now() / 1000) + 600,
      ...over,
    };
  }

  it('accepts a valid token: right issuer, tenant, audience, authorized sender, not expired', () => {
    expect(verifyEntraClaims(claims(), PIN, Date.now())).toEqual({ ok: true });
  });

  it('rejects a wrong audience (the classic confused-deputy / token-from-another-app)', () => {
    expect(verifyEntraClaims(claims({ aud: 'api://some-other-app' }), PIN, Date.now())).toEqual({
      ok: false,
      reason: 'audience',
    });
  });

  it('rejects a wrong issuer', () => {
    expect(verifyEntraClaims(claims({ iss: 'https://evil.example/v2.0' }), PIN, Date.now())).toEqual({
      ok: false,
      reason: 'issuer',
    });
  });

  it('rejects a wrong tenant', () => {
    expect(verifyEntraClaims(claims({ tid: 'tenant-2' }), PIN, Date.now())).toEqual({ ok: false, reason: 'tenant' });
  });

  it('rejects an EXPIRED token', () => {
    expect(verifyEntraClaims(claims({ exp: Math.floor(Date.now() / 1000) - 10 }), PIN, Date.now())).toEqual({
      ok: false,
      reason: 'expired',
    });
  });

  it('rejects a VALID-audience token from an UNAUTHORIZED principal (codex R2-M3 — the key fix)', () => {
    expect(verifyEntraClaims(claims({ azp: 'attacker-app', appid: 'attacker-app' }), PIN, Date.now())).toEqual({
      ok: false,
      reason: 'unauthorized-sender',
    });
  });

  it('accepts when the authorized sender is identified by appid (azp absent)', () => {
    expect(verifyEntraClaims(claims({ azp: undefined, appid: 'eventgrid-principal-1' }), PIN, Date.now())).toEqual({
      ok: true,
    });
  });

  it('rejects when neither azp nor appid is present (cannot prove the sender — fail closed)', () => {
    expect(verifyEntraClaims(claims({ azp: undefined, appid: undefined }), PIN, Date.now())).toEqual({
      ok: false,
      reason: 'unauthorized-sender',
    });
  });
});

describe('presentedStaticSecret — the secret arrives under the old or the new header name (OSS-P2-005 wave 4a, W4a-8)', () => {
  it.each([
    ['the old header', { 'x-spot-secret': 's' }],
    ['the new header', { 'x-idlezero-secret': 's' }],
    ['both, equal', { 'x-spot-secret': 's', 'x-idlezero-secret': 's' }],
  ])('%s is read', (_label, headers) => expect(presentedStaticSecret(headers)).toBe('s'));

  it.each([
    ['both, different', { 'x-spot-secret': 's', 'x-idlezero-secret': 't' }],
    ['the old one doubled', { 'x-spot-secret': ['s', 's'] }],
    ['the new one doubled next to a good old one', { 'x-spot-secret': 's', 'x-idlezero-secret': ['s', 's'] }],
    ['none', {}],
  ])('%s gives no secret, so the event is refused', (_label, headers) => {
    expect(presentedStaticSecret(headers as never)).toBeUndefined();
    expect(verifyStaticSecret('s', presentedStaticSecret(headers as never))).toBe(false);
  });
});
