import { ExpressTokenError } from './express-token-endpoint.port';
import { ExpressTokenBroker, BrokerError } from './express-token-broker';
import type { OrgContext } from '../org.service';

/**
 * The broker is where stored ciphertext becomes a live credential, and where a revoked customer is recognised.
 * Both are worth testing closely: the first is this feature's blast radius, the second is the control the owner's
 * refresh-token decision most depends on.
 */
const ctx = { orgId: 'oeng' } as OrgContext;
const ATT = 'att-1';
const NOW = Date.now();
beforeAll(()=>Object.assign(process.env,{EXPRESS_CLIENT_ID:'client',EXPRESS_APP_CLIENT_ID:'client',EXPRESS_CLIENT_SECRET:'secret',EXPRESS_CODE_REDIRECT_URI:'https://app.example/code',EXPRESS_CONSENT_REDIRECT_URI:'https://app.example/consent'}));
const OUR_PRINCIPAL = 'bbbbbbbb-2222-3333-4444-555555555555';
const jwt = (claims: Record<string, unknown>): string =>
  ['h', Buffer.from(JSON.stringify(claims)).toString('base64url'), 's'].join('.');

function harness(over: { token?: unknown; refresh?: jest.Mock; appToken?: jest.Mock } = {}) {
  const stored: Record<string, unknown> = {
    generation:1,state:'granting',
    _id: ATT, consentedTenantId: 'tenant-1', codeRequest: null,
    azureToken: over.token !== undefined ? over.token : {
      accessEnc: 'enc:access', refreshEnc: 'enc:refresh',
      expiresAt: new Date(NOW + 3_600_000), scope: 'https://management.azure.com/user_impersonation',
    },
  };
  const attempts = {
    get: jest.fn(async () => ({ ...stored })),
    storeAzureToken: jest.fn(async (_c: unknown, _id: string, t: unknown) => { stored.azureToken = t; return true; }),
    clearTokens: jest.fn(async () => { stored.azureToken = null; }),
    claimRefresh:jest.fn(async()=>true), releaseRefresh:jest.fn(async()=>undefined),
  };
  const refresh = over.refresh ?? jest.fn(async () => ({
    accessToken: 'fresh-access', refreshToken: 'fresh-refresh',
    expiresAt: new Date(NOW + 3_600_000), scope: 'https://management.azure.com/user_impersonation',
  }));
  const appToken = over.appToken ?? jest.fn(async () => ({
    accessToken: jwt({idtyp:'app',oid:OUR_PRINCIPAL,tid:'tenant-1',appid:'client',aud:'https://management.azure.com/'}),
    refreshToken: null, expiresAt: new Date(NOW + 3_600_000), scope: 'https://management.azure.com/.default',
  }));
  const tokens = { redeem: jest.fn(), refresh, appToken };
  const crypto = {
    ready: true,
    encrypt: jest.fn((p: string) => `enc:${p}`),
    decrypt: jest.fn((c: string) => c.replace(/^enc:/, '')),
  };
  return { broker: new ExpressTokenBroker(attempts as never, tokens as never, crypto as never), attempts, tokens, crypto, stored };
}

describe('a token that is still good is simply used', () => {
  it('decrypts and returns it, without asking Microsoft for anything', async () => {
    const h = harness();
    expect(await h.broker.bearerFor(ctx, ATT)).toBe('access');
    expect(h.tokens.refresh).not.toHaveBeenCalled();
  });

  it('refreshes a token about to expire WITHIN the request — a minute of headroom', async () => {
    // A token that expires halfway through the ARM call is the same problem as one that expired before it.
    const h = harness({ token: {
      accessEnc: 'enc:nearly-dead', refreshEnc: 'enc:refresh',
      expiresAt: new Date(NOW + 30_000), scope: 's',
    } });
    expect(await h.broker.bearerFor(ctx, ATT)).toBe('fresh-access');
    expect(h.tokens.refresh).toHaveBeenCalledTimes(1);
  });
});

describe('refreshing', () => {
  it('stores the fresh tokens so the next call does not refresh again', async () => {
    const h = harness({ token: { accessEnc: 'enc:old', refreshEnc: 'enc:refresh', expiresAt: new Date(NOW - 1), scope: 's' } });
    await h.broker.bearerFor(ctx, ATT);
    expect(h.stored.azureToken).toMatchObject({ accessEnc: 'enc:fresh-access', refreshEnc: 'enc:fresh-refresh' });
  });

  it('KEEPS the existing refresh token when Entra returned no new one', async () => {
    // Entra does not always rotate it, and discarding ours would end the chain for no reason.
    const h = harness({
      token: { accessEnc: 'enc:old', refreshEnc: 'enc:the-original', expiresAt: new Date(NOW - 1), scope: 's' },
      refresh: jest.fn(async () => ({ accessToken: 'a', refreshToken: null, expiresAt: new Date(NOW + 3_600_000), scope: 's' })),
    });
    await h.broker.bearerFor(ctx, ATT);
    expect((h.stored.azureToken as { refreshEnc: string }).refreshEnc).toBe('enc:the-original');
  });

  it('never returns the refresh token to the caller — only the bearer it needs', async () => {
    const h = harness({ token: { accessEnc: 'enc:old', refreshEnc: 'enc:refresh', expiresAt: new Date(NOW - 1), scope: 's' } });
    expect(await h.broker.bearerFor(ctx, ATT)).toBe('fresh-access');
  });
});

