/**
 * THE THREE U6 STATIC GATES, IN ONE FILE — deliberately, because they SHARE ONE TypeScript Program.
 *
 * WHY THEY WERE MERGED (§10 velocity discipline). Each gate previously built its own `ts.Program` over the whole api:
 * 12.2s + 11.9s + 9.5s ≈ 34s of CPU for three passes at the same 324 files. That is a bounded change paying a cost
 * proportional to TOTAL REPO SIZE — exactly what §10 forbids — and it was not theoretical: under `verify.sh`'s
 * concurrency the extra load starved the web suite's workers until four of its tests hit their 5s timeout. The gates
 * were green; they broke a neighbouring step by being expensive.
 *
 * Jest gives each test FILE its own module registry, so a memoised program cannot be shared ACROSS files — merging is
 * the only way to build it once. Every test from the three originals is preserved verbatim below; nothing was dropped
 * to make this cheaper.
 *
 * ── what each gate is for ────────────────────────────────────────────────────────────────────────────────────────
 *  1. RETENTION  — no in-process event bus may hold an unbounded collection.
 *  2. EXPOSURE   — no production code may read a bus's cross-org buffer (`drain`/`peek`/`droppedCount`).
 *  3. INVENTORY  — every growable in-memory collection in the api is declared with the reason it is bounded.
 * Their full rationale, and the eight review rounds that shaped them, are in the comments of each section.
 */

import * as ts from 'typescript';
import {
  busClassNames,
  findAccumulators,
  findBusBufferReads,
  findUnboundedBusRetention,
  registeredProviders,
  type Offence,
} from './bus-identity.gatelib';
import { join } from 'node:path';
import { readdirSync, readFileSync, statSync } from 'node:fs';

const SRC = join(__dirname, '..');

const allSources = (dir: string): string[] =>
  readdirSync(dir).flatMap((e) => {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) return allSources(p);
    // `.gatelib.ts` is the gates' own shared helper, not application source.
    return p.endsWith('.ts') && !p.endsWith('.spec.ts') && !p.endsWith('.d.ts') && !p.endsWith('.gatelib.ts') ? [p] : [];
  });

const OPTS: ts.CompilerOptions = {
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.CommonJS,
  moduleResolution: ts.ModuleResolutionKind.Node10,
  strict: true,
  skipLibCheck: true,
  noEmit: true,
  experimentalDecorators: true,
};

/** Built ONCE and shared by all three gates — the whole reason this file exists (see the header). */
const FILES = allSources(SRC);
const REGISTERED = registeredProviders(FILES);
const PROGRAM = ts.createProgram(FILES, OPTS);

