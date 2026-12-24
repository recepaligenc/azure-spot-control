import { BadRequestException } from '@nestjs/common';
import { MAX_BODY_DEPTH, MAX_BODY_NODES, UnsafeJsonGuard, unsafeJsonProblem } from './unsafe-json.guard';

const ctx = (body: unknown) => ({ switchToHttp: () => ({ getRequest: () => ({ body }) }) }) as never;

describe('unsafeJsonProblem — prototype-pollution keys and absurd shapes', () => {
  it.each([
    ['a plain body', '{"a":1,"b":{"c":[1,2,{"d":"x"}]}}'],
    ['an empty object', '{}'],
    ['null members', '{"a":null}'],
    ['an array root', '[1,2,3]'],
  ])('accepts %s', (_n, json) => {
    expect(unsafeJsonProblem(JSON.parse(json))).toBeNull();
  });

  it.each([
    ['a top-level __proto__', '{"a":1,"__proto__":{"polluted":true}}'],
    ['a nested __proto__', '{"a":{"b":{"__proto__":{"x":1}}}}'],
    ['__proto__ inside an array element', '{"a":[{"__proto__":1}]}'],
    ['a constructor key', '{"constructor":{"prototype":{"x":1}}}'],
    ['a prototype key', '{"a":{"prototype":1}}'],
  ])('refuses %s (JSON.parse makes it an OWN property, which is why it can be seen here)', (_n, json) => {
    expect(unsafeJsonProblem(JSON.parse(json))).toMatch(/forbidden key/);
  });

  it('refuses a body nested deeper than the bound, without overflowing the stack', () => {
    let v: unknown = 1;
    for (let i = 0; i < 100_000; i++) v = { a: v };
    expect(unsafeJsonProblem(v)).toMatch(/nested too deeply/);
    let ok: unknown = 1;
    for (let i = 0; i < MAX_BODY_DEPTH; i++) ok = { a: ok };
    expect(unsafeJsonProblem(ok)).toBeNull();
  });

  it('refuses a body with more nodes than the bound', () => {
    const wide = { a: Array.from({ length: MAX_BODY_NODES + 1 }, () => ({})) };
    expect(unsafeJsonProblem(wide)).toMatch(/too large/);
  });

  it('does not confuse benign look-alikes with the forbidden keys', () => {
    expect(unsafeJsonProblem({ proto: 1, constructors: 2, prototypes: 3, __proto: 4 })).toBeNull();
  });

  it.each([[undefined], [null], ['text'], [5], [true]])('a non-object body %j is not a problem here (the DTO pipe judges shape)', (b) => {
    expect(unsafeJsonProblem(b)).toBeNull();
  });
});

describe('UnsafeJsonGuard', () => {
  const guard = new UnsafeJsonGuard();
  it('lets a clean body through and refuses an unsafe one with a 400', () => {
    expect(guard.canActivate(ctx({ name: 'x' }))).toBe(true);
    expect(() => guard.canActivate(ctx(JSON.parse('{"__proto__":{"polluted":true}}')))).toThrow(BadRequestException);
  });
  it('a request with no body (a GET) passes', () => {
    expect(guard.canActivate(ctx(undefined))).toBe(true);
  });
});