describe('the revocation path — the control the refresh-token decision most needs', () => {
  it('treats a REFUSAL as final, forgets the credential, and says the customer may have revoked us', async () => {
    // A refusal means the refresh token no longer works. Retrying past it turns a revoked customer into a quiet
    // stream of failures nobody reads, and keeps a credential that cannot work but can still be stolen.
    const h = harness({
      token: { accessEnc: 'enc:old', refreshEnc: 'enc:refresh', expiresAt: new Date(NOW - 1), scope: 's' },
      refresh: jest.fn(async () => { throw new ExpressTokenError('revoked','refused'); }),
    });

    const err = await h.broker.bearerFor(ctx, ATT).catch((e: BrokerError) => e);

    expect((err as BrokerError).failure).toBe('revoked');
    expect(h.attempts.clearTokens).toHaveBeenCalled();
    expect(h.stored.azureToken).toBeNull();
  });

  it('treats UNREACHABLE as transient and keeps the credential — nothing is known about it', async () => {
    const h = harness({
      token: { accessEnc: 'enc:old', refreshEnc: 'enc:refresh', expiresAt: new Date(NOW - 1), scope: 's' },
      refresh: jest.fn(async () => { throw new Error('could not reach Microsoft to exchange the code (timed out)'); }),
    });

    const err = await h.broker.bearerFor(ctx, ATT).catch((e: BrokerError) => e);

    expect((err as BrokerError).failure).toBe('unavailable');
    // The distinction that matters: a network blip must not destroy a working credential.
    expect(h.attempts.clearTokens).not.toHaveBeenCalled();
    expect(h.stored.azureToken).not.toBeNull();
  });
});

describe('what it refuses to guess', () => {
  it('says so plainly when nothing is held', async () => {
    const h = harness({ token: null });
    const err = await h.broker.bearerFor(ctx, ATT).catch((e: BrokerError) => e);
    expect((err as BrokerError).failure).toBe('no-token');
  });

  it('says the customer must sign in again when it is expired with no refresh token', async () => {
    const h = harness({ token: { accessEnc: 'enc:old', refreshEnc: null, expiresAt: new Date(NOW - 1), scope: 's' } });
    const err = await h.broker.bearerFor(ctx, ATT).catch((e: BrokerError) => e);
    expect((err as BrokerError).failure).toBe('expired-no-refresh');
    expect(h.tokens.refresh).not.toHaveBeenCalled();
  });
});

/**
 * The identity a role assignment will NAME. Getting this wrong writes real access in a customer's subscription
 * for the wrong principal, so each case below is a way that could happen.
 */
describe('identifying OURSELVES in a customer\'s directory', () => {
  it('reads our principal id out of an application token, in the directory the consent happened in', async () => {
    const h = harness();
    expect(await h.broker.principalIdFor(ctx, ATT)).toBe(OUR_PRINCIPAL);
    expect(h.tokens.appToken).toHaveBeenCalledWith('tenant-1');
  });

  it('never uses the ADMINISTRATOR\'s stored token for this', async () => {
    // Theirs is the token that does the WRITING. Its `oid` is the administrator, and using it would grant the
    // customer's own administrator a role in their own subscription while reporting success.
    const h = harness();
    await h.broker.principalIdFor(ctx, ATT);
    expect(h.crypto.decrypt).not.toHaveBeenCalled();
  });

  it('REFUSES a delegated token even though Microsoft answered successfully', async () => {
    const h = harness({
      appToken: jest.fn(async () => ({
        accessToken: jwt({ oid: 'cccccccc-3333-3333-3333-333333333333', upn: 'admin@customer.example' }),
        refreshToken: null, expiresAt: new Date(NOW + 3_600_000), scope: 's',
      })),
    });
    await expect(h.broker.principalIdFor(ctx, ATT)).rejects.toThrow(/identity|match|signed-in person/);
  });

  it('tells UNREACHABLE from REFUSED, because only one of them is worth asking again', async () => {
    const unreachable = harness({ appToken: jest.fn(async () => { throw new ExpressTokenError('unavailable', 'provider timed out'); }) });
    await expect(unreachable.broker.principalIdFor(ctx, ATT)).rejects.toMatchObject({ failure: 'unavailable' });

    const refused = harness({ appToken: jest.fn(async () => { throw new Error('invalid_client'); }) });
    await expect(refused.broker.principalIdFor(ctx, ATT)).rejects.toMatchObject({ failure: 'revoked' });
  });

  it('refuses when the attempt names no directory, rather than guessing one', async () => {
    const h = harness();
    h.attempts.get = jest.fn(async () => ({ _id: ATT, consentedTenantId: null, codeRequest: null })) as never;
    await expect(h.broker.principalIdFor(ctx, ATT)).rejects.toBeInstanceOf(BrokerError);
  });
});

 it('never publishes a refreshed token rejected by storage after cancellation',async()=>{
 const h=harness({token:{accessEnc:'enc:old',refreshEnc:'enc:r',expiresAt:new Date(NOW-1),scope:'s'}});
 h.attempts.storeAzureToken.mockResolvedValue(false);
 await expect(h.broker.bearerFor(ctx,ATT)).rejects.toMatchObject({failure:'no-token'});
 });
 it('refuses fresh tokens on an abandoned attempt',async()=>{const h=harness();h.stored.state='abandoned';await expect(h.broker.bearerFor(ctx,ATT)).rejects.toMatchObject({failure:'no-token'});expect(h.crypto.decrypt).not.toHaveBeenCalled();});
 it('a losing refresh claim makes no provider call',async()=>{const h=harness({token:{accessEnc:'enc:x',refreshEnc:'enc:r',expiresAt:new Date(NOW-1),scope:'s'}});h.attempts.claimRefresh.mockResolvedValue(false);await expect(h.broker.bearerFor(ctx,ATT)).rejects.toMatchObject({failure:'unavailable'});expect(h.tokens.refresh).not.toHaveBeenCalled();});
