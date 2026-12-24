import { principalObjectIdFromToken } from './express-principal';

/**
 * Every case here is a way a wrong principal id could reach an ARM role assignment. That is not a cosmetic
 * failure: it writes real access into a customer's subscription for a real identity that is not ours.
 */
const OID = 'aaaaaaaa-1111-2222-3333-444444444444';

const jwt = (claims: Record<string, unknown>): string => [
  Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url'),
  Buffer.from(JSON.stringify(claims)).toString('base64url'),
  'signature-we-deliberately-do-not-check',
].join('.');

describe('reading our own principal id out of an application token', () => {
  it('returns the oid of an app-only token', () => {
    expect(principalObjectIdFromToken(jwt({ idtyp: 'app', oid: OID, appid: 'x' })))
      .toEqual({ ok: true, principalObjectId: OID });
  });

  it('accepts a token with no idtyp claim, provided nothing says a person is behind it', () => {
    // Not every issuer stamps idtyp. Refusing on its absence alone would break the ordinary case.
    expect(principalObjectIdFromToken(jwt({ oid: OID, appid: 'x' })).ok).toBe(true);
  });

  it('normalises casing, because the assignment id derivation is case-insensitive and the two must agree', () => {
    const r = principalObjectIdFromToken(jwt({ idtyp: 'app', oid: OID.toUpperCase() }));
    expect(r).toEqual({ ok: true, principalObjectId: OID });
  });
});

describe('the refusals — each one prevents a real, wrong role assignment', () => {
  it('REFUSES a delegated token, even though its oid is a perfectly good GUID', () => {
    // The dangerous case: this would grant the customer's own administrator a role in their own subscription
    // while we believed we had granted it to ourselves. The connection would look successful and authorise nothing.
    for (const userClaim of ['upn', 'preferred_username', 'unique_name', 'name', 'email']) {
      const r = principalObjectIdFromToken(jwt({ oid: OID, [userClaim]: 'admin@customer.example' }));
      expect(r.ok).toBe(false);
      expect((r as { reason: string }).reason).toMatch(/signed-in person/);
    }
  });

  it('REFUSES an explicit non-app idtyp', () => {
    expect(principalObjectIdFromToken(jwt({ idtyp: 'user', oid: OID })).ok).toBe(false);
  });

  it('refuses an oid that is not a whole GUID, rather than extracting one from it', () => {
    // An unanchored pattern would pull the GUID out of each of these and produce a well-formed, plausible, wrong id.
    for (const oid of [`prefix-${OID}`, `${OID}-suffix`, `  ${OID} extra`, OID.slice(0, -1), '', '   ']) {
      expect(principalObjectIdFromToken(jwt({ idtyp: 'app', oid })).ok).toBe(false);
    }
  });

  it('refuses an oid that is present and correctly shaped but the wrong TYPE', () => {
    for (const oid of [null, 42, true, [OID], { id: OID }]) {
      expect(principalObjectIdFromToken(jwt({ idtyp: 'app', oid })).ok).toBe(false);
    }
  });

  it('refuses a token that is absent, empty, or not three segments', () => {
    for (const t of [null, undefined, '', '   ', 'not-a-jwt', 'a.b', 'a.b.c.d', 42, {}]) {
      expect(principalObjectIdFromToken(t).ok).toBe(false);
    }
  });

  it('refuses a payload that is not a JSON object', () => {
    for (const body of ['"a string"', '[1,2]', 'null', '42', 'not json at all']) {
      const token = ['h', Buffer.from(body).toString('base64url'), 's'].join('.');
      expect(principalObjectIdFromToken(token).ok).toBe(false);
    }
  });

  it('never puts the token, or a parser\'s account of it, into the reason', () => {
    // The reason reaches a log and an operator. A parse error's text quotes its input, and that input is a token.
    const token = ['h', Buffer.from('{bad json').toString('base64url'), 's'].join('.');
    const r = principalObjectIdFromToken(token);
    expect(r.ok).toBe(false);
    expect((r as { reason: string }).reason).not.toContain(token);
    expect((r as { reason: string }).reason).not.toMatch(/JSON|position|Unexpected/i);
  });
});
