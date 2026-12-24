import * as ts from 'typescript';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

/**
 * WORKER-DRAIN GATE (finding OCT-R1-04 follow-up) — a timer worker cannot be added without draining its pass.
 *
 * `app.close()` runs every `onModuleDestroy`, then `MongoService.onApplicationShutdown` closes the platform client. A
 * worker whose destroy hook clears its timer and returns lets a pass that is already running write after that close.
 * `worker-shutdown-drain.spec.ts` pins the twelve workers that exist today; THIS gate is what fails when a thirteenth
 * appears without the drain.
 *
 * THE RULE, over every non-spec `.ts` file under `src`, read from the SYNTAX TREE (comments are not in the tree, so a
 * commented-out drain does not count):
 *  1. A class whose `onModuleDestroy` clears a timer (`clearInterval`/`clearTimeout`, or a scheduler
 *     `deleteInterval`/`deleteTimeout`/`deleteCronJob`) must ALSO drain: a TOP-LEVEL statement of the method body of the
 *     form `await this.<field>.stopAndDrain()` where `<field>` is an `InFlight` field of that class, reached before any
 *     top-level `return`/`throw`. A drain inside an `if`, after a `return`, or on some other object does not count.
 *     The only alternative is an entry in `ALLOWLIST` below, with a one-line reason.
 *  2. A class with an `InFlight` field must call `<field>.begin()` somewhere (an unused field drains nothing) and
 *     drain in `onModuleDestroy` per rule 1 (no half-wired worker), whether or not it clears a timer there.
 *
 * WHAT THIS CANNOT SEE (stated, not implied): a worker that reaches its timer by another route (a timer owned by a
 * helper object, a `@Cron` decorator — none exists today), a `begin()` placed where a pass never runs, and a drain that
 * is syntactically right but awaits the wrong thing. Those stay with review and with `worker-shutdown-drain.spec.ts`,
 * which behaviourally proves the twelve workers.
 * The scan only parses files that mention `onModuleDestroy` or `InFlight`; a class needs one of those to be reported.
 */

const SRC = join(__dirname, '..');

const TIMER_CLEARS = new Set(['clearInterval', 'clearTimeout']);
const SCHEDULER_DELETES = new Set(['deleteInterval', 'deleteTimeout', 'deleteCronJob']);

interface ClassFacts {
  file: string;
  className: string;
  hasDestroy: boolean;
  clearsTimer: boolean;
  /** Field names declared as `InFlight` (by initializer `new InFlight(...)` or by type annotation). */
  inFlightFields: string[];
  beginCalled: boolean;
  /** `onModuleDestroy` has a top-level `await this.<inFlightField>.stopAndDrain()` before any top-level return/throw. */
  drainsInFlight: boolean;
  /** `this.<name>` members referenced inside an `await` expression anywhere in `onModuleDestroy`. */
  awaitedThisMembers: Set<string>;
}

const isThisMember = (n: ts.Node): n is ts.PropertyAccessExpression =>
  ts.isPropertyAccessExpression(n) && n.expression.kind === ts.SyntaxKind.ThisKeyword;