/** Deliberately over-inclusive discovery; precision comes from the type-checked pass. */
const busCandidateFiles = (files: string[], registered: Map<string, string>): string[] =>
  files.filter((f) => {
    const t = readFileSync(f, 'utf8');
    if (/class\s+\w*(Events|Notifications)\b/.test(t)) return true;
    if (/implements\s+[\w,\s]*\w+(Events|Notifications)\b/.test(t)) return true;
    if (/\b(emit|publish)\s*\(/.test(t)) return true;
    return [...registered.keys()].some((c) => new RegExp(`class\\s+${c}\\b`).test(t));
  });

/**
 * One compiler host for every snippet. The mutation tables build ~33 virtual programs, and each
 * `ts.createCompilerHost` re-reads the TypeScript lib files from disk — that was most of the remaining cost after the
 * three gates were merged (§10: a bounded check must not pay a repo-sized bill, and 33 hosts was one).
 */
const SNIPPET_HOST = ts.createCompilerHost(OPTS);

/** Compile an in-memory snippet — the mutation tables run against files named nothing like a bus. */
function virtualProgram(name: string, src: string): ts.Program {
  const sf = ts.createSourceFile(name, src, ts.ScriptTarget.ES2022, true);
  const base = SNIPPET_HOST;
  const host: ts.CompilerHost = {
    ...base,
    getSourceFile: (f, v, e, s) => (f === name ? sf : base.getSourceFile(f, v, e, s)),
    fileExists: (f) => f === name || ts.sys.fileExists(f),
    readFile: (f) => (f === name ? src : ts.sys.readFile(f)),
  };
  return ts.createProgram([name], OPTS, host);
}


/** Retention check over an in-memory snippet, on the shared compiler options. */
function checkSnippet(src: string): Offence[] {
  const name = '/virtual/relay.ts';
  return findUnboundedBusRetention(virtualProgram(name, src), [name], new Map());
}

// ── 1. RETENTION ─────────────────────────────────────────────────────────────────────────────────────────────
describe('U6 gate — an event bus may not retain events in an unbounded collection', () => {
  const files = FILES;
  const registered = REGISTERED;
  const candidates = busCandidateFiles(files, registered);
  const program = PROGRAM; // shared — see the header

  it('no bus in the api holds an unbounded sink', () => {
    expect(findUnboundedBusRetention(program, candidates, registered, SRC)).toEqual([]);
  });

  it('all SIX buses are reached — the audit first reported five, and the miss was an identity bug', () => {
    // Pinned by name so removing or renaming a bus is a deliberate edit here, never a silent narrowing of the gate.
    const BUSES = [
      'InProcessAccessEvents', 'InProcessDomainEvents', 'InProcessIdleEvents', 'InProcessObservabilityNotifications',
      'InProcessOnboardingEvents', 'InProcessWakeEvents',
    ];
    const seen = new Set<string>();
    for (const f of candidates) {
      const sf = program.getSourceFile(f);
      if (!sf) continue;
      const visit = (n: ts.Node): void => {
        if (ts.isClassDeclaration(n) && n.name) seen.add(n.name.text);
        ts.forEachChild(n, visit);
      };
      visit(sf);
    }
    for (const b of BUSES) expect(seen).toContain(b);
  });

  it('bus identity survives a DI token that is not named *_EVENTS', () => {
    // The sixth bus is registered under OBSERVABILITY_NOTIFICATIONS. v3 accepted only `*_EVENTS` and therefore
    // found it only by accident, through its `emit` member — an accident is not a mechanism.
    expect(registered.get('InProcessObservabilityNotifications')).toBe('OBSERVABILITY_NOTIFICATIONS');
    expect(registered.get('InProcessWakeEvents')).toBe('WAKE_EVENTS');
  });
});

describe('U6 gate — catches every evasion the reviewer executed', () => {
  const CASES: Array<[string, string]> = [
    // round 1 — text
    ['annotated field', 'export class InProcessFooEvents { private readonly sink: number[] = []; emit(e: number) { this.sink.push(e); } }'],
    ['renamed field', 'export class InProcessFooEvents { private readonly buffer: number[] = []; emit(e: number) { this.buffer.push(e); } }'],
    ['`= [] as T[]`, no annotation', 'export class InProcessFooEvents { private sink = [] as number[]; emit(e: number) { this.sink.push(e); } }'],
    ['Array<T> not T[]', 'export class InProcessFooEvents { private log: Array<number> = []; emit(e: number) { this.log.push(e); } }'],
    ['a Map', 'export class InProcessFooEvents { private byOrg = new Map<string, number[]>(); emit(e: number) { this.byOrg.set("o", [e]); } }'],
    ['a Set', 'export class InProcessFooEvents { private seen: Set<string> = new Set(); emit(e: string) { this.seen.add(e); } }'],
    ['constructor parameter property', 'export class InProcessFooEvents { constructor(private sink: number[]) {} emit(e: number) { this.sink.push(e); } }'],
    // round 2 — syntax
    ['a TYPE ALIAS hiding the array', 'type Queue<T> = T[]; export class FooEvents { constructor(private readonly sink: Queue<number>) {} emit(e: number) { this.sink.push(e); } }'],
    ['an INHERITED sink', 'class RetainingBase<T> { protected readonly sink: T[] = []; } export class FooEvents extends RetainingBase<number> { emit(e: number) { this.sink.push(e); } }'],
    ['a FACTORY initializer', 'function make(): number[] { return []; } export class FooEvents { private sink = make(); emit(e: number) { this.sink.push(e); } }'],
    ['MODULE-LEVEL retention, no field', 'const retained: number[] = []; export class InProcessPublisher { emit(e: number) { retained.push(e); } }'],
    ['a class named nothing like a bus', 'export class Relay { private sink: number[] = []; emit(e: number) { this.sink.push(e); } }'],
    // round 3 — types
    ['a STATIC sink', 'export class FooEvents { private static sink: number[] = []; emit(e: number) { FooEvents.sink.push(e); } }'],
    ['a NESTED object holding the array', 'export class FooEvents { private state = { sink: [] as number[] }; emit(e: number) { this.state.sink.push(e); } }'],
    ['a CLOSURE captured in the constructor', 'export class FooEvents { emit: (e: number) => void; constructor() { const sink: number[] = []; this.emit = (e) => { sink.push(e); }; } }'],
  ];

  it.each(CASES)('%s', (_label, src) => {
    expect(checkSnippet(src).length).toBeGreaterThan(0);
  });

  it('does NOT flag the approved retention, nor a non-bus class', () => {
    const approved = checkSnippet(
      'class BoundedEventSink<T> { private items: T[] = []; push(x: T) { this.items.push(x); } }' +
        ' export class FooEvents { private readonly sink = new BoundedEventSink<number>(); emit(e: number) { this.sink.push(e); } }',
    ).filter((o) => o.cls === 'FooEvents');
    expect(approved).toEqual([]);
    expect(checkSnippet('export class VmRepo { private cache: number[] = []; }')).toEqual([]);
  });
});

// ── 2. EXPOSURE ──────────────────────────────────────────────────────────────────────────────────────────────
describe('U6 — no production code may read an event bus’s cross-org buffer', () => {
  const files = FILES;
  const busTypes = busClassNames(PROGRAM, files, REGISTERED);
  const program = PROGRAM; // shared — see the header

  it('identifies the buses (including the interfaces a caller would hold)', () => {
    for (const b of ['InProcessDomainEvents', 'InProcessObservabilityNotifications', 'DomainEvents']) {
      expect(busTypes).toContain(b);
    }
  });

  it('has ZERO production readers of drain() / peek() / droppedCount', () => {
    // If this fails, do not delete the caller to go green and do not widen the gate — decide whether the reader is
    // operator-only and org-scoped, build it that way, and record the exemption here explicitly.
    expect(findBusBufferReads(program, files, busTypes, SRC)).toEqual([]);
  });

  it('the sweep really covered the api (a scan that quietly emptied would pass forever)', () => {
    expect(files.length).toBeGreaterThan(200);
    expect(program.getSourceFile(join(SRC, 'org/mt-domains/domain-events.ts'))).toBeDefined();
  });
});

describe('U6 exposure gate — catches the reads it exists to prevent', () => {
  const check = (src: string) => {
    const name = '/virtual/leak.service.ts';
    return findBusBufferReads(virtualProgram(name, src), [name], new Set(['InProcessDomainEvents', 'DomainEvents']), '');
  };

  const BUS = 'class InProcessDomainEvents { peek(): unknown[] { return []; } drain(): unknown[] { return []; } get droppedCount() { return 0; } }';

  it.each([
    ['a plain property access', `${BUS} export class S { constructor(private b: InProcessDomainEvents) {} f() { return this.b.peek(); } }`],
    ['an ELEMENT access — the reviewer’s bypass', `${BUS} export class S { constructor(private b: InProcessDomainEvents) {} f() { return this.b['peek'](); } }`],
    ['drain()', `${BUS} export class S { constructor(private b: InProcessDomainEvents) {} f() { return this.b.drain(); } }`],
    ['droppedCount — the volume leak', `${BUS} export class S { constructor(private b: InProcessDomainEvents) {} f() { return this.b.droppedCount; } }`],
    ['a NON-controller service — delegation has nowhere to hide now', `${BUS} export class PlainHelper { constructor(private b: InProcessDomainEvents) {} f() { return this.b.peek(); } }`],
    ['held as the INTERFACE rather than the class', `interface DomainEvents { peek(): unknown[] } export class S { constructor(private b: DomainEvents) {} f() { return this.b.peek(); } }`],
  ])('%s', (_label, src) => {
    expect(check(src).length).toBeGreaterThan(0);
  });

  it('does not flag an unrelated drain()/peek() on a non-bus type', () => {
    expect(check('class Pool { drain(): void {} } export class S { constructor(private p: Pool) {} f() { this.p.drain(); } }')).toEqual([]);
  });
});

// ── 3. INVENTORY ─────────────────────────────────────────────────────────────────────────────────────────────
type Bound =
  | 'expiry-swept' //     entries are deleted once their window/TTL has passed
  | 'capped' //           a hard maximum with eviction
  | 'tenant-count' //     one entry per org — a business quantity, not attacker-driven
  | 'weak' //             a WeakMap/WeakRef; the GC bounds it
  | 'released' //         deleted when the operation it tracks finishes
  | 'approved-sink' //    BoundedEventSink itself
  | 'test-only' //        a fake used only by tests; never instantiated in a running process
  | 'request-scoped' //    a DTO / per-request value object — dies with the request, never process state
  | 'static-table' //      populated once at construction and never appended to
  | 'fixed-shape' //       a status/config object whose FIELDS are fixed; only their contents change
  | 'UNBOUNDED'; //       a recorded FINDING — no eviction exists (see PLAN wave U6-MEM)

/**
 * The declared inventory. `why` must say what actually bounds it, at a level a reader can check against the code —
 * "it's fine" is not a reason. An `UNBOUNDED` row is a disclosed finding, not an approval: it is allowed to exist
 * here so the gate can distinguish "known and ranked" from "new and unexamined", and each one is a PLAN item.
 */
const INVENTORY: Array<{ file: string; cls: string; prop: string; bound: Bound; why: string }> = [
  { file: 'org/mt-domains/dns-check-budget.ts', cls: 'DnsCheckBudget', prop: 'busy', bound: 'released',
    why: 'UI-F-015: holds an org id only while that org has one live DNS check in flight; run() deletes it in finally on every outcome, and the check itself is bounded (16 queries, 10 s wall time)' },
  { file: 'org/mt-assistant/assistant-bridge-provider.ts', cls: 'ClaudeBridgeAssistantProvider', prop: 'orgs', bound: 'static-table',
    why: 'ASSIST-F-004: the owner-only organisation allow-list from ASSISTANT_BRIDGE_ORG_IDS, built once at boot and never appended to' },
  { file: 'org/mt-assistant/assistant-bridge-provider.ts', cls: 'ClaudeBridgeAssistantProvider', prop: 'cfg', bound: 'static-table',
    why: 'ASSIST-F-004: the boot-time bridge configuration (url, token, model, org ids, privacy date); read-only after construction' },
  { file: 'org/mt-domains/authoritative-resolver.ts', cls: 'TcpAuthoritativeResolver', prop: 'roots', bound: 'static-table',
    why: 'UI-F-015: the 13 pinned IANA root server addresses, set once at construction and never appended to' },
  { file: 'org/mt-cloud-connections/cloud-schedule-access.service.ts', cls: 'CloudScheduleAccessService', prop: 'busy', bound: 'capped',
    why: 'verification admits at most50 active connections globally and5 per org; every return/error deletes its entry in finally; provider operations use bounded abort signals' },
  { file: 'org/mt-cloud-connections/cloud-schedule.service.ts', cls: 'CloudScheduleService', prop: 'busy', bound: 'capped',
    why: 'intent admission caps50 active connections globally and5 per org; finally deletes on every outcome; shared durable Mongo journal independently serializes cross-process VM commands' },
  { file: 'org/mt-cloud-connections/cloud-schedule.controller.ts', cls: 'Window', prop: 'days', bound: 'capped',
    why: 'request DTO accepts at most7 distinct ISO weekdays through ArrayMaxSize(7), ArrayUnique and integer1..7 validators; no request appends to retained state' },
  { file: 'org/mt-cloud-connections/cloud-billing.service.ts', cls: 'CloudBillingService', prop: 'busy', bound: 'capped',
    why: 'at most50 in-flight trust checks globally and5 per org, entry released in finally on every success/error; SDK uses a60second abort signal; no billed query in trust verification' },
  { file: 'org/mt-cloud-connections/cloud-control.service.ts', cls: 'CloudControlService', prop: 'busy', bound: 'capped',
    why: 'verification admission checks cap at 50 in-flight connections globally and 5 per org; finally deletes the entry on every return/error, provider calls have bounded timeouts' },
  { file: 'org/mt-cloud-connections/cloud-power.service.ts', cls: 'CloudPowerService', prop: 'busy', bound: 'capped',
    why: 'power admission checks cap at 50 in-flight connections globally and 5 per org; finally deletes on every return/error; cross-process exclusion lives in the durable Mongo journal, not this set' },
  { file: 'org/mt-saas-feed/notification-stream.service.ts', cls: 'NotificationStreamService', prop: 'pumps', bound: 'capped',
    why: 'ensure admits at most32 source pumps; completed/failed/idle60second pumps delete their map entry in finally, and module shutdown closes and drains all sources; tested in notification-stream.service.spec' },
  { file: 'org/mt-saas-feed/notification-stream.service.ts', cls: 'NotificationStreamService', prop: 'clients', bound: 'capped',
    why: 'connect caps128 total responses and8 per org before insertion; idempotent release removes zero-count keys on failure, abort and normal close; no more than128 keys can exist; capacity/release test retained' },
  { file: 'org/mt-domains/outbox-relay.service.ts', cls: 'OutboxRelayService', prop: 'config', bound: 'static-table',
    why: 'one configuration object built at bootstrap; broker addresses are read once from operator environment, never appended or populated from requests/events; interval and enabled fields are fixed scalars' },
  { file: 'auth/obo/delegated-token-cache.service.ts', cls: 'DelegatedTokenCache', prop: 'sessionEvictors', bound: 'released',
    why: 'module-lifecycle subscriber, registered once by AzureInteractiveConnectService and explicitly unsubscribed on module destroy; no per-request subscription' },
  { file: 'org/mt-onboarding/azure-interactive-connect.service.ts', cls: 'AzureInteractiveConnectService', prop: 'pending', bound: 'capped',
    why: 'at most 2000 pending states globally and five pending/in-flight states per actor; ten-minute TTL swept every minute and before use' },
  { file: 'org/mt-onboarding/azure-interactive-connect.service.ts', cls: 'AzureInteractiveConnectService', prop: 'discoveries', bound: 'capped',
    why: 'shares the pending/inFlight reservation cap of 2000 globally and five per actor; each selection contains at most 100 directories and retains the original ten-minute deadline; prune sweeps expired/cancelled rows, selection consumes once, and cancel/disconnect/logout/destroy remove owned entries' },
  { file: 'org/mt-onboarding/azure-interactive-connect.service.ts', cls: 'AzureInteractiveConnectService', prop: 'connections', bound: 'capped',
    why: '2000 connections and20 per actor, checked again after awaits; absolute eight-hour credential/metadata retention, provider access expiry, timer sweep, explicit disconnect/logout/destroy cleanup; nested enrollment capped at10000 VM ids' },
  { file: 'org/mt-onboarding/azure-interactive-connect.service.ts', cls: 'AzureInteractiveConnectService', prop: 'inFlight', bound: 'capped',
    why: 'maximum 2000 exchanges before insertion; finally releases both success and failure, HTTP requests have deadlines and pagination has a page bound' },
  { file: 'org/mt-onboarding/azure-interactive-connect.service.ts', cls: 'AzureInteractiveConnectService', prop: 'persistence', bound: 'released',
    why: 'one queued mirror write chain per connection id (or session eviction key) — itself bounded by the 2000-connection cap; each chain deletes its own entry when it settles (enqueue finally), and failures are caught so a chain always settles' },
  { file: 'org/mt-onboarding/azure-interactive-connect.service.ts', cls: 'AzureInteractiveConnectService', prop: 'renewals', bound: 'weak',
    why: 'WeakMap keyed by the bounded connection object, only one pending provider renewal per connection; finally deletes each settled promise and provider calls have a ten-second timeout' },
  { file: 'org/mt-vms/azure-interactive-vm.service.ts', cls: 'AzureInteractiveVmService', prop: 'running', bound: 'released',
    why: 'one per VM only during the active power request; finally deletes on every success/error, no retained request history' },
  // ── auth ──────────────────────────────────────────────────────────────────────────────────────────────────────
  { file: 'auth/gateway-context.service.ts', cls: 'GatewayContextService', prop: 'seenJti', bound: 'expiry-swept',
    why: 'lazy sweep deletes every expired jti on each verify; size tracks UNEXPIRED tokens only' },
  { file: 'auth/gateway-context.service.ts', cls: 'GatewayContextService', prop: 'verifiedByReq', bound: 'weak',
    why: 'WeakMap keyed by the request object — collected with the request' },
  { file: 'auth/login-rate-limiter.service.ts', cls: 'LoginRateLimiter', prop: 'attempts', bound: 'expiry-swept',
    why: 'entry deleted once both window and lock have elapsed, plus a hard key cap against identity rotation' },
  { file: 'auth/obo/delegated-token-cache.service.ts', cls: 'DelegatedTokenCache', prop: 'subjects', bound: 'expiry-swept',
    why: 'TTL backstop deletes a stale entry on read, and logout deletes explicitly' },
  { file: 'auth/obo/delegated-token-cache.service.ts', cls: 'DelegatedTokenCache', prop: 'delegated', bound: 'expiry-swept',
    why: 'same TTL backstop as `subjects`' },
  { file: 'auth/oidc/test-entra.ts', cls: 'FakeEntra', prop: 'codes', bound: 'test-only',
    why: 'a fake Entra token endpoint; instantiated only by tests, so its lifetime is one test file' },
  { file: 'auth/oidc/test-entra.ts', cls: 'FakeEntra', prop: 'usedCodes', bound: 'test-only',
    why: 'the fake\'s replay set; lives and dies with the test that constructs it' },

  // ── azure / common ────────────────────────────────────────────────────────────────────────────────────────────
  { file: 'azure/azure-placement.service.ts', cls: 'AzurePlacementService', prop: 'cache', bound: 'capped',
    why: 'added 2026-09-22 (Microsoft asks for a 15-30 min cache of placement answers): at most 200 entries, the oldest '
      + 'evicted on insert when full; only successful answers are stored. Pinned by the "never holds more than 200" test '
      + 'in azure-placement.service.spec.ts' },
  { file: 'azure/keyed-mutex.ts', cls: 'KeyedMutex', prop: 'tails', bound: 'released',
    why: 'FIXED 2026-07-27: the entry is deleted once its tail settles and no successor is queued (it previously grew with every key ever seen)' },
  { file: 'common/bounded-event-sink.ts', cls: 'BoundedEventSink', prop: 'items', bound: 'approved-sink',
    why: 'the cap itself — drops the oldest past `cap` and counts the drops' },
  { file: 'mt-events/provider-registration.ts', cls: 'EventSourcePrereqService', prop: 'inFlight', bound: 'released',
    why: 'single-flight map, added 2026-08-25 with evt-4c. Each key is deleted in a `finally`, so it holds at most '
      + 'the number of reads in flight RIGHT NOW — bounded by concurrency, not by how many subscriptions the process '
      + 'has ever been asked about. A rejection releases the key too, which a kept test pins (a wedged key would '
      + 'block that account forever, not merely leak memory)' },

  // ── activator / agent ─────────────────────────────────────────────────────────────────────────────────────────
  { file: 'mt-activator/activator-identity.service.ts', cls: 'ActivatorIdentityService', prop: 'seen', bound: 'expiry-swept',
    why: 'lazy prune deletes each expired jti within the replay window' },
  { file: 'mt-activator/wake-budget.ts', cls: 'WakeBudget', prop: 'hits', bound: 'expiry-swept',
    why: 'FIXED 2026-07-27: the KEY is deleted when its window empties, plus a stale sweep and a hard key cap (previously only the per-key arrays were pruned)' },
  { file: 'mt-activator/wake-store.ts', cls: 'DefaultWakeStore', prop: 'provisioned', bound: 'tenant-count',
    why: 'one orgId per tenant — a provisioning memo, not request-driven' },
  { file: 'mt-agent/agent-identity.service.ts', cls: 'AgentIdentityService', prop: 'seen', bound: 'capped',
    why: 'MAX_SEEN with soonest-expiring eviction, plus expiry deletion' },
  { file: 'mt-agent/suppression-meter.ts', cls: 'SuppressionMeter', prop: 'byJob', bound: 'expiry-swept',
    why: 'intervals pruned to the window and the key deleted when none remain' },
  { file: 'mt-agent/suppression-meter.ts', cls: 'SuppressionMeter', prop: 'byVm', bound: 'expiry-swept',
    why: 'same prune-and-delete-when-empty as `byJob`' },
  {
    file: 'org/mt-onboarding/tenant-resolver.ts', cls: 'TenantResolver', prop: 'cache', bound: 'tenant-count',
    why: 'One entry per DISTINCT DIRECTORY successfully resolved — never per request, and never per failed lookup: '
      + 'only a confirmed resolution is stored, and a GUID short-circuits before the cache is reached at all. So it '
      + 'grows with the number of real Microsoft directories this deployment has ever connected, which is the '
      + 'customer count, not traffic. The route is org-admin-gated, so filling it means being an administrator AND '
      + 'naming directories that genuinely exist. A directory GUID never changes, which is why entries never expire.',
  },
  { file: 'org/mt-onboarding/entra-jwks.fetcher.ts', cls: 'EntraJwksFetcher', prop: 'cached', bound: 'fixed-shape',
    why: 'ONE key set, replaced wholesale on refresh — deliberately not a per-tenant map, which in a multi-tenant product would grow with the customer count' },
  { file: 'mt-events/ingest-delivery.repo.ts', cls: 'IngestDeliveryRepo', prop: 'indexed', bound: 'capped',
    why: 'MEMO_MAX=512 namespaces, cleared wholesale on overflow; it only skips an idempotent createIndex, so losing it costs one redundant call and never correctness' },
  { file: 'common/all-exceptions.filter.ts', cls: 'AllExceptionsFilter', prop: 'observerCosts', bound: 'static-table',
    why: 'one entry per REGISTERED subscriber, keyed by its class name, holding that subscriber\'s synchronous-cost report state — and the observer list is frozen at construction, so this map can never hold more entries than there are subscribers. Not driven by traffic or tenant count. Same bound and same reason as `observerFailures` beside it' },
  { file: 'common/all-exceptions.filter.ts', cls: 'AllExceptionsFilter', prop: 'observerFailures', bound: 'static-table',
    why: 'one entry per REGISTERED subscriber, keyed by its class name — and the observer list is frozen at construction, so this map can never hold more entries than there are subscribers. Not driven by traffic or by tenant count' },
  { file: 'common/all-exceptions.filter.ts', cls: 'AllExceptionsFilter', prop: 'observers', bound: 'static-table',
    why: 'the DI-injected subscriber list, fixed at module construction and never appended to at runtime — it grows only when a developer registers another observer, which is a code change and not an accumulator' },
  { file: 'mt-events/ingest-delivery.repo.ts', cls: 'IngestDeliveryRepo', prop: 'inFlight', bound: 'released',
    why: 'the index-ensure attempts running RIGHT NOW — each entry is deleted in a `finally`, so it is bounded by concurrency, not by the customer count' },
  { file: 'mt-events/ingest-delivery.repo.ts', cls: 'IngestDeliveryRepo', prop: 'backoff', bound: 'capped',
    why: 'MEMO_MAX=512 per-collection deadlines; on overflow the EXPIRED entries go first and then a single oldest one — never a wholesale clear, because unlike the memo beside it an entry here suppresses an external side effect. Cardinality beyond the cap is bounded by the attempt token bucket, not by this table (round 6)' },
  { file: 'mt-events/ingest-rate-limiter.ts', cls: 'IngestRateLimiter', prop: 'buckets', bound: 'capped',
    why: 'maxKeys with oldest-bucket eviction' },
  { file: 'mt-events/event-store.ts', cls: 'MongoEventRecordsRepo', prop: 'drainIndexed', bound: 'capped',
    why: 'DRAIN_MEMO_MAX=512 org ids, cleared wholesale on overflow. PER-ORG on purpose — event_records is a per-org collection, so one flag would index the first workspace and leave every other one unprotected, which is exactly why it grows with the customer count and needs the cap. Losing an entry costs one redundant idempotent createIndex and never correctness' },
  { file: 'mt-events/mt-event-drain.service.ts', cls: 'MtEventDrainService', prop: 'status', bound: 'capped',
    why: 'ONE pass summary, REPLACED wholesale every tick rather than appended to, so it never accumulates across passes. Its only growable member is `errors`, capped at MAX_PASS_ERRORS=50 with an explicit suppression marker — a broad outage touches orgs x batch records and would otherwise build an unbounded list inside a single pass' },

  { file: 'org/mt-onboarding/grant-connection.repo.ts', cls: 'GrantConnectionRepo', prop: 'indexed', bound: 'capped',
    why: 'MEMO_MAX=512 org ids, cleared wholesale on overflow. It is PER-ORG on purpose — the connection collection is per-org, so one flag would index the first workspace and leave every other one unprotected — which is exactly why it grows with the customer count and needs the cap. Losing an entry costs one redundant ensureIndexes call, which is idempotent, and never correctness' },

  // ── org ───────────────────────────────────────────────────────────────────────────────────────────────────────
  { file: 'org/mt-cloud-connections/cloud-connections.controller.ts', cls: 'CreateConnection', prop: 'regions', bound: 'request-scoped',
    why: 'request DTO field, discarded with the request; @IsArray and @ArrayMaxSize(20) bound its element count, with @IsString and @MaxLength(30) validating each region' },
  { file: 'org/mt-cloud-connections/cloud-connections.service.ts', cls: 'CloudConnectionsService', prop: 'busy', bound: 'capped',
    why: 'read() rejects before insertion at 100 in-flight keys globally and 5 per org, and rejects duplicate org:connection keys. The check and insertion are synchronous; finally deletes the key on both success and failure. A hung operation can occupy capacity but cannot grow the Set past the caps' },
  { file: 'org/mt-domains/test-fakes.ts', cls: 'FakeCollection', prop: 'docs', bound: 'test-only',
    why: 'in-memory stand-in for a Mongo collection; constructed per test, never wired into a running process' },
  { file: 'org/mt-domains/test-fakes.ts', cls: 'FakeDomainsStore', prop: 'repos', bound: 'test-only',
    why: 'per-org fake repos for one test harness; the module binds the Mongo store in every real build' },
  { file: 'org/mt-domains/test-fakes.ts', cls: 'FakeDomainRegistry', prop: 'rows', bound: 'test-only',
    why: 'fake global registry rows; scoped to the harness that constructs it' },
  { file: 'org/mt-domains/test-fakes.ts', cls: 'FakeHostRegistryGlobal', prop: 'rows', bound: 'test-only',
    why: 'fake host registry rows; scoped to the harness that constructs it' },
  { file: 'org/mt-reconcile/mt-reconcile.service.ts', cls: 'MtReconcileService', prop: 'runTimestamps', bound: 'expiry-swept',
    why: 'filtered to the rolling one-hour cutoff on every read' },
  { file: 'org/mt-reconcile/mt-reconcile.service.ts', cls: 'MtReconcileService', prop: 'perOrg', bound: 'tenant-count',
    why: 'one status slice per ACTIVE org — every pass deletes slices whose org is no longer in listActiveOrgIds(), so a deleted org no longer leaves one behind (U6-MEM-2, fixed 2026-07-27)' },
  { file: 'org/capabilities/capability-guard.service.ts', cls: 'CapabilityGuardService', prop: 'inFlight', bound: 'released',
    why: 'single-flight de-duplication, not a cache: exactly one entry per recheck currently in flight, deleted in the promise\'s `finally`. Bounded by CONCURRENCY, not by tenant count or time. RESIDUAL, stated rather than implied: a recheck promise that never settles would leak its one entry — the injected recheck is contractually non-throwing and Azure-bounded, but nothing here enforces a timeout, so if a live probe lands without one this row is where to look.' },
  { file: 'org/mt-vms/box-activity-registry.ts', cls: 'BoxActivityRegistry', prop: 'deletes', bound: 'released',
    why: 'endDelete in the finally of BoxOperationsService.withDelete — one entry per box with a delete attempt in flight' },
  { file: 'org/mt-vms/box-activity-registry.ts', cls: 'BoxActivityRegistry', prop: 'actions', bound: 'released',
    why: 'endAction when the count reaches 0: BoxMutationInterceptor ends it on a refused fence check and in finalize after the handler' },
  { file: 'org/mt-vms/run-command-throttle.ts', cls: 'RunCommandThrottle', prop: 'rate', bound: 'capped',
    why: 'evictExpired on elapsed windows plus enforceCap at maxEntries' },
  { file: 'org/mt-vms/run-command-throttle.ts', cls: 'RunCommandThrottle', prop: 'inFlight', bound: 'released',
    why: 'released when the operation reaches a terminal state' },
  { file: 'org/org-store.ts', cls: 'OrgStore', prop: 'provisioned', bound: 'tenant-count',
    why: 'one orgId per tenant — the index-provisioning memo' },

  // ── pricing / providers ───────────────────────────────────────────────────────────────────────────────────────
  { file: 'pricing/cost-management.service.ts', cls: 'CostManagementService', prop: 'cache', bound: 'capped',
    why: 'evictIfNeeded drops expired entries then the oldest, at MAX_CACHE_ENTRIES' },
  { file: 'pricing/cost-management.service.ts', cls: 'CostManagementService', prop: 'cooldowns', bound: 'capped',
    why: 'MAX_CACHE_ENTRIES=500; expired waits are swept on insert, active waits are never evicted to send early. Saturation uses one conservative process-wide deadline, never more map entries.' },
  { file: 'pricing/cost-management.service.ts', cls: 'CostManagementService', prop: 'inFlight', bound: 'capped',
    why: 'At most 500 pending query identities; extra distinct work returns unavailable. Success and rejection release the owned entry.' },
  { file: 'pricing/cost-management.service.ts', cls: 'CostManagementService', prop: 'subscriptionTails', bound: 'capped',
    why: 'One tail per subscription with an admitted inFlight entry, hence at most 500; terminal cleanup removes it only if no successor replaced it.' },
  { file: 'pricing/cost-management.service.ts', cls: 'CostManagementService', prop: 'credentialIds', bound: 'released',
    why: 'WeakMap keys do not retain credentials; values are scalar IDs, never credential objects. Garbage collection releases entries when caller handles are unreachable.' },
  { file: 'pricing/retail-prices.service.ts', cls: 'RetailPricesService', prop: 'diskItemsInFlight', bound: 'released',
    why: 'one entry per pending read; shareInFlight deletes it in `.finally`, so on BOTH the resolve and the reject path; a read is time-bounded (FOREGROUND_READ totalMs), so it always settles' },
  { file: 'pricing/retail-prices.service.ts', cls: 'RetailPricesService', prop: 'bulkInFlight', bound: 'released',
    why: 'one entry per pending region read; shareInFlight deletes it in `.finally` (resolve and reject); the read is time-bounded (BULK_READ totalMs)' },
  { file: 'pricing/retail-prices.service.ts', cls: 'RetailPricesService', prop: 'rateInFlight', bound: 'released',
    why: 'one entry per pending single-price read (LIVE-F10 review round 2, R2-01); shareInFlight deletes it in `.finally` (resolve and reject); the read is time-bounded (FOREGROUND_READ totalMs)' },
  { file: 'common/bounded-keyed-cache.ts', cls: 'BoundedKeyedCache', prop: 'entries', bound: 'capped',
    why: 'the shared cache eviction policy itself — sweeps expired entries on every write, then enforces maxKeys by dropping the entry closest to expiring' },

  // ── declared because the gate no longer guesses whether something is "written to" (codex r4) ──────────────────
  // Removing that heuristic closed five bypasses at once, at the cost of these rows. Each is one line, and writing
  // them down is how the next real accumulator becomes visible instead of blending into an unexamined pile.
  { file: 'auth/oidc/test-entra.ts', cls: 'FakeEntra', prop: 'jwks', bound: 'test-only',
    why: 'the fake issuer’s key set, fixed at construction; only tests build one' },
  { file: 'billing/stripe.service.ts', cls: 'StripeService', prop: 'priceMap', bound: 'static-table',
    why: 'price-id → tier, built once from config at startup; nothing appends at runtime' },
  { file: 'billing/stripe.service.ts', cls: 'StripeService', prop: 'intervalMap', bound: 'static-table',
    why: 'price-id → billing interval, built once from config at startup' },
  { file: 'billing/platform-billing.controller.ts', cls: 'RefundHoldDecisionDto', prop: 'decisions', bound: 'request-scoped',
    why: 'request DTO discarded with the request; preview and confirm share prepareHeldDecision, which rejects non-arrays or more than 1000 choices before mapping, sorting or Stripe reads; exact displayed refund identities and duplicate choices are also checked' },
  { file: 'org/mt-access/mt-access.controller.ts', cls: 'SetAccessModeDto', prop: 'appPorts', bound: 'request-scoped',
    why: 'request DTO field, created per request and collected with it; length bounded by @ArrayMaxSize(64) (added 2026-07-27 — writing this justification is what revealed it was missing)' },
  { file: 'org/mt-access/mt-access.controller.ts', cls: 'SetDefaultsDto', prop: 'activatorSource', bound: 'request-scoped',
    why: 'request DTO field, validated at the trust boundary and discarded with the request' },
  { file: 'org/mt-access/network-control.port.ts', cls: 'GateDNetworkControl', prop: 'env', bound: 'static-table',
    why: 'a snapshot of process.env taken at construction; the port never writes to it' },
  { file: 'providers/aws/aws-adapter-client.ts', cls: 'AwsAdapterClient', prop: 'env', bound: 'static-table',
    why: 'a reference to process.env (tests swap in a fixed object); the client only reads the four AWS_ADAPTER_* switches and never writes to it' },
  { file: 'org/mt-domains/test-fakes.ts', cls: 'FakeResolver', prop: 'txtByName', bound: 'test-only',
    why: 'the fake resolver’s canned TXT answers, set by the test that constructs it' },
  { file: 'org/mt-domains/test-fakes.ts', cls: 'FakeResolver', prop: 'caaTree', bound: 'test-only',
    why: 'the fake resolver’s canned CAA chain, set by the test that constructs it' },
  { file: 'billing/platform-billing.controller.ts', cls: 'PlatformBillingController', prop: 'retryCursor', bound: 'tenant-count',
    why: 'one entry per root org that has used refund Retry — the id of the last record its previous press took, so the next resumes after it; a business quantity, not caller-inflatable' },
  { file: 'org/mt-domains/test-fakes.ts', cls: 'FakeResolver', prop: 'nsAnswer', bound: 'test-only',
    why: 'the fake resolver’s canned NS answer, set by the test that constructs it' },
  { file: 'mt-events/event-sources.controller.ts', cls: 'CreateEventSourceDto', prop: 'expectedSubscriptionNames', bound: 'request-scoped',
    why: 'request DTO field, released with the request; @ArrayMaxSize(4) caps the list, each name is capped at 128 characters, and EventSourcesService.create repeats the four-name bound for internal callers' },
  { file: 'org/mt-box-templates/box-template.dtos.ts', cls: 'DeleteTemplateFieldsDto', prop: 'dataDiskIds', bound: 'request-scoped',
    why: 'request DTO field (the data disks the delete dialog showed), created per request and collected with it; length bounded by @ArrayMaxSize(16) and each entry validated as a managed-disk id plus an instance id (REQ-BOX-TEMPLATE)' },
  { file: 'org/mt-idle/mt-idle.controller.ts', cls: 'PutDefaultsDto', prop: 'enabledWorkloads', bound: 'request-scoped',
    why: 'request DTO field, discarded with the request; length bounded by @ArrayMaxSize(WORKLOAD_VALUES.length) and @IsArray (both added 2026-07-27 — it previously validated elements only)' },
  { file: 'org/mt-assistant/assistant-stub.provider.ts', cls: 'RecordingAssistantProvider', prop: 'requests', bound: 'test-only',
    why: 'the e2e/unit recording provider (UI-P1-003 wave 8); assistantProviderFromEnv only ever returns the stub or the Claude provider, so a running process never builds it; reset() empties it between tests' },
  { file: 'org/mt-assistant/mt-assistant.controller.ts', cls: 'SettingsDto', prop: 'sources', bound: 'request-scoped',
    why: 'request DTO field, discarded with the request; @IsArray and @ArrayMaxSize(ASSISTANT_SOURCES.length) bound it and @IsIn(each) limits every entry to a known source' },
  { file: 'org/mt-assistant/mt-assistant.service.ts', cls: 'UserRateLimiter', prop: 'hits', bound: 'capped',
    why: 'per org+user key; each value is filtered to the last minute and holds at most USER_RATE.max (6) timestamps; the map is cleared when it passes 10,000 keys (a reset only relaxes the per-user limit briefly — the monthly budget is the money bound, held in Mongo)' },
  { file: 'org/mt-onboarding/iac-signing.ts', cls: 'IacKeyring', prop: 'byKid', bound: 'static-table',
    why: 'kid → signing key, loaded once at construction; a keyring is not appended to at runtime' },
  { file: 'org/mt-onboarding/mt-onboarding.controller.ts', cls: 'CompleteBindDto', prop: 'azure', bound: 'request-scoped',
    why: 'request DTO field; created per request and discarded with it' },
  { file: 'org/mt-reconcile/mt-reconcile.service.ts', cls: 'MtReconcileService', prop: 'status', bound: 'fixed-shape',
    why: 'the worker status object has a FIXED field set; the reachable growable field inside it is `runTimestamps`, declared separately above' },
  { file: 'org/mt-vms/mt-vmops.controller.ts', cls: 'SetScheduleDto', prop: 'days', bound: 'request-scoped',
    why: 'request DTO field; validated to weekday numbers and discarded with the request' },
  { file: 'org/mt-vms/mt-vms.controller.ts', cls: 'CreateScheduleDto', prop: 'days', bound: 'request-scoped',
    why: 'request DTO field; validated to weekday numbers and discarded with the request' },
  { file: 'org/org-security.controller.ts', cls: 'SetAllowlistDto', prop: 'cidrs', bound: 'request-scoped',
    why: 'request DTO field; length-validated at the trust boundary and discarded with the request' },
  { file: 'org/ownership/ownership-settlement.service.ts', cls: 'OwnershipSettlementService', prop: 'cursors', bound: 'tenant-count',
    why: 'one round-robin registry cursor per active organization; cleared on wrap and removed when the organization leaves the active iteration; no per-VM or request history accumulates' },
  { file: 'org/ownership/ownership-operations.service.ts', cls: 'OperationHandle', prop: 'ctx', bound: 'request-scoped',
    why: 'the request\'s own OrgContext (its subtree id list is the caller\'s); the handle is created per ownership request and dropped when that request ends — its renewal timer is cleared in `release` on every path' },
  { file: 'org/ownership/ownership-operations.service.ts', cls: 'OperationHandle', prop: 'op', bound: 'request-scoped',
    why: 'the operation record as last read (its `writes` ledger is the document\'s own, one entry per Azure write of ONE operation); the handle is per request and dropped with it' },
  { file: 'org/ownership/ownership-operations.service.ts', cls: 'OperationHandle', prop: 'resumeObservation', bound: 'request-scoped',
    why: 'one current VM observation per takeover handle, including that VM\'s tag-name list; assigned once, never appended across VMs or attempts, and discarded with the request' },
];

const key = (a: { file: string; cls: string; prop: string }) => `${a.file}::${a.cls}.${a.prop}`;

describe('in-memory accumulation inventory', () => {
  const files = FILES;
  const found = findAccumulators(PROGRAM, files, SRC); // shared program — see the header

  it('every growable collection in the api is DECLARED with the reason it is bounded', () => {
    const declared = new Set(INVENTORY.map(key));
    const undeclared = found.filter((a) => !declared.has(key(a)));
    // A new accumulator lands here. Do not delete the row to go green: work out what bounds it, add a row saying so,
    // and if nothing bounds it, that is a leak to fix (or an `UNBOUNDED` row plus a PLAN item).
    expect(undeclared.map((a) => `${key(a)} : ${a.type}`)).toEqual([]);
  });

  it('every inventory row still exists — a stale row would silently shrink the gate', () => {
    const present = new Set(found.map(key));
    expect(INVENTORY.filter((r) => !present.has(key(r))).map(key)).toEqual([]);
  });

  it('the sweep really ran (it must never pass by finding nothing)', () => {
    expect(files.length).toBeGreaterThan(200);
    expect(found.length).toBeGreaterThanOrEqual(45);
  });

  it('every row gives a checkable reason, not a reassurance', () => {
    for (const r of INVENTORY) {
      expect(r.why.length).toBeGreaterThan(20);
      expect(r.why).not.toMatch(/^(fine|ok|safe|bounded)\.?$/i);
    }
  });

  it('there are NO UNBOUNDED rows left — the five TTL-without-eviction caches were fixed (U6-MEM-1)', () => {
    // This list was five rows on 2026-07-27 and is now empty: all five moved to `BoundedKeyedCache`, so they are no
    // longer raw collections and the scan does not even see them. Kept as an assertion rather than deleted, so that
    // re-introducing a disclosed-but-unfixed leak is a deliberate edit here and not a quiet addition.
    expect(INVENTORY.filter((r) => r.bound === 'UNBOUNDED').map(key)).toEqual([]);
  });
});

/**
 * MUTATION PROOF — every probe the reviewer wrote and RAN against an earlier version, each asserted CAUGHT now.
 * Six of these were missed while the gate still guessed whether a collection was "written to"; removing that one
 * heuristic closed five of them at a stroke, which is why the filter is gone rather than patched.
 */
describe('accumulation inventory — catches every probe the reviewer executed', () => {
  const check = (src: string) => {
    const name = '/virtual/probe.ts';
    const sf = ts.createSourceFile(name, src, ts.ScriptTarget.ES2022, true);
    const opts: ts.CompilerOptions = { target: ts.ScriptTarget.ES2022, strict: true, skipLibCheck: true, noEmit: true };
    const base = ts.createCompilerHost(opts);
    const host: ts.CompilerHost = {
      ...base,
      getSourceFile: (f, v, e, sc) => (f === name ? sf : base.getSourceFile(f, v, e, sc)),
      fileExists: (f) => f === name || ts.sys.fileExists(f),
      readFile: (f) => (f === name ? src : ts.sys.readFile(f)),
    };
    return findAccumulators(ts.createProgram([name], opts, host), [name], '');
  };

  it.each([
    ['the positive control', 'export class PositiveControl { private readonly messages: string[] = []; enqueue(x: string) { this.messages.push(x); } }'],
    ['a CONSTRUCTOR PARAMETER PROPERTY', 'export class ParameterPropertyCache { constructor(private readonly entries = new Map<string, string>()) {} remember(k: string, v: string) { this.entries.set(k, v); } }'],
    ['the array behind a NAMED INTERFACE', 'interface State { messages: string[] } export class NamedWrapperQueue { private readonly state: State = { messages: [] }; enqueue(x: string) { this.state.messages.push(x); } }'],
    ['a mutator on the NEXT LINE', 'export class MultilineQueue { private readonly messages: string[] = []; enqueue(x: string) { this.messages\n      .push(x); } }'],
    ['an ALIASED receiver', 'export class AliasedQueue { private readonly messages: string[] = []; enqueue(x: string) { const q = this.messages; q.push(x); } }'],
    ['a subclass mutating a BASE class field', 'class QueueStorage { protected readonly messages: string[] = []; } export class InheritedQueue extends QueueStorage { enqueue(x: string) { this.messages.push(x); } }'],
    ['a Record INDEX SIGNATURE', 'export class RecordCache { private readonly entries: Record<string, string[]> = {}; remember(k: string, v: string) { (this.entries[k] ??= []).push(v); } }'],
    ['a class named nothing like a bus, with no publish method (the bypass that ended the arms race)', 'export class Relay { private retained: number[] = []; dispatch(e: number) { this.retained.push(e); } }'],
    ['a GETTER returning a collection', 'export class GetterQueue { private inner: string[] = []; get messages(): string[] { return this.inner; } }'],
    ['a STATIC collection', 'export class StaticQueue { private static messages: string[] = []; enqueue(x: string) { StaticQueue.messages.push(x); } }'],
  ])('%s', (_label, src) => {
    expect(check(src).length).toBeGreaterThan(0);
  });

  it('does NOT flag fixed-length binary — a crypto key is not a growable collection', () => {
    expect(check('export class CryptoService { private key: Buffer | null = null; }')).toEqual([]);
    expect(check('export class Reader { constructor(private buf: Uint8Array) {} }')).toEqual([]);
  });

  it('does NOT descend into a named CLASS — a collaborator holding a list is not this class’s accumulator', () => {
    // Descending into classes would flag every service holding a BoundedEventSink, and the noise would make the
    // inventory unreadable — which is the failure mode that makes a gate get deleted.
    expect(check('class BoundedEventSink<T> { private items: T[] = []; } export class Bus { private readonly sink = new BoundedEventSink<number>(); }')
      .filter((a) => a.cls === 'Bus')).toEqual([]);
  });

  it('a LOCAL holding one fetched document is not a sink, even when a closure captures it', () => {
    // Regression: this repo's document types extend the driver's `Document` (`{ [key: string]: any }`), so an
    // index-signature rule flagged `const box = await repo.getByAzureId(...)` as soon as `mapBox` gained a transaction
    // callback. A false positive here is not harmless — an inventory full of noise stops being read, which costs
    // exactly the visibility it exists for.
    expect(check('interface Doc { [k: string]: unknown } declare const repo: { get(): Promise<Doc | null> };' +
      ' export class SvcEvents { emit(e: number) { void e; } async run() { const doc = await repo.get(); const f = () => doc; return f; } }')
      .filter((a) => a.prop === 'doc')).toEqual([]);
  });

  it('but a DECLARED FIELD typed Record<string, X> is still caught — the position is what differs', () => {
    expect(check('export class RecordCache { private readonly entries: Record<string, string[]> = {}; }').length).toBeGreaterThan(0);
  });
});
