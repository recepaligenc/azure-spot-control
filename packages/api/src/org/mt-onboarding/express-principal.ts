/**
 * PURE (§3.6) — WHOSE identity a role assignment should be written for, read from a token we obtained ourselves.
 *
 * THE PROBLEM. An ARM role assignment names a `principalId`: the object id of the service principal receiving the
 * access. Ours is created in the customer's directory when their administrator consents, and it is DIFFERENT in
 * every tenant — so it cannot be configured, and it is not in the administrator's delegated token (that token's
 * `oid` is the administrator).
 *
 * THE OBVIOUS ANSWER, AND WHY IT IS NOT USED. Microsoft Graph will tell us, via a `servicePrincipals(appId=…)`
 * self-lookup. But Graph is a second host, which means a second place a customer's token could be sent, and the
 * repository has exactly one sanctioned token sink for precisely that reason. It would also widen what the consent
 * screen asks a customer to approve, to obtain a fact we can already have.
 *
 * WHAT IS USED INSTEAD. A client-credentials token for the customer's tenant — our own application authenticating
 * as itself. Its `oid` IS our service principal's object id in that directory, by definition of the claim. This
 * costs no extra consent (the application is already consented to, which is what created the principal) and needs
 * no new destination.
 *
 * WHY READING A CLAIM WITHOUT VERIFYING A SIGNATURE IS CORRECT HERE, since that is normally the mistake. Signature
 * verification answers "did the party I trust issue this?" — a question about a token somebody ELSE handed us. This
 * token was fetched by us, over TLS, from Microsoft's token endpoint, moments earlier, using our own client secret.
 * There is no untrusted party in the path to authenticate. What the function below defends against is not forgery
 * but MALFORMATION: a response shape that is not what we expect must not become a principal id.
 *
 * AND THE CONSEQUENCE OF GETTING IT WRONG IS WHY IT IS STRICT. A wrong `oid` writes a real role assignment granting
 * a real principal access to a customer's machines — the wrong one. So anything that is not unmistakably a single
 * GUID claim is refused rather than salvaged.
 */

/** A GUID, and nothing that merely contains one — the anchors matter, see the extraction note below. */
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export type PrincipalRead =
  | { ok: true; principalObjectId: string }
  | { ok: false; reason: string };

/**
 * Our service principal's object id in the token's tenant.
 *
 * Deliberately returns a verdict rather than throwing: every failure below is a legitimate state a deployment can
 * be in, and the caller has to be able to say WHICH one to an operator.
 */
export function principalObjectIdFromToken(accessToken: unknown, expected?: { tenantId: string; clientId: string }): PrincipalRead {
  if (typeof accessToken !== 'string' || accessToken.trim() === '') {
    return { ok: false, reason: 'no token to read the identity from' };
  }

  // A JWT is three dot-separated segments. Anything else is not one, and guessing at a two- or four-part string
  // would mean picking a segment by position from a shape we do not recognise.
  const parts = accessToken.split('.');
  if (parts.length !== 3) return { ok: false, reason: 'the token is not in the expected format' };

  let payload: unknown;
  try {
    // base64url, which is NOT base64: '-' and '_' replace '+' and '/', and the padding is dropped. Node accepts
    // the 'base64url' encoding directly, so no hand-rolled substitution can get it subtly wrong.
    payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch {
    // The message is not echoed. A parse error's text quotes the input, and that input is a token.
    return { ok: false, reason: 'the token could not be read' };
  }

  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    return { ok: false, reason: 'the token did not carry the expected details' };
  }

  const claims = payload as Record<string, unknown>;
  if ('scp' in claims) return { ok: false, reason: 'delegated token cannot identify an application principal' };
  if (expected && (claims.tid !== expected.tenantId || (claims.appid ?? claims.azp) !== expected.clientId ||
      !['https://management.azure.com/', 'https://management.azure.com', 'https://management.core.windows.net/', '797f4846-ba00-4fd7-ba43-dac1f8f63013'].includes(String(claims.aud)))) {
    return { ok: false, reason: 'application token tenant, client or resource does not match this connection' };
  }

  /**
   * The token must be an APPLICATION token, not a user's.
   *
   * This is the check that makes the whole approach safe. Handed a delegated token by mistake, `oid` would be a
   * perfectly well-formed GUID belonging to the administrator — and we would grant a customer's own administrator
   * a role in their own subscription while believing we had granted it to ourselves. The connection would then
   * appear to succeed and authorise us nothing.
   *
   * Entra marks an app-only token by an `idtyp` of `app`; where that claim is absent, the absence of any user
   * claim says the same thing. Both are accepted, and a token carrying a user identity is refused outright.
   */
  const userish = ['upn', 'preferred_username', 'unique_name', 'name', 'email'].filter((k) => k in claims);
  if (userish.length > 0) {
    return { ok: false, reason: 'that token belongs to a signed-in person, not to this application' };
  }
  const idtyp = claims.idtyp;
  if (idtyp !== undefined && idtyp !== 'app') {
    return { ok: false, reason: 'that token belongs to a signed-in person, not to this application' };
  }

  const oid = claims.oid;
  if (typeof oid !== 'string') return { ok: false, reason: 'the token carries no identity for this application' };
  /**
   * Matched WHOLE, never extracted from. A pattern without anchors would happily pull a GUID out of a longer
   * string, and the value it produced would be well-formed, plausible, and not the id we were given.
   */
  const trimmed = oid.trim().toLowerCase();
  if (!GUID.test(trimmed)) return { ok: false, reason: 'the identity in the token is not in the expected form' };

  return { ok: true, principalObjectId: trimmed };
}
