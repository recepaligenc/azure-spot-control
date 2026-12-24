import { canonicalJson, payloadHash } from './payload-hash';
import { nameKey, REQUEST_ID_RE, templateNameError, TEMPLATE_NAME_RE } from './template-name';

describe('payloadHash — the replay identity of a payload', () => {
  it('is independent of key order at every depth', () => {
    expect(payloadHash({ a: 1, b: { c: [1, { y: 2, x: 1 }], d: null } })).toBe(payloadHash({ b: { d: null, c: [1, { x: 1, y: 2 }] }, a: 1 }));
  });

  it('differs when any value differs (a different payload is a different request)', () => {
    const base = { boxId: 'b', name: 'n', dataDiskChoice: 'keep' };
    expect(payloadHash(base)).not.toBe(payloadHash({ ...base, dataDiskChoice: 'delete' }));
    expect(payloadHash(base)).not.toBe(payloadHash({ ...base, name: 'm' }));
  });

  it('keeps array order (a list is ordered)', () => {
    expect(payloadHash({ a: [1, 2] })).not.toBe(payloadHash({ a: [2, 1] }));
  });

  it('treats an undefined member as absent, but null as a value', () => {
    expect(payloadHash({ a: 1, b: undefined })).toBe(payloadHash({ a: 1 }));
    expect(payloadHash({ a: 1, b: null })).not.toBe(payloadHash({ a: 1 }));
  });

  // the standing hostile table (global §1.6): NaN, ±infinity, wrong types are REFUSED, never silently turned into null
  it.each([[NaN], [Infinity], [-Infinity]])('refuses the non-finite number %s (JSON would make it null)', (n) => {
    expect(() => canonicalJson({ size: n })).toThrow(TypeError);
  });
  it.each([[() => 1], [Symbol('x')], [10n]])('refuses an unhashable value', (v) => {
    expect(() => canonicalJson({ v })).toThrow(TypeError);
  });

  it('distinguishes 0, false, empty string and empty collections (legitimate values, not absence)', () => {
    const hashes = [0, false, '', [], {}, null].map((v) => payloadHash({ v }));
    expect(new Set(hashes).size).toBe(hashes.length);
  });

  it('does not let a key containing the separators spell another payload', () => {
    expect(payloadHash({ 'a:1,"b"': 2 })).not.toBe(payloadHash({ a: 1, b: 2 }));
  });
});

describe('template name and request id grammar', () => {
  it.each(['a', 'dev-box-1', 'x'.repeat(64), '0', 'a-b-c'])('accepts %s', (n) => {
    expect(templateNameError(n)).toBeNull();
  });
  it.each(['', 'A', 'Dev', 'x'.repeat(65), 'a b', 'a_b', 'a.b', 'é', '../x', '__proto__', 'a\u0000b', 'a\nb'])('refuses %j', (n) => {
    expect(templateNameError(n)).not.toBeNull();
  });
  it.each([[null], [undefined], [1], [{}], [['a']]])('refuses a non-string name %j', (n) => {
    expect(templateNameError(n)).toBe('name must be text');
  });
  it('compares names lower-cased', () => {
    expect(nameKey('abc')).toBe('abc');
    expect(TEMPLATE_NAME_RE.test(nameKey('Abc'))).toBe(true); // the KEY is what is unique, and it is lower-case by construction
  });
  it('accepts a UUID request id and refuses look-alikes', () => {
    expect(REQUEST_ID_RE.test('3f2b8c1e-4d5a-4b6c-8d7e-9f0a1b2c3d4e')).toBe(true);
    for (const bad of ['', 'not-a-uuid', '3f2b8c1e4d5a4b6c8d7e9f0a1b2c3d4e', '3f2b8c1e-4d5a-4b6c-8d7e-9f0a1b2c3d4e-extra', '3f2b8c1e-4d5a-0b6c-8d7e-9f0a1b2c3d4e']) {
      expect(REQUEST_ID_RE.test(bad)).toBe(false);
    }
  });
});
