/**
 * The money gate. These are the assertions that stand between a test run and a bill.
 */
import { assertLiveVmCreateAllowed, liveVmCreateAllowed, liveVmCreateTestGate, LiveVmCreateGatedError } from './live-vm-create-gate';
import { AZURE_CALL_INVENTORY } from './azure-call-inventory';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import * as ts from 'typescript';
import { AzureComputeService } from './azure-compute.service';

const withFlag = <T>(value: string | undefined, fn: () => T): T => {
  const prev = process.env.ALLOW_LIVE_VM_CREATE;
  if (value === undefined) delete process.env.ALLOW_LIVE_VM_CREATE;
  else process.env.ALLOW_LIVE_VM_CREATE = value;
  try {
    return fn();
  } finally {
    if (prev === undefined) delete process.env.ALLOW_LIVE_VM_CREATE;
    else process.env.ALLOW_LIVE_VM_CREATE = prev;
  }
};

describe('live VM create gate — default OFF', () => {
  it('is OFF when the flag is absent', () => {
    withFlag(undefined, () => expect(liveVmCreateAllowed()).toBe(false));
  });

  it.each(['false', 'TRUE', '1', 'yes', ''])('is OFF for the near-miss value %p', (v) => {
    // Only the exact string 'true' enables it. `'1'` and `'TRUE'` are what someone types when they are guessing,
    // and a money gate must not open on a guess.
    withFlag(v, () => expect(liveVmCreateAllowed()).toBe(false));
  });

  it('is ON only for exactly "true"', () => {
    withFlag('true', () => expect(liveVmCreateAllowed()).toBe(true));
  });

  it('THROWS a typed error when off — loud, never a silent no-op', () => {
    // A silent skip inside a create path would let the caller believe a VM exists. Loud failure is the only safe
    // behaviour for something that cannot be undone by retrying.
    withFlag(undefined, () => {
      expect(() => assertLiveVmCreateAllowed('createSpotVm')).toThrow(LiveVmCreateGatedError);
    });
  });

  it('the error NAMES the cost components, so the reader knows what would have been billed', () => {
    withFlag(undefined, () => {
      let msg = '';
      try { assertLiveVmCreateAllowed('createSpotVm'); } catch (e) { msg = (e as Error).message; }
      // DOMAIN §3: an estimate that stops at compute is wrong, and a deallocated VM is not free.
      for (const part of ['compute', 'disk', 'public IP', 'network', 'NOT free']) expect(msg).toContain(part);
    });
  });

  it('does not throw when on', () => {
    withFlag('true', () => expect(() => assertLiveVmCreateAllowed('createSpotVm')).not.toThrow());
  });
});

describe('the TEST gate discloses its reason', () => {
  it('a skipped billable test carries WHY, so a green suite is never mistaken for a run one', () => {
    withFlag(undefined, () => {
      const g = liveVmCreateTestGate();
      expect(g.allowed).toBe(false);
      if (!g.allowed) {
        expect(g.reason).toContain('costs money');
        expect(g.reason).toContain('ALLOW_LIVE_VM_CREATE');
      }
    });
  });

  it('allows when the owner enabled it for the run', () => {
    withFlag('true', () => expect(liveVmCreateTestGate().allowed).toBe(true));
  });
});

/**
 * Syntax-aware discovery of billable VM creates (code review 2026-10-23 OCT-R3-02). The earlier checks matched raw
 * text, so a gate call that had been COMMENTED OUT still counted, and a create spelled `beginCreateOrUpdateAndWait`, or
 * with whitespace before the `(`, was invisible. These read the TypeScript syntax tree instead: comments are not in it,
 * and a call is a call however it is spaced.
 *
 * What it recognises: `<x>.virtualMachines.beginCreateOrUpdate(…)` and `…AndWait(…)`, in dotted or `['…']` form, and a
 * destructured `virtualMachines.…(…)`. What it cannot see, stated rather than implied: the operation group bound to
 * another name (`const vms = client.virtualMachines`), a computed method name, or a create reached through `call` or
 * `apply`. The behavioural test below covers the one create that exists today whatever its spelling.
 */
const VM_CREATE_METHODS = new Set(['beginCreateOrUpdate', 'beginCreateOrUpdateAndWait']);

const accessName = (e: ts.Expression): string | undefined => {
  if (ts.isPropertyAccessExpression(e)) return e.name.text;
  if (ts.isElementAccessExpression(e) && ts.isStringLiteralLike(e.argumentExpression)) return e.argumentExpression.text;
  if (ts.isIdentifier(e)) return e.text;
  return undefined;
};

