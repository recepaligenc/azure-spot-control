import { BadRequestException, Injectable } from '@nestjs/common';
import { verifyIdToken } from '../../auth/oidc/id-token-validator';
import { EntraJwksFetcher } from './entra-jwks.fetcher';
import { requireExpressConfig } from './express-config';
import { isLoginHint } from './express-code-exchange';

/**
 * Reads the DIRECTORY out of a Microsoft identity token — the one fact the sign-in leg exists to learn.
 *
 * SEPARATE FROM THE SERVICE ON PURPOSE. The express service orchestrates a state machine; fetching signing keys and
 * verifying a JWS is a different concern with a different failure mode, and keeping it out means the service can be
 * tested without any crypto or network at all (it takes this as a function).
 *
 * IT REUSES THE EXISTING VALIDATOR rather than parsing the token itself. `verifyIdToken` already pins RS256,
 * selects the key by `kid`, checks issuer/audience/nonce/expiry — every one of which is a way in if skipped. A
 * second, simpler implementation here would be a second chance to get one of them wrong.
 */
@Injectable()
export class ExpressTokenReader {
  constructor(private readonly jwksFetcher: EntraJwksFetcher) {}

  /**
   * Verify the token and return its `tid`.
   *
   * The issuer template is checked against the token's OWN `tid` — which is exactly right here: we do not know the
   * directory in advance (learning it is the point), so what must hold is that the token says it came from the
   * directory it claims. The `nonce` is what ties it to the sign-in we started; without that, a validly-signed
   * token obtained elsewhere would pass.
   */
  async tenantFrom(idToken: string, expectedNonce: string): Promise<string> {
    return (await this.identityFrom(idToken, expectedNonce)).tid;
  }

  /**
   * The directory plus the sign-in name Microsoft verified, for routing the NEXT leg (W5, 2026-10-04). The name is
   * only ever used as a `login_hint`, never as identity — the next callback is verified on its own.
   */
  async routingFrom(idToken: string, expectedNonce: string): Promise<{ tid: string; loginHint?: string }> {
    const identity = await this.identityFrom(idToken, expectedNonce);
    return { tid: identity.tid, ...(identity.loginHint ? { loginHint: identity.loginHint } : {}) };
  }

  async identityFrom(idToken: string, expectedNonce: string): Promise<{ tid: string; oid: string; loginHint?: string }> {
    const clientId = requireExpressConfig().clientId;
    if (!clientId) throw new BadRequestException('express connect is not configured: EXPRESS_APP_CLIENT_ID is unset.');

    /**
     * Its OWN fetcher, not `EntraOidcProvider` — that one's `getJwks()` is a deliberate stub for the gated user-SSO
     * work, and reusing it meant every sign-in failed verification with nothing in the log to explain it. A JWKS
     * document is public, so fetching it un-gates nothing.
     */
    const jwks = await this.jwksFetcher.get();
    const identity = verifyIdToken({
      idToken,
      jwks,
      expectedClientId: clientId,
      expectedIssuerTemplate: 'https://login.microsoftonline.com/{tenantid}/v2.0',
      expectedNonce,
    });
    return { tid: identity.tid, oid: identity.oid, ...(identity.loginName && isLoginHint(identity.loginName) ? { loginHint: identity.loginName } : {}) };
  }
}
