import { ConflictException, Inject, Injectable, Logger } from '@nestjs/common';
import { AllowedNames, type NameGeneration, type UsableNames } from '../../azure/ownership-names';
import { API_DB_USER } from '../../mongo/api-login';

/**
 * THE CHECK BEFORE A NEW CONNECTION OR DOMAIN GETS THE IDLEZERO NAMES (OSS-P2-005 wave 4 step 2, plan section 6).
 *
 * A build from before the second name generation does not check those names everywhere. The database fence keeps such a
 * build out: `infra/mongo/db-init.js` replaces the logins and then writes `loginGeneration: 2`. This guard proves that the
 * fence is in place in THIS database before anything of generation 2 is written. It is asked with the generation about
 * to be used; generation 1 needs no proof. The answer is never stored: every later step asks again.
 */
export const NEW_NAMES_EVIDENCE = Symbol('NEW_NAMES_EVIDENCE');
export interface NewNamesEvidence {
  database(): Promise<{ login: string | null; loginGeneration: unknown }>;
  /** The name generations the running AWS adapter can check; null when it does not say. */
  awsNamesTables(): Promise<readonly number[] | null>;
}

const LOGIN_GENERATION = 2;
const MESSAGE = {
  logins: 'The database logins are not updated yet. Restart IdleZero with this version, then try again.',
  'no-login': 'This database has no logins, so IdleZero cannot keep an older version out of it. Start IdleZero with its own database setup, then try again.',
  'aws-service': 'The AWS service needs an update first. Update it, then try again.',
  // The web app repeats this sentence for a setup that stopped here (ExpressConnectFlow, `names-not-ready`).
  unknown: 'IdleZero could not check that every part is up to date. Try again; if it repeats, see the log.',
} as const;
export type NewNamesRefusal = keyof typeof MESSAGE;

export class NewNamesNotReady extends ConflictException {
  constructor(readonly reason: NewNamesRefusal) { super({ code: 'new-names-not-ready', message: MESSAGE[reason] }); }
}

@Injectable()
export class NewNamesGuard {
  private readonly logger = new Logger(NewNamesGuard.name);
  constructor(@Inject(NEW_NAMES_EVIDENCE) private readonly evidence: NewNamesEvidence) {}

  async allow(generation: NameGeneration, cloud?: 'aws'): Promise<UsableNames> {
    if (generation === 1) return 1;
    const db = await this.read('database', () => this.evidence.database());
    if (db.login === null) this.refuse('no-login', 'the database connection has no login');
    if (db.login !== API_DB_USER) this.refuse('logins', 'this process is not logged in with the current database login');
    if (db.loginGeneration !== LOGIN_GENERATION) this.refuse('logins', 'the installation mark does not record the current login generation');
    if (cloud === 'aws') {
      const tables = await this.read('AWS service', () => this.evidence.awsNamesTables());
      if (!tables?.includes(generation)) this.refuse('aws-service', 'the AWS service does not hold the name table');
    }
    return new AllowedNames(generation);
  }

  private async read<T>(what: string, ask: () => Promise<T>): Promise<T> {
    try { return await ask(); }
    // The error's name only: its text can hold an address.
    catch (err) { return this.refuse('unknown', `the ${what} could not be asked (${err instanceof Error ? err.name : 'non-error value'})`); }
  }

  private refuse(reason: NewNamesRefusal, condition: string): never {
    this.logger.warn(`IdleZero names refused (${reason}): ${condition}`);
    throw new NewNamesNotReady(reason);
  }
}

/** For services that hold the guard as an optional dependency: without a guard, only generation 1 passes. */
export async function allowNames(guard: NewNamesGuard | undefined, generation: NameGeneration, cloud?: 'aws'): Promise<UsableNames> {
  if (guard) return guard.allow(generation, cloud);
  if (generation === 1) return 1;
  throw new NewNamesNotReady('unknown');
}