function analyzeSource(file: string, text: string): ClassFacts[] {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
  const out: ClassFacts[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isClassDeclaration(node) && node.name) out.push(analyzeClass(file, node));
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

function analyzeClass(file: string, cls: ts.ClassDeclaration): ClassFacts {
  const inFlightFields: string[] = [];
  for (const m of cls.members) {
    if (!ts.isPropertyDeclaration(m) || !ts.isIdentifier(m.name)) continue;
    const byInit = m.initializer && ts.isNewExpression(m.initializer) && ts.isIdentifier(m.initializer.expression) && m.initializer.expression.text === 'InFlight';
    const byType = m.type && ts.isTypeReferenceNode(m.type) && ts.isIdentifier(m.type.typeName) && m.type.typeName.text === 'InFlight';
    if (byInit || byType) inFlightFields.push(m.name.text);
  }

  let beginCalled = false;
  const findBegin = (n: ts.Node): void => {
    if (
      ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === 'begin' &&
      isThisMember(n.expression.expression) && inFlightFields.includes(n.expression.expression.name.text)
    ) beginCalled = true;
    ts.forEachChild(n, findBegin);
  };
  findBegin(cls);

  const destroy = cls.members.find(
    (m): m is ts.MethodDeclaration => ts.isMethodDeclaration(m) && ts.isIdentifier(m.name) && m.name.text === 'onModuleDestroy',
  );
  let clearsTimer = false;
  let drainsInFlight = false;
  const awaitedThisMembers = new Set<string>();
  if (destroy?.body) {
    const scan = (n: ts.Node, awaited: boolean): void => {
      if (ts.isCallExpression(n)) {
        const callee = n.expression;
        if (ts.isIdentifier(callee) && TIMER_CLEARS.has(callee.text)) clearsTimer = true;
        if (ts.isPropertyAccessExpression(callee) && SCHEDULER_DELETES.has(callee.name.text)) clearsTimer = true;
      }
      if (awaited && isThisMember(n)) awaitedThisMembers.add(n.name.text);
      ts.forEachChild(n, (c) => scan(c, awaited || ts.isAwaitExpression(n)));
    };
    scan(destroy.body, false);

    for (const stmt of destroy.body.statements) {
      if (ts.isReturnStatement(stmt) || ts.isThrowStatement(stmt)) break; // anything after this never runs
      if (!ts.isExpressionStatement(stmt) || !ts.isAwaitExpression(stmt.expression)) continue;
      const call = stmt.expression.expression;
      if (
        ts.isCallExpression(call) && ts.isPropertyAccessExpression(call.expression) && call.expression.name.text === 'stopAndDrain' &&
        isThisMember(call.expression.expression) && inFlightFields.includes(call.expression.expression.name.text)
      ) drainsInFlight = true;
    }
  }

  return { file, className: cls.name!.text, hasDestroy: !!destroy, clearsTimer, inFlightFields, beginCalled, drainsInFlight, awaitedThisMembers };
}

/** Classes that clear a timer in `onModuleDestroy` WITHOUT the InFlight drain, each with why that is correct. */
interface Allowed {
  reason: string;
  /** When set, `onModuleDestroy` must still `await` an expression that references `this.<member>` (its own drain). */
  mustAwaitThis?: string;
}
const ALLOWLIST: Record<string, Allowed> = {
  'org/mt-reconcile/mt-reconcile.service.ts::MtReconcileService': {
    reason: 'drains through its own `currentRun` promise (the original drain, kept as is)',
    mustAwaitThis: 'currentRun',
  },
  'org/mt-onboarding/azure-interactive-connect.service.ts::AzureInteractiveConnectService': {
    reason: 'its timer only prunes in-memory connections; the destroy hook drains its own persistence queue (bounded to 15 s)',
    mustAwaitThis: 'flushPersistence',
  },
  'secrets/vault-client.service.ts::VaultClient': {
    reason: 'the renew timer calls Vault over HTTP and touches neither Mongo nor Azure',
  },
};

/** The rule, over analysed classes. Returns one human-readable offence per violation. */
function offences(facts: ClassFacts[], allowlist: Record<string, Allowed>): string[] {
  const out: string[] = [];
  for (const c of facts) {
    const id = `${c.file}::${c.className}`;
    const where = `${id}`;
    if (c.inFlightFields.length > 0) {
      if (!c.beginCalled) out.push(`${where}: has an InFlight field (${c.inFlightFields.join(', ')}) but never calls begin() on it`);
      if (!c.drainsInFlight) out.push(`${where}: has an InFlight field but onModuleDestroy has no top-level \`await this.<field>.stopAndDrain()\``);
      continue;
    }
    if (!c.clearsTimer) continue;
    const allowed = allowlist[id];
    if (allowed) {
      if (allowed.mustAwaitThis && !c.awaitedThisMembers.has(allowed.mustAwaitThis)) {
        out.push(`${where}: allowlisted for its own drain, but onModuleDestroy no longer awaits this.${allowed.mustAwaitThis}`);
      }
      continue;
    }
    out.push(`${where}: onModuleDestroy clears a timer but does not drain (add an InFlight field and \`await this.<field>.stopAndDrain()\`, or an ALLOWLIST entry with a reason)`);
  }
  return out;
}

const sourceFiles = (dir: string): string[] =>
  readdirSync(dir).flatMap((e) => {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) return sourceFiles(p);
    return p.endsWith('.ts') && !p.endsWith('.spec.ts') && !p.endsWith('.d.ts') ? [p] : [];
  });

