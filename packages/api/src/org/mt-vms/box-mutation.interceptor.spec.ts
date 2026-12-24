/**
 * Every mutating box action registers, THEN checks the delete fence (LIFE-1 Part 2 A2/A4), and the registry and the
 * interceptor share one instance through BoxOperationsModule (CLAUDE.md "composition root").
 */
import { ConflictException, type CallHandler, type ExecutionContext } from '@nestjs/common';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { lastValueFrom, of, throwError } from 'rxjs';
import { BoxActivityRegistry } from './box-activity-registry';
import { BoxMutationInterceptor } from './box-mutation.interceptor';

const ctxFor = (method: string, id = 'b1', orgContext: unknown = { orgId: 'o1' }) =>
  ({ switchToHttp: () => ({ getRequest: () => ({ method, params: { id }, orgContext }) }) }) as unknown as ExecutionContext;

function make(row: unknown = { _id: 'b1' }) {
  const registry = new BoxActivityRegistry();
  const vms = { get: jest.fn(async () => row) };
  return { registry, vms, ic: new BoxMutationInterceptor(registry, vms as never) };
}

describe('BoxMutationInterceptor', () => {
  it('registers BEFORE reading the fence, and ends the registration when the handler completes', async () => {
    const { registry, vms, ic } = make();
    let registeredDuringRead = false;
    vms.get.mockImplementation(async () => { registeredDuringRead = !registry.tryBeginDelete('b1'); return { _id: 'b1' }; });
    const out = await ic.intercept(ctxFor('POST'), { handle: () => of('done') } as CallHandler);
    expect(registeredDuringRead).toBe(true); // a delete could not start once the action had registered
    await expect(lastValueFrom(out)).resolves.toBe('done');
    expect(registry.tryBeginDelete('b1')).toBe(true); // released
  });

  it('ends the registration when the handler fails too', async () => {
    const { registry, ic } = make();
    const out = await ic.intercept(ctxFor('PUT'), { handle: () => throwError(() => new Error('azure said no')) } as CallHandler);
    await expect(lastValueFrom(out)).rejects.toThrow('azure said no');
    expect(registry.tryBeginDelete('b1')).toBe(true);
  });

  it('refuses while a delete of the box runs in this process (409), without touching the store', async () => {
    const { registry, vms, ic } = make();
    registry.tryBeginDelete('b1');
    await expect(ic.intercept(ctxFor('POST'), { handle: () => of(1) } as CallHandler)).rejects.toBeInstanceOf(ConflictException);
    expect(vms.get).not.toHaveBeenCalled();
  });

  it('refuses while the durable fence is set (a delete from before a restart), and releases its registration', async () => {
    const { registry, ic } = make({ _id: 'b1', deleting: 'op_9' });
    const handle = jest.fn(() => of(1));
    await expect(ic.intercept(ctxFor('POST'), { handle } as CallHandler)).rejects.toThrow(/being deleted/);
    expect(handle).not.toHaveBeenCalled();
    expect(registry.tryBeginDelete('b1')).toBe(true);
  });

  it.each(['GET', 'HEAD', 'DELETE'])('%s passes through unregistered (reads stay readable; Delete registers itself)', async (m) => {
    const { registry, vms, ic } = make({ _id: 'b1', deleting: 'op_9' });
    registry.tryBeginDelete('b1');
    const out = await ic.intercept(ctxFor(m), { handle: () => of('r') } as CallHandler);
    await expect(lastValueFrom(out)).resolves.toBe('r');
    expect(vms.get).not.toHaveBeenCalled();
  });
});

describe('the box-activity registry has ONE provider', () => {
  it('only BoxOperationsModule provides BoxActivityRegistry or BoxDeleteExecutor (a local copy would see nothing)', () => {
    const src = join(__dirname, '..', '..');
    const modules: string[] = [];
    const walk = (dir: string) => {
      for (const n of readdirSync(dir)) {
        const p = join(dir, n);
        if (statSync(p).isDirectory()) walk(p);
        else if (n.endsWith('.module.ts')) modules.push(p);
      }
    };
    walk(src);
    const providing = modules.filter((f) => {
      const text = readFileSync(f, 'utf8');
      const providers = /providers:\s*\[([\s\S]*?)\]/.exec(text)?.[1] ?? '';
      return /\bBoxActivityRegistry\b|\bBoxDeleteExecutor\b/.test(providers);
    });
    expect(providing.map((f) => f.slice(src.length + 1))).toEqual(['org/mt-vms/box-operations.module.ts']);
  });
});