function vmCreateCalls(sf: ts.SourceFile): ts.CallExpression[] {
  const out: ts.CallExpression[] = [];
  const visit = (n: ts.Node): void => {
    if (ts.isCallExpression(n) && (ts.isPropertyAccessExpression(n.expression) || ts.isElementAccessExpression(n.expression))) {
      const method = accessName(n.expression);
      if (method !== undefined && VM_CREATE_METHODS.has(method) && accessName(n.expression.expression) === 'virtualMachines') out.push(n);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

/**
 * The create's nearest enclosing function must be a named method whose body has, as a DIRECT statement before the one
 * holding the create, `assertLiveVmCreateAllowed('<that method>')`. A direct statement cannot be skipped by a branch,
 * and a gate inside a nested callback, a condition or another method does not count.
 */
function ungatedCreates(source: string, fileName = 'fixture.ts'): string[] {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
  const problems: string[] = [];
  for (const call of vmCreateCalls(sf)) {
    const line = sf.getLineAndCharacterOfPosition(call.getStart(sf)).line + 1;
    let fn: ts.Node | undefined = call.parent;
    while (fn && !ts.isFunctionLike(fn)) fn = fn.parent;
    if (!fn || !ts.isMethodDeclaration(fn) || !fn.body || !ts.isIdentifier(fn.name)) {
      problems.push(`line ${line}: the create is not directly inside a named method`);
      continue;
    }
    const name = fn.name.text;
    const statements = fn.body.statements;
    const holder = statements.findIndex((st) => st.getStart(sf) <= call.getStart(sf) && call.end <= st.end);
    const gated = statements.slice(0, holder).some(
      (st) =>
        ts.isExpressionStatement(st) &&
        ts.isCallExpression(st.expression) &&
        ts.isIdentifier(st.expression.expression) &&
        st.expression.expression.text === 'assertLiveVmCreateAllowed' &&
        st.expression.arguments.length === 1 &&
        ts.isStringLiteralLike(st.expression.arguments[0]) &&
        (st.expression.arguments[0] as ts.StringLiteralLike).text === name,
    );
    if (!gated) problems.push(`line ${line}: ${name}() reaches a VM create without assertLiveVmCreateAllowed('${name}') as an earlier direct statement`);
  }
  return problems;
}

describe('the syntax-aware create detector itself (OCT-R3-02) — each counterexample the text scan missed', () => {
  const wrap = (body: string): string => `class S {\n  async createX(a: any) {\n${body}\n  }\n}\n`;
  const count = (src: string): number => vmCreateCalls(ts.createSourceFile('f.ts', src, ts.ScriptTarget.ES2022, true)).length;

  it.each([
    ['dotted', 'await c.virtualMachines.beginCreateOrUpdate(rg, n, {});'],
    ['AndWait', 'await c.virtualMachines.beginCreateOrUpdateAndWait(rg, n, {});'],
    ['whitespace before the paren', 'await c.virtualMachines.beginCreateOrUpdate (rg, n, {});'],
    ['split over lines', 'await c\n      .virtualMachines\n      .beginCreateOrUpdate(rg, n, {});'],
    ['element access', "await c['virtualMachines']['beginCreateOrUpdate'](rg, n, {});"],
    ['destructured group', 'const { virtualMachines } = c; await virtualMachines.beginCreateOrUpdate(rg, n, {});'],
  ])('finds a create spelled %s', (_label, body) => {
    expect(count(wrap(body))).toBe(1);
  });

  it('does NOT count other operation groups or a name inside a string or comment', () => {
    expect(count(wrap("await c.disks.beginCreateOrUpdate(rg, n, {}); const s = 'virtualMachines.beginCreateOrUpdate('; // c.virtualMachines.beginCreateOrUpdate(x)"))).toBe(0);
  });

  it('a gated create passes', () => {
    expect(ungatedCreates(wrap("    assertLiveVmCreateAllowed('createX');\n    await c.virtualMachines.beginCreateOrUpdate(rg, n, {});"))).toEqual([]);
  });

  it.each([
    ['a COMMENTED-OUT gate', "    // assertLiveVmCreateAllowed('createX');\n    await c.virtualMachines.beginCreateOrUpdate(rg, n, {});"],
    ['a gate inside a condition', "    if (a) assertLiveVmCreateAllowed('createX');\n    await c.virtualMachines.beginCreateOrUpdate(rg, n, {});"],
    ['a gate AFTER the create', "    await c.virtualMachines.beginCreateOrUpdate(rg, n, {});\n    assertLiveVmCreateAllowed('createX');"],
    ['a gate naming another method', "    assertLiveVmCreateAllowed('createY');\n    await c.virtualMachines.beginCreateOrUpdate(rg, n, {});"],
    ['an AndWait create with no gate', '    await c.virtualMachines.beginCreateOrUpdateAndWait (rg, n, {});'],
    ['a create inside a nested callback', "    assertLiveVmCreateAllowed('createX');\n    setTimeout(() => c.virtualMachines.beginCreateOrUpdate(rg, n, {}));"],
  ])('%s is reported as ungated', (_label, body) => {
    expect(ungatedCreates(wrap(body))).toHaveLength(1);
  });
});

describe('the gate is WIRED — an unwired gate is not a gate', () => {
  /**
   * This session found three separate gates that existed but were not in the path they claimed to guard. For a
   * money gate that mistake costs actual money, so the wiring itself is asserted rather than assumed.
   */
  const computePath = join(__dirname, 'azure-compute.service.ts');
  const compute = readFileSync(computePath, 'utf8');

  it('EACH VM create call site has the gate as an earlier direct statement of its OWN method', () => {
    const sf = ts.createSourceFile(computePath, compute, ts.ScriptTarget.ES2022, true);
    expect(vmCreateCalls(sf).length).toBeGreaterThan(0); // guard the guard: if creates vanish this must not pass vacuously
    expect(ungatedCreates(compute, computePath)).toEqual([]);
  });

  it('the methods that create a VM are exactly the ones the behavioural test below drives', () => {
    // A new create site must also be driven with the flag absent; this fails until it is added there.
    const sf = ts.createSourceFile(computePath, compute, ts.ScriptTarget.ES2022, true);
    const methods = vmCreateCalls(sf).map((c) => {
      let fn: ts.Node | undefined = c.parent;
      while (fn && !ts.isFunctionLike(fn)) fn = fn.parent;
      return fn && ts.isMethodDeclaration(fn) && ts.isIdentifier(fn.name) ? fn.name.text : '?';
    });
    expect([...new Set(methods)]).toEqual(['createSpotVm']);
  });

  it('BEHAVIOUR: with the flag absent, createSpotVm throws the typed error and makes NO create call and builds no client', async () => {
    const svc = new AzureComputeService();
    const client = { virtualMachines: { beginCreateOrUpdate: jest.fn(), beginCreateOrUpdateAndWait: jest.fn() } };
    const clientFor = jest.spyOn(svc as never, 'clientFor').mockReturnValue(client as never);
    const params = {
      rg: 'rg', name: 'spot-x', region: 'eastus', size: 'Standard_F8s_v2',
      image: { publisher: 'Canonical', offer: 'ubuntu', sku: '22_04-lts', version: 'latest' },
      nicId: '/subscriptions/s/resourceGroups/rg/providers/Microsoft.Network/networkInterfaces/spot-x-nic',
      adminUsername: 'azureuser', sshPublicKey: 'ssh-rsa AAAA', maxPrice: -1, tags: {},
    };
    const prev = process.env.ALLOW_LIVE_VM_CREATE;
    delete process.env.ALLOW_LIVE_VM_CREATE;
    try {
      await expect(svc.createSpotVm({ id: 'a1', subscriptionId: 's1' } as never, params)).rejects.toBeInstanceOf(LiveVmCreateGatedError);
    } finally {
      if (prev !== undefined) process.env.ALLOW_LIVE_VM_CREATE = prev;
    }
    expect(client.virtualMachines.beginCreateOrUpdate).not.toHaveBeenCalled();
    expect(client.virtualMachines.beginCreateOrUpdateAndWait).not.toHaveBeenCalled();
    expect(clientFor).not.toHaveBeenCalled();
  });

  it('azure-compute.service.ts is the ONLY file that creates a VM — the wiring tests above read only that file', () => {
    const root = join(__dirname, '..');
    const creators: string[] = [];
    const walk = (dir: string): void => {
      for (const n of readdirSync(dir)) {
        const p = join(dir, n);
        if (statSync(p).isDirectory()) walk(p);
        else if (p.endsWith('.ts') && !p.endsWith('.spec.ts')) {
          const text = readFileSync(p, 'utf8');
          // the text filter only skips files that cannot hold the call; the decision is the syntax tree's
          if (text.includes('beginCreateOrUpdate') && vmCreateCalls(ts.createSourceFile(p, text, ts.ScriptTarget.ES2022, true)).length > 0) creators.push(relative(root, p));
        }
      }
    };
    walk(root);
    expect(creators).toEqual(['azure/azure-compute.service.ts']);
  });

  it('no inventory entry declares a billable VM create without a production caller (2026-10-23)', () => {
    // An unwired create skips what its real caller does before and after the meter starts — the existence preflight
    // and the compensation of MtVmProvisioner — so it may not wait in the code for someone to wire it. The removed
    // `createVmFromDisk` was such a helper: it upserted over any VM of the same name and hard-coded Spot although a
    // clone keeps its source's kind (decision D10). The live clone (GATE-D) must bring its own create under that contract.
    const unwiredCreates = AZURE_CALL_INVENTORY.filter(
      (e) => e.noProductionCaller && e.operations.some((o) => o.call === 'virtualMachines.beginCreateOrUpdate'),
    ).map((e) => e.method);
    expect(unwiredCreates).toEqual([]);
  });
});