const REAL: ClassFacts[] = sourceFiles(SRC).flatMap((p) => {
  const text = readFileSync(p, 'utf8');
  if (!text.includes('onModuleDestroy') && !text.includes('InFlight')) return [];
  return analyzeSource(relative(SRC, p).split('\\').join('/'), text);
});

describe('worker-drain gate — the real source tree', () => {
  it('every class that clears a timer in onModuleDestroy drains its in-flight pass (or is allowlisted with a reason)', () => {
    expect(offences(REAL, ALLOWLIST)).toEqual([]);
  });

  it('positive control: the scan really sees the seventeen drained workers (a broken scan must not pass vacuously)', () => {
    const drained = REAL.filter((c) => c.inFlightFields.length > 0 && c.beginCalled && c.drainsInFlight && c.clearsTimer).map((c) => c.className).sort();
    expect(drained).toEqual([
      'AccountAccessWatchService', 'BoxOperationsRetrySweep', 'CloudScheduleWorker', 'DomainProjectionConsumer', 'ExpressRecoveryService', 'HostClaimSweeperService',
      'MtBudgetAlertService', 'MtCostAnomalyService', 'MtCostFinalizerService', 'MtCostSnapshotService',
      'MtEventDrainService', 'ObservabilityEvaluatorService', 'OutboxBacklogWatcherService', 'OutboxRelayService', 'OwnershipSettlementService', 'ReleaseResidueSweeperService', 'StopRuntimeScheduler',
    ]);
  });

  it('the allowlist has no stale entries: each class still exists, still clears a timer in onModuleDestroy, and still has its own drain', () => {
    for (const [id, entry] of Object.entries(ALLOWLIST)) {
      const fact = REAL.find((c) => `${c.file}::${c.className}` === id);
      expect({ id, exists: !!fact }).toEqual({ id, exists: true });
      expect({ id, clearsTimer: fact!.clearsTimer }).toEqual({ id, clearsTimer: true });
      expect({ id, hasReason: entry.reason.trim().length > 0 }).toEqual({ id, hasReason: true });
      if (entry.mustAwaitThis) expect({ id, awaits: fact!.awaitedThisMembers.has(entry.mustAwaitThis) }).toEqual({ id, awaits: true });
    }
  });
});

