import { AuthController } from './auth.controller';
import { ServiceUnavailableException } from '@nestjs/common';

describe('logout persistence result', () => {
  it('does not clear the cookie or report success when session destruction fails; a retry succeeds', async () => {
    const cache = { evictSession: jest.fn() };
    const controller = new AuthController(undefined as never, undefined as never, undefined as never, undefined as never, undefined as never, undefined as never, cache as never);
    const destroy = jest.fn().mockImplementationOnce(cb => cb(new Error('store unavailable'))).mockImplementationOnce(cb => cb());
    const req = { sessionID: 'session-a', session: { destroy } }, res = { clearCookie: jest.fn() };
    await expect(controller.logout(req as never, res as never)).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(res.clearCookie).not.toHaveBeenCalled();
    await controller.logout(req as never, res as never);
    expect(res.clearCookie).toHaveBeenCalledWith('idlezero.sid');
    expect(cache.evictSession).toHaveBeenCalledWith('session-a');
  });
});
