import { Inject, Injectable, Logger } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { ExpressTokenError } from './express-token-endpoint.port';
import { requireExpressConfig } from './express-config';
import { EXPRESS_TERMINAL_STATES } from '../../../../contracts/src/m7-express-connect';
import type { OrgContext } from '../org.service';
/**
 * VALUE imports, not `import type` — and the difference is not stylistic here.
 *
 * Nest resolves constructor parameters from runtime metadata that TypeScript only emits for values. Importing
 * these as types compiles perfectly and then fails at boot with "can't resolve dependencies ... argument Function
 * at index [0]", which no unit test can see because a unit test builds the object by hand. This project has
 * recorded that lesson three times; the wiring test beside this file caught the fourth before it shipped.
 */
import { ExpressAttemptRepo } from './express-attempt.repo';
import { EXPRESS_TOKEN_ENDPOINT, type ExpressTokenEndpointPort } from './express-token-endpoint.port';
import { principalObjectIdFromToken } from './express-principal';
import { CryptoService } from '../../crypto/crypto.service';

/** What the broker could not do, told apart because an operator does different things about each. */
export type BrokerFailure =
  /** Nothing is held for this attempt — the customer has not completed the exchange. */
  | 'no-token'
  /** Held, expired, and no refresh token to mint a new one. The customer signs in again. */
  | 'expired-no-refresh'
  /** Microsoft refused the refresh. The customer revoked us, or the grant was removed. NOT retryable. */
  | 'revoked'
  /** Something transient — Microsoft unreachable, a timeout. Retrying is reasonable. */
  | 'unavailable';

export class BrokerError extends Error {
  constructor(readonly failure: BrokerFailure, message: string) { super(message); }
}

/**
 * Turns stored ciphertext into a usable bearer token — the ONE place that does.
 *
 * WHY IT IS ONE PLACE. Decryption is the moment a stored credential becomes a live one, and the number of files
 * that can perform that step is the honest measure of this feature's blast radius. Keeping it here means the ARM
 * adapter — the file that actually talks to the network — never holds the key and never sees ciphertext.
 *
 * THE REVOCATION PATH LIVES HERE TOO, and it is the control the owner's refresh-token decision most needs. A
 * refresh token keeps minting access until somebody stops it, so the case where Microsoft REFUSES to mint is not
 * an error to retry past: it is a customer who has revoked us, or a grant that has been removed, and the right
 * response is to stop asking and make it visible. Retrying quietly would turn a revoked customer into a stream of
 * failures nobody reads.
 */
@Injectable()
export class ExpressTokenBroker {
  private readonly log = new Logger(ExpressTokenBroker.name);

  /** A minute of headroom: a token that expires mid-request is the same problem as one that expired before it. */
  private static readonly SKEW_MS = 60_000;

  constructor(
    private readonly attempts: ExpressAttemptRepo,
    // An INTERFACE has no runtime identity, so this one is injected by its token rather than by its type.
    @Inject(EXPRESS_TOKEN_ENDPOINT) private readonly tokens: ExpressTokenEndpointPort,
    private readonly crypto: CryptoService,
  ) {}

