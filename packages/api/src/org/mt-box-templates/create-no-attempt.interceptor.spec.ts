import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { lastValueFrom, of, throwError } from 'rxjs';
import { hasNoAttemptMarker } from './attempt-marker';
import { CreateNoAttemptInterceptor, markCreateHandlerEntered } from './create-no-attempt.interceptor';

/**
 * A body the global ValidationPipe refuses never reaches the handler, so the service cannot mark it `attempt: 'none'`. The
 * interceptor marks exactly that: a 400 raised BEFORE the handler ran, on a body that carries a request id. Anything the handler
 * (the service, the provisioner) throws is the service's to mark, and a guard refusal is never touched.
 */
const run = async (req: object, outcome: () => ReturnType<typeof throwError>, enterHandler = false) => {
  const ctx = { switchToHttp: () => ({ getRequest: () => req }) } as never;
  const next = { handle: () => { if (enterHandler) markCreateHandlerEntered(req); return outcome(); } };
  return lastValueFrom(new CreateNoAttemptInterceptor().intercept(ctx, next)).then(() => null, (e: unknown) => e);
};

describe('CreateNoAttemptInterceptor', () => {
  it('marks a pipe-stage 400 of a journaled body', async () => {
    const e = await run({ body: { requestId: 'x' } }, () => throwError(() => new BadRequestException(['name must be lowercase'])));
    expect(hasNoAttemptMarker(e)).toBe(true);
    expect((e as BadRequestException).getStatus()).toBe(400);
    expect((e as BadRequestException).getResponse()).toMatchObject({ message: ['name must be lowercase'], attempt: 'none' });
  });

  it('leaves an id-less body alone (there is no journal to end)', async () => {
    const e = await run({ body: { name: 'x' } }, () => throwError(() => new BadRequestException('bad')));
    expect(hasNoAttemptMarker(e)).toBe(false);
  });

  it('never marks what the HANDLER threw — the service owns the marking from there (a post-reservation 400 must keep the journal)', async () => {
    const req = { body: { requestId: 'x' } };
    const e = await run(req, () => throwError(() => new BadRequestException('the provisioner refused after the reservation')), true);
    expect(hasNoAttemptMarker(e)).toBe(false);
  });

  it('never marks a non-400: a guard refusal or a conflict says nothing about whether an attempt exists', async () => {
    expect(hasNoAttemptMarker(await run({ body: { requestId: 'x' } }, () => throwError(() => new ForbiddenException())))).toBe(false);
    expect(hasNoAttemptMarker(await run({ body: { requestId: 'x' } }, () => throwError(() => new ConflictException())))).toBe(false);
  });

  it('passes a success through untouched', async () => {
    const ctx = { switchToHttp: () => ({ getRequest: () => ({ body: {} }) }) } as never;
    await expect(lastValueFrom(new CreateNoAttemptInterceptor().intercept(ctx, { handle: () => of('ok') }))).resolves.toBe('ok');
  });

  it('a body that is not an object (null, an array) does not crash the check', async () => {
    expect(hasNoAttemptMarker(await run({ body: null }, () => throwError(() => new BadRequestException('x'))))).toBe(false);
    expect(hasNoAttemptMarker(await run({}, () => throwError(() => new BadRequestException('x'))))).toBe(false);
  });
});
