import { BadRequestException, CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';
import { catchError, type Observable, throwError } from 'rxjs';
import { withNoAttempt } from './attempt-marker';

/**
 * THE `attempt: 'none'` MARKER FOR A BODY THAT NEVER REACHED THE HANDLER (design §3.2, R4-04/R5-03).
 *
 * `MtVmsService.createServer` marks the rejections it raises itself before the reservation. A DTO that fails validation is
 * refused by the global `ValidationPipe` BEFORE the handler runs, so the service never sees it — and an unmarked 400 would
 * KEEP the client's create journal for a request that provably created nothing. This interceptor marks exactly those: a
 * 400 raised while the request was still in the pipe stage of a body that carries a request id.
 *
 * "Still in the pipe stage" is known, not guessed: the handler calls `markCreateHandlerEntered(req)` as its first statement,
 * so anything thrown after that (the service, the provisioner) is never touched here. 401/403 from the guards are not
 * marked either — a guard refusal says nothing about whether an earlier attempt exists (design §3.2).
 */
const entered = new WeakSet<object>();

/** Call as the FIRST statement of the create handler: from here on the service owns the marking. */
export function markCreateHandlerEntered(req: object): void {
  entered.add(req);
}

@Injectable()
export class CreateNoAttemptInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const req = context.switchToHttp().getRequest<{ body?: { requestId?: unknown } }>();
    return next.handle().pipe(
      catchError((err: unknown) => {
        const journaled = typeof req.body?.requestId === 'string';
        if (journaled && !entered.has(req) && err instanceof BadRequestException) return throwError(() => withNoAttempt(err));
        return throwError(() => err);
      }),
    );
  }
}
