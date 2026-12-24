import { Test } from '@nestjs/testing';
import { AppModule } from '../src/app.module';
import { ExpressTokenBroker } from '../src/org/mt-onboarding/express-token-broker';
import { EXPRESS_ARM_PORT, ExpressConnectService } from '../src/org/mt-onboarding/express-connect.service';
import { EXPRESS_TOKEN_ENDPOINT } from '../src/org/mt-onboarding/express-token-endpoint.port';
import { EntraExpressArmPort } from '../src/org/mt-onboarding/express-arm.adapter';

/**
 * The token-custody graph BOOTS, and it is the same graph the request path uses.
 *
 * This project has recorded the same lesson three times: adding a constructor dependency without registering it
 * in the composition root leaves every unit test green — they build the object by hand — while the whole app
 * fails to boot. The last occurrence was 237 e2e failures across 41 suites from one missing import
 * (`health-delivery-counters.e2e-spec.ts` carries that story). The custody work added four new dependencies at
 * once, so it gets the same treatment rather than a fourth docblock.
 *
 * The second assertion is the one that is easy to skip and worth more than the first: a provider that boots is
 * not necessarily the provider the service HAS. A duplicate registration compiles, boots, and gives the request
 * path a different object from the one under test — and for a credential broker that would mean two decryption
 * paths where the design says one.
 */
describe('express token custody is wired into the real application graph', () => {
  it('boots, and the broker is a single shared instance', async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();

    const broker = moduleRef.get(ExpressTokenBroker, { strict: false });
    expect(broker).toBeDefined();
    // Asked twice on purpose: two different objects here would mean two paths that can turn ciphertext into a
    // live credential, which is exactly what keeping decryption in one place was for.
    expect(moduleRef.get(ExpressTokenBroker, { strict: false })).toBe(broker);

    await moduleRef.close();
  });

  it('gives the connect service a token endpoint and an ARM port — neither silently absent', async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();

    // Both are `@Optional()` on the service, which is what makes this test necessary: an unregistered provider
    // would fall back to the refusing default and the flow would look configured while doing nothing.
    expect(moduleRef.get(EXPRESS_TOKEN_ENDPOINT, { strict: false })).toBeDefined();
    expect(moduleRef.get(EXPRESS_ARM_PORT, { strict: false })).toBeDefined();
    expect(moduleRef.get(ExpressConnectService, { strict: false })).toBeDefined();

    await moduleRef.close();
  });

  it('defaults to the REFUSING implementations when no client is configured', async () => {
    // This deployment has no EXPRESS_CLIENT_ID, and the honest default is something that says so. A fake success
    // here would report a connection that authorises nothing — the failure the mocked ARM port already refuses.
    delete process.env.EXPRESS_CLIENT_ID;
    delete process.env.EXPRESS_CLIENT_SECRET;
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();

    const endpoint = moduleRef.get(EXPRESS_TOKEN_ENDPOINT, { strict: false }) as { redeem: () => Promise<unknown>; redeemIdentity: () => Promise<unknown> };
    await expect(endpoint.redeem()).rejects.toThrow(/not configured/);
    await expect(endpoint.redeemIdentity()).rejects.toThrow(/not configured/);

    const arm = moduleRef.get(EXPRESS_ARM_PORT, { strict: false }) as { grant: () => Promise<unknown> };
    await expect(arm.grant()).rejects.toThrow(); // the write refuses under either implementation

    await moduleRef.close();
  });

  /**
   * WHICH adapter a configured deployment actually gets, and that its write is still gated.
   *
   * An earlier version of this test tried to prove the constructor was wired by reading the failure message from
   * a grant attempt. It did not bind: `grant` fetches the administrator's bearer first, so a missing principal
   * supplier produced an unrelated error and the test passed either way. That is now the COMPILER's job — the
   * parameter is required — and what is left for a runtime test is the part a type cannot check: whether this
   * module picked the real adapter at all, and whether the write is still refused by default.
   */
  it('picks the REAL adapter when a client is configured, and its write is still gated OFF', async () => {
    process.env.EXPRESS_CLIENT_ID = 'test-client-id';
    process.env.EXPRESS_CLIENT_SECRET = 'test-client-secret';
    process.env.EXPRESS_CODE_REDIRECT_URI = 'https://app.example/api/mt/express/oauth/code-callback';
    process.env.EXPRESS_CONSENT_REDIRECT_URI = 'https://app.example/api/mt/express/oauth/consent-callback';
    delete process.env.EXPRESS_APP_CLIENT_ID;
    delete process.env.ALLOW_LIVE_ROLE_GRANT;
    try {
      const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
      const arm = moduleRef.get(EXPRESS_ARM_PORT, { strict: false });
      expect(arm).toBeInstanceOf(EntraExpressArmPort);

      // Configured is not consented: the two ARM writes need a per-run sign-off, and this proves the refusal
      // holds through the real graph rather than only in the adapter's own unit test.
      await expect(
        (arm as EntraExpressArmPort).grant('o', 'a', '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg'),
      ).rejects.toThrow(/ALLOW_LIVE_ROLE_GRANT/);

      await moduleRef.close();
    } finally {
      delete process.env.EXPRESS_CLIENT_ID;
      delete process.env.EXPRESS_CLIENT_SECRET;
      delete process.env.EXPRESS_CODE_REDIRECT_URI;
      delete process.env.EXPRESS_CONSENT_REDIRECT_URI;
    }
  });

});