  /**
   * A bearer token for this attempt, refreshing it if necessary.
   *
   * Returns the token; never returns the refresh token, and never returns ciphertext. The caller gets the least
   * it can do the job with.
   */
  async bearerFor(ctx: OrgContext, attemptId: string): Promise<string> {
    const doc = await this.attempts.get(ctx, attemptId);
    if (!doc || EXPRESS_TERMINAL_STATES.includes(doc.state) || doc.state === 'cancellation-requested' ||
        doc.operation?.cancellationRequested || (doc.expiresAt && doc.expiresAt.getTime() <= Date.now())) {
      throw new BrokerError('no-token', 'this connection attempt no longer authorizes token use');
    }
    const held = doc.azureToken;
    if (!held) throw new BrokerError('no-token', 'no Azure authorisation is held for this attempt');
    if (held.expiresAt.getTime() - Date.now() > ExpressTokenBroker.SKEW_MS) return this.crypto.decrypt(held.accessEnc);
    if (!held.refreshEnc) throw new BrokerError('expired-no-refresh', 'the administrator must authorize this attempt again');
    const tenantId = doc.consentedTenantId ?? doc.codeRequest?.expectedTenantId;
    if (!tenantId || tenantId === 'organizations') throw new BrokerError('no-token', 'no verified tenant to refresh against');
    const owner = randomBytes(24).toString('hex');
    const generation = doc.generation ?? 0;
    if (!await this.attempts.claimRefresh(ctx, attemptId, generation, owner)) {
      throw new BrokerError('unavailable', 'authorization refresh already in progress or superseded');
    }
    try {
      const grant = await this.tokens.refresh(tenantId, this.crypto.decrypt(held.refreshEnc));
      const stored = await this.attempts.storeAzureToken(ctx, attemptId, {
        accessEnc: this.crypto.encrypt(grant.accessToken),
        refreshEnc: grant.refreshToken ? this.crypto.encrypt(grant.refreshToken) : held.refreshEnc,
        expiresAt: grant.expiresAt, scope: grant.scope,
      }, generation, owner);
      if (!stored) throw new BrokerError('no-token', 'authorization changed before the refreshed token could be stored');
      return grant.accessToken;
    } catch (err) {
      if (err instanceof BrokerError) throw err;
      if (err instanceof ExpressTokenError && err.kind === 'revoked') {
        // Only invalidate the generation that was actually refused. A concurrent new code exchange survives.
        await this.attempts.clearTokens(ctx, attemptId, generation, owner);
        throw new BrokerError('revoked', 'the administrator must authorize this attempt again');
      }
      throw new BrokerError('unavailable', 'Microsoft could not refresh the authorization; retry later');
    } finally {
      await this.attempts.releaseRefresh(ctx, attemptId, owner);
    }
  }

  /**
   * OUR OWN service principal's object id in the directory this attempt consented in.
   *
   * This is the `principalId` a role assignment names — the identity RECEIVING the access — and it is not the
   * administrator whose token does the writing. Confusing the two is not a subtle bug: it would grant a
   * customer's own administrator a role in their own subscription, report the connection as successful, and
   * authorise us nothing.
   *
   * It is fetched rather than stored, and deliberately not cached. The value is stable, but caching it would mean
   * holding a per-tenant identity in memory across a re-consent, and the cost of getting it is one token request
   * on a path that runs once per connection.
   *
   * NOT DERIVED FROM THE ADMINISTRATOR'S TOKEN, which is the tempting shortcut: that token's `oid` is theirs.
   * `principalObjectIdFromToken` refuses a delegated token outright for exactly that reason.
   */
  async principalIdFor(ctx: OrgContext, attemptId: string): Promise<string> {
    const doc = await this.attempts.get(ctx, attemptId);
    const tenantId = doc?.consentedTenantId ?? doc?.codeRequest?.expectedTenantId;
    if (!tenantId) throw new BrokerError('no-token', 'the attempt does not name a directory to identify ourselves in');

    let grant;
    try {
      grant = await this.tokens.appToken(tenantId);
    } catch (err) {
      // Same split as the refresh above, and for the same reason: unreachable is not refused, and only one of
      // them means asking again is pointless.
      if (err instanceof ExpressTokenError && err.kind === 'unavailable') {
        throw new BrokerError('unavailable', 'could not reach Microsoft to identify this application');
      }
      throw new BrokerError('revoked', 'Microsoft would not issue a token for this application in that directory');
    }

    const read = principalObjectIdFromToken(grant.accessToken, { tenantId, clientId: requireExpressConfig().clientId });
    if (!read.ok) throw new BrokerError('no-token', read.reason);
    return read.principalObjectId;
  }
}
