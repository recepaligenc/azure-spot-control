import { BadRequestException, CanActivate, ExecutionContext, Injectable } from '@nestjs/common';

/**
 * Reject a request body that carries a prototype-pollution key (`__proto__`, `constructor`, `prototype`) at ANY depth, or is
 * nested/wide beyond a sane bound (global §5.1 "unsafe JSON", §5.5 "malicious payload shape → 400, no crash, no leak").
 *
 * WHY A GUARD AND NOT THE DTO. `ValidationPipe`'s `whitelist` cannot see a literal `__proto__` key: class-transformer drops it
 * while building the DTO, so the request would be ACCEPTED with the key silently gone — and a side effect (a saved template)
 * would follow from a payload that tried to poison the object model. A guard runs before any pipe and still sees the raw
 * parsed body, so the refusal happens before anything is written.
 */
export const UNSAFE_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);
export const MAX_BODY_DEPTH = 8;
export const MAX_BODY_NODES = 10_000;

/** The first problem with a parsed JSON value, or null. Iterative, so a hostile depth cannot overflow the stack. */
export function unsafeJsonProblem(root: unknown): string | null {
  const stack: Array<{ v: unknown; depth: number }> = [{ v: root, depth: 0 }];
  let nodes = 0;
  while (stack.length > 0) {
    const { v, depth } = stack.pop() as { v: unknown; depth: number };
    if (v === null || typeof v !== 'object') continue;
    if (++nodes > MAX_BODY_NODES) return 'the request body is too large';
    if (depth > MAX_BODY_DEPTH) return 'the request body is nested too deeply';
    for (const key of Object.getOwnPropertyNames(v)) {
      if (UNSAFE_KEYS.has(key)) return `the request body contains a forbidden key "${key}"`;
      if (Array.isArray(v) && key === 'length') continue;
      stack.push({ v: (v as Record<string, unknown>)[key], depth: depth + 1 });
    }
  }
  return null;
}

@Injectable()
export class UnsafeJsonGuard implements CanActivate {
  canActivate(ctx: ExecutionContext): boolean {
    const req = ctx.switchToHttp().getRequest<{ body?: unknown }>();
    const problem = unsafeJsonProblem(req.body);
    if (problem) throw new BadRequestException(problem);
    return true;
  }
}
