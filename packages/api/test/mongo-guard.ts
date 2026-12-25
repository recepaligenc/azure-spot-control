/**
 * SHARED e2e Mongo-requiredness guard — the single source of truth for "was a Mongo run intended?"
 * and the loud fail that stops a silent false-green.
 *
 * WHY THIS EXISTS (mirror of mongo-required-guard.e2e-spec.ts's rationale):
 * Every multi-tenant isolation e2e begins with `let mongoOn = false; ... mongoOn = mongo.isConnected(); ... if
 * (!mongoOn) return;` so the suite can run unit-style WITHOUT Mongo. That skip is legitimate ONLY when no Mongo run
 * was intended. The hazard (it actually bit us): run ONE such spec file ALONE with E2E_MONGO_REQUIRED=1 (or a
 * MONGO_URI set) while Mongo is DOWN — every isolation test silently skips and the file goes GREEN while proving
 * nothing about tenant isolation. The standalone loud check (mongo-required-guard.e2e-spec.ts) is a SEPARATE file,
 * so it isn't part of a single-file run and can't catch this.
 *
 * THE FIX: each isolation spec calls `assertMongoIfRequired(mongoOn)` in its beforeAll, immediately after computing
 * the connection flag. When Mongo was required but the app is NOT connected, this THROWS in beforeAll → the whole
 * suite fails LOUDLY instead of skip-green — even when the file is run alone. The per-test `if (!mongoOn) return`
 * guards stay untouched, so the intentional no-Mongo run remains green.
 *
 * SELF-SETTING SPECS (mt-reconcile / mt-idle / mongo-isolation): those files overwrite `process.env.MONGO_URI` with
 * a replica-set default inside their beforeAll. If requiredness were read live AFTER that overwrite it would ALWAYS
 * report "required" and break the legitimate no-Mongo run. To reflect OPERATOR intent — not a spec's self-default —
 * requiredness is SNAPSHOT once at module-load (before any beforeAll runs, since specs import this at their top and
 * Jest loads each spec file in its own module registry). `mongoRequired()` returns that pristine snapshot.
 */

// Snapshot at first import (per Jest file-isolated module registry) — this runs before any spec's beforeAll can
// mutate process.env.MONGO_URI, so it captures the operator's intent, not a spec's self-default.
const MONGO_WAS_REQUIRED_AT_LOAD: boolean =
  !!process.env.MONGO_URI || process.env.E2E_MONGO_REQUIRED === '1';

/**
 * True when a Mongo-backed e2e run was INTENDED: MONGO_URI was set (a Mongo run was asked for) OR
 * E2E_MONGO_REQUIRED=1 (the explicit CI contract — also catches an accidentally-OMITTED MONGO_URI). Reflects the
 * pristine operator intent captured at module-load, not any per-spec self-default of process.env.MONGO_URI.
 */
export function mongoRequired(): boolean {
  return MONGO_WAS_REQUIRED_AT_LOAD;
}

/**
 * Fail LOUDLY when Mongo was required but the app didn't connect — instead of letting the isolation tests
 * silent-skip to a hollow green. Call in each isolation spec's beforeAll, right after computing the connection flag.
 * A no-op when Mongo wasn't required (the intentional unit-style run) or when it IS connected.
 */
export function assertMongoIfRequired(mongoOn: boolean): void {
  if (mongoRequired() && !mongoOn) {
    throw new Error(
      'Mongo e2e REQUIRED (MONGO_URI set or E2E_MONGO_REQUIRED=1) but the app is NOT connected — refusing to ' +
        'silent-skip the isolation tests (that would false-green while proving nothing about tenant isolation). ' +
        'Start Mongo (`docker start spotctl-mongo`) and set ' +
        'MONGO_URI="mongodb://localhost:27018/idlezero_test?directConnection=true" (directConnection=true, NOT ' +
        'replicaSet=rs0 — the dockerized single-node rs advertises an unreachable container hostname).',
    );
  }
}

/** Two explicit loopback test ports; no arbitrary service or production-port opt-in. */
export function localTestMongoPort(env: NodeJS.ProcessEnv = process.env): string | null {
  const port = env.E2E_LOCAL_MONGO_PORT ?? '27018';
  return port === '27018' || port === '27019' ? port : null;
}

/** Metadata boundary only; callers must still assert a real connected replica set. */
export function isLocalTestMongo(env: NodeJS.ProcessEnv = process.env): boolean {
  try {
    const uri = new URL(env.MONGO_URI ?? '');
    return env.NODE_ENV === 'test' && uri.protocol === 'mongodb:' && !uri.username && !uri.password &&
      ['localhost', '127.0.0.1'].includes(uri.hostname) && uri.port === localTestMongoPort(env) &&
      /^idlezero_e2e_[a-f0-9]{16}_w\d+$/.test(env.MONGO_DB ?? '');
  } catch { return false; }
}

/** Preserve the existing CI exception: test process, loopback27017 and the reserved worker database only. */
export function isIsolatedTestMongo(env: NodeJS.ProcessEnv = process.env): boolean {
  if (isLocalTestMongo(env)) return true;
  try {
    const uri = new URL(env.MONGO_URI ?? '');
    return env.NODE_ENV === 'test' && env.CI === 'true' && uri.protocol === 'mongodb:' && !uri.username && !uri.password &&
      ['localhost', '127.0.0.1'].includes(uri.hostname) && uri.port === '27017' && /^idlezero_test_w\d+$/.test(env.MONGO_DB ?? '');
  } catch { return false; }
}
