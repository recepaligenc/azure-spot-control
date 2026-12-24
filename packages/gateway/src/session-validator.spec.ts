import type { Request } from 'express';
import { makeSessionValidator } from './session-validator';
import { MockOidc } from './oidc-mock';

function fixture(patch: Record<string, unknown> = {}) {
  const destroy = jest.fn((cb: (err?: Error) => void) => cb());
  const req = { session: { userId: 'u1', createdAt: Date.now() - 1000, accessExpiresAt: Date.now() / 1000 + 300, authStrength: 'pwd+2fa', destroy, ...patch } } as unknown as Request;
  return { req, destroy };
}
describe('one session validity policy for BFF and API routes', () => {
  it.each([undefined, NaN, Date.now() - 8 * 86400_000, Date.now() + 86400_000])('rejects invalid or expired absolute creation time', async createdAt => {
    const h = fixture({ createdAt });
    await expect(makeSessionValidator({ require2fa: false }, new MockOidc())(h.req)).rejects.toMatchObject({ statusCode: 401 });
    expect(h.destroy).toHaveBeenCalledTimes(1);
  });
  it('rejects a single-factor session when 2FA is enabled', async () => {
    const h = fixture({ authStrength: 'pwd' });
    await expect(makeSessionValidator({ require2fa: true }, new MockOidc())(h.req)).rejects.toMatchObject({ code: 'two_factor_required' });
  });
  it('coalesces refreshes shared by concurrent session and API requests', async () => {
    const oidc = new MockOidc(); const refresh = jest.spyOn(oidc, 'refresh');
    const validate = makeSessionValidator({ require2fa: false }, oidc);
    const patch = { accessExpiresAt: Date.now() / 1000 - 1, refreshToken: 'valid' };
    await Promise.all([validate(fixture(patch).req), validate(fixture(patch).req)]);
    expect(refresh).toHaveBeenCalledTimes(1);
  });
  it('does not hide store destruction failure behind an authentication error', async () => {
    const h = fixture({ createdAt: 1 }); h.destroy.mockImplementation(cb => cb(new Error('offline')));
    await expect(makeSessionValidator({ require2fa: false }, new MockOidc())(h.req)).rejects.toMatchObject({ statusCode: 503 });
  });
});