describe('worker-drain gate — the detector, on in-memory fixtures', () => {
  const run = (text: string, allowlist: Record<string, Allowed> = {}): string[] => offences(analyzeSource('fixture.ts', text), allowlist);
  const WORKER_HEAD = `class InFlight { begin(): (() => void) | undefined { return () => undefined; } stopAndDrain(): Promise<void> { return Promise.resolve(); } }`;

  it('accepts a correctly wired worker (field, begin(), top-level drain after clearing the timer)', () => {
    expect(run(`${WORKER_HEAD}
      class Good { private readonly inFlight = new InFlight(); private t?: number;
        tick() { const end = this.inFlight.begin(); if (!end) return; end(); }
        async onModuleDestroy() { clearInterval(this.t); await this.inFlight.stopAndDrain(); } }`)).toEqual([]);
  });

  it('reports a timer-clearing onModuleDestroy with no drain', () => {
    expect(run(`class W { private t?: number; onModuleDestroy() { clearInterval(this.t); } }`)).toEqual([
      expect.stringContaining('fixture.ts::W: onModuleDestroy clears a timer but does not drain'),
    ]);
  });

  it.each([
    ['clearTimeout', `clearTimeout(this.t);`],
    ['scheduler.deleteInterval', `this.scheduler.deleteInterval('x');`],
    ['scheduler.deleteTimeout', `this.scheduler.deleteTimeout('x');`],
  ])('treats %s as clearing a timer', (_n, stmt) => {
    expect(run(`class W { onModuleDestroy() { ${stmt} } }`)).toHaveLength(1);
  });

  it('does not report a class whose onModuleDestroy clears no timer and has no InFlight field', () => {
    expect(run(`class W { onModuleDestroy() { this.unsubscribe(); } }`)).toEqual([]);
  });

  it('reports a drain that is commented out (comments are not in the syntax tree)', () => {
    const found = run(`${WORKER_HEAD}
      class W { private readonly inFlight = new InFlight(); tick() { this.inFlight.begin(); }
        async onModuleDestroy() { clearInterval(1); /* await this.inFlight.stopAndDrain(); */ // await this.inFlight.stopAndDrain();
        } }`);
    expect(found).toEqual([expect.stringContaining('no top-level `await this.<field>.stopAndDrain()`')]);
  });

  it('reports a drain inside an `if` (it may not run)', () => {
    const found = run(`${WORKER_HEAD}
      class W { private readonly inFlight = new InFlight(); tick() { this.inFlight.begin(); }
        async onModuleDestroy() { clearInterval(1); if (Math.random() > 0.5) { await this.inFlight.stopAndDrain(); } } }`);
    expect(found).toEqual([expect.stringContaining('no top-level `await this.<field>.stopAndDrain()`')]);
  });

  it('reports a drain placed after a top-level return (never reached)', () => {
    const found = run(`${WORKER_HEAD}
      class W { private readonly inFlight = new InFlight(); tick() { this.inFlight.begin(); }
        async onModuleDestroy() { clearInterval(1); return; await this.inFlight.stopAndDrain(); } }`);
    expect(found).toHaveLength(1);
  });

  it('reports a stopAndDrain on something that is not an InFlight field of the class', () => {
    const found = run(`${WORKER_HEAD}
      class W { private readonly inFlight = new InFlight(); other: any; tick() { this.inFlight.begin(); }
        async onModuleDestroy() { clearInterval(1); await this.other.stopAndDrain(); } }`);
    expect(found).toHaveLength(1);
  });

  it('reports an InFlight field that is never begun (half-wired worker), even though it drains', () => {
    const found = run(`${WORKER_HEAD}
      class W { private readonly inFlight = new InFlight();
        async onModuleDestroy() { clearInterval(1); await this.inFlight.stopAndDrain(); } }`);
    expect(found).toEqual([expect.stringContaining('never calls begin()')]);
  });

  it('reports an InFlight field declared by type only, with no destroy hook at all', () => {
    const found = run(`${WORKER_HEAD}
      class W { private inFlight!: InFlight; tick() { this.inFlight.begin(); } }`);
    expect(found).toEqual([expect.stringContaining('has no top-level `await this.<field>.stopAndDrain()`')]);
  });

  it('honours an allowlist entry, and reports it when its own drain is gone', () => {
    const allow: Record<string, Allowed> = { 'fixture.ts::W': { reason: 'own drain', mustAwaitThis: 'currentRun' } };
    expect(run(`class W { currentRun?: Promise<void>; async onModuleDestroy() { clearInterval(1); if (this.currentRun) await this.currentRun.catch(() => undefined); } }`, allow)).toEqual([]);
    expect(run(`class W { currentRun?: Promise<void>; async onModuleDestroy() { clearInterval(1); /* await this.currentRun */ } }`, allow)).toEqual([
      expect.stringContaining('no longer awaits this.currentRun'),
    ]);
  });
});
