import { Injectable } from '@nestjs/common';
import { readTokenResponse, codeScopes, type TokenGrant } from './express-code-exchange';
import { requireExpressConfig } from './express-config';

export class ExpressTokenError extends Error {
  constructor(readonly kind: 'revoked' | 'unavailable' | 'invalid', message: string) { super(message); }
}

/** What the caller must supply to redeem a code. The client SECRET is fetched inside — never passed through a route. */
export interface CodeRedemption {
  tenantId: string;
  code: string;
  codeVerifier: string;
  redirectUri: string;
}

/**
 * The seam that talks to Microsoft's token endpoint.
 *
 * A PORT rather than a direct call, for the reason every other external dependency here is one: the decisions
 * around it — which callback to trust, what to store, when to forget it — are the parts worth testing, and they
 * cannot be tested against a real Microsoft. The adapter is the only piece that needs a network.
 */
export const EXPRESS_TOKEN_ENDPOINT = Symbol('EXPRESS_TOKEN_ENDPOINT');

export interface ExpressTokenEndpointPort {
  /** Exchange an authorization code for tokens. Throws with a SAFE message; never echoes Microsoft's description. */
  redeem(input: CodeRedemption): Promise<TokenGrant>;
  /** Routing proof only: discard any access/refresh token and never publish it as an ARM grant. */
  redeemIdentity(input: CodeRedemption): Promise<{ idToken: string }>;
  /** Mint a fresh access token from a stored refresh token. */
  refresh(tenantId: string, refreshToken: string): Promise<TokenGrant>;
  /**
   * A token for OUR OWN application in a customer's tenant — no administrator involved.
   *
   * It exists for one job: its `oid` claim is our service principal's object id in that directory, which is the
   * `principalId` a role assignment has to name. That id differs per tenant, so it cannot be configured, and the
   * administrator's own token cannot supply it (that token's `oid` is the administrator — the exact confusion
   * `principalObjectIdFromToken` refuses).
   *
   * It asks Microsoft for nothing the customer has not already approved: consenting to the application is what
   * created the principal, and issuing a token to it is not the same as authorising it to do anything.
   */
  appToken(tenantId: string): Promise<TokenGrant>;
}

/**
 * The REAL adapter — and it is deliberately the only file in this feature that performs a network call.
 *
 * IT REFUSES TO RUN WITHOUT A CONFIGURED CLIENT SECRET rather than falling back to anything. A fallback here would
 * be the worst possible default: the flow would appear to work while obtaining nothing, and the failure would
 * surface as a confusing ARM 401 several steps later.
 */
@Injectable()
export class EntraTokenEndpoint implements ExpressTokenEndpointPort {
  async redeemIdentity(input: CodeRedemption): Promise<{ idToken: string }> {
    const response = await this.request(input.tenantId, {
      grant_type: 'authorization_code', code: input.code, code_verifier: input.codeVerifier,
      redirect_uri: input.redirectUri, scope: codeScopes('identity'),
    });
    if (!response || typeof response !== 'object' || typeof response.id_token !== 'string' || !response.id_token.trim()) {
      throw new ExpressTokenError('invalid', 'Microsoft returned no identity proof');
    }
    return { idToken: response.id_token };
  }

  async redeem(input: CodeRedemption): Promise<TokenGrant> {
    return this.post(input.tenantId, {
      grant_type: 'authorization_code',
      code: input.code,
      code_verifier: input.codeVerifier,
      redirect_uri: input.redirectUri,
      scope: codeScopes(),
    });
  }

  async refresh(tenantId: string, refreshToken: string): Promise<TokenGrant> {
    return this.post(tenantId, {
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      scope: codeScopes(),
    });
  }

  async appToken(tenantId: string): Promise<TokenGrant> {
    /**
     * `.default` rather than a named scope, because a client-credentials grant has no user to consent on the spot:
     * it asks for whatever the application was already granted in that directory. Asking for ARM's audience is
     * deliberate even though authorisation is exactly what we are about to go and create — issuance and
     * authorisation are different things, and the token is issued regardless. We read one claim from it.
     */
    return this.post(tenantId, {
      grant_type: 'client_credentials',
      scope: 'https://management.azure.com/.default',
    });
  }

  private async post(tenantId: string, fields: Record<string, string>): Promise<TokenGrant> {
    const response = await this.request(tenantId, fields);
    const parsed = readTokenResponse(response, Date.now());
    if (!parsed.ok) throw new ExpressTokenError('invalid', parsed.reason);
    return parsed.grant;
  }

  private async request(tenantId: string, fields: Record<string, string>): Promise<Record<string, unknown> | null> {
    const { clientId, clientSecret } = requireExpressConfig();

    const body = new URLSearchParams({ ...fields, client_id: clientId, client_secret: clientSecret });
    let res: Response;
    try {
      res = await fetch(`https://login.microsoftonline.com/${encodeURIComponent(tenantId)}/oauth2/v2.0/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body,
        redirect: 'error',
        signal: AbortSignal.timeout(8000), // never hang a customer's browser on Microsoft's edge (§3.4)
      });
    } catch (err) {
      /**
       * The transport failure is reported by KIND, not by message. A fetch error's text can carry the URL and
       * whatever a hostile endpoint put in it, and this string ends up in an exception whose stack the platform
       * logs in full — so echoing it makes an outside party an author of our logs (review, 2026-09-10). The name
       * is enough to tell a timeout from a DNS failure, which is what an operator actually needs here.
       */
      const kind = (err as Error)?.name === 'TimeoutError' ? 'timed out' : 'failed';
      throw new ExpressTokenError('unavailable', `could not reach Microsoft to exchange the code (${kind})`);
    }

    // The response is JUDGED, not trusted — `readTokenResponse` decides what is usable, including the shapes that
    // are present and correctly typed and still unusable. A non-2xx still carries Entra's `error`, which that
    // function reports without echoing the attacker-influencable description.
    const response = await res.json().catch(() => null) as Record<string, unknown> | null;
    if (res.status === 429 || res.status >= 500) throw new ExpressTokenError('unavailable', 'Microsoft token service is temporarily unavailable');
    if (!res.ok) {
      const revoked = response?.error === 'invalid_grant' || response?.error === 'interaction_required';
      throw new ExpressTokenError(revoked ? 'revoked' : 'invalid', 'Microsoft refused the token request');
    }
    return response;
  }
}

/**
 * The default in every build that has not configured a client: REFUSES, loudly.
 *
 * Modelled on `MockedExpressArmPort`, which refuses its write for the same reason spelled out there — a fake
 * success is the worst default, because the wizard would report a connection that authorises nothing and the lie
 * would only surface at the first real operation. A refusal is a bad experience; a false success is a bad system.
 */
@Injectable()
export class UnconfiguredTokenEndpoint implements ExpressTokenEndpointPort {
  private refuse(): never {
    throw new Error('the express code exchange is not configured in this deployment');
  }

  async redeem(): Promise<TokenGrant> { return this.refuse(); }
  async redeemIdentity(): Promise<{ idToken: string }> { return this.refuse(); }
  async refresh(): Promise<TokenGrant> { return this.refuse(); }
  async appToken(): Promise<TokenGrant> { return this.refuse(); }
}
