import { Inject, Injectable } from '@nestjs/common';
import { MongoAccountsRepo } from '../org/repos/accounts.repo';
import type { OrgContext } from '../org/org.service';
import { RECONCILE_STATUS, type ReconcileStatusProvider } from './activator.tokens';
import type {
  ConnectorComponentHealthV1,
  ConnectorComponentStatus,
  MtConnectorHealthV1,
} from '../../../contracts/src/m6-activator';

/**
 * The `/mt/connector` trust panel (design §7) — a READ-ONLY honest-labelled health view. JTBD: "is wake/power/
 * events trustworthy right now?". HONEST LABELLING (§1.8, §7): a not-yet-deployed appliance (connector/activator/
 * agent/event-pipeline — GATE-D, M7) shows a CANDID `not-deployed`, NEVER a fabricated "healthy". The rows that
 * are REAL NOW are the credential/account health (mt-accounts secret-expiry) + the reconcile worker (mt-reconcile
 * getStatus). The "role" row is labelled credential/account health (secret-expiry is credential-material health,
 * NOT proof of least-priv role correctness — codex §11.1).
 *
 * Infra topology/version detail (versions, replica topology, heartbeat ages, host addrs) is filtered out of this
 * SUMMARY view; the controller applies the §7.2 RBAC (auditor/finops see status only — no deployment shape).
 */
const SECRET_EXPIRY_WARN_DAYS = 30;

@Injectable()
export class ConnectorHealthService {
  constructor(
    private readonly accounts: MongoAccountsRepo,
    @Inject(RECONCILE_STATUS) private readonly reconcile: ReconcileStatusProvider,
  ) {}

  async health(ctx: OrgContext, nowMs = Date.now()): Promise<MtConnectorHealthV1> {
    const components: ConnectorComponentHealthV1[] = [];

    // --- REAL NOW: credential/account health (secret-expiry) — NOT a least-priv role proof (codex §11.1). ---
    components.push(await this.credentialRow(ctx, nowMs));

    // --- REAL NOW: the reconcile worker (live getStatus — stalled is computed live, §3.7). ---
    components.push(this.workerRow());

    // --- HONEST: appliances not yet deployed (GATE-D / M7). Candid `not-deployed`, never a fabricated healthy. ---
    components.push({ kind: 'connector', status: 'not-deployed', detail: 'not deployed — install the connector (M7)' });
    components.push({ kind: 'activator', status: 'not-deployed', detail: 'not deployed — install the activator (M7)' });
    components.push({ kind: 'agent', status: 'not-deployed', detail: 'no in-VM agent reporting (advisory; fail-open — never auto-stops)' });
    components.push({ kind: 'event-pipeline', status: 'not-deployed', detail: 'awaiting connector heartbeats' });

    return { components, asOf: new Date(nowMs).toISOString() };
  }

  private async credentialRow(ctx: OrgContext, nowMs: number): Promise<ConnectorComponentHealthV1> {
    const accounts = await this.accounts.list(ctx);
    if (accounts.length === 0) return { kind: 'role', status: 'not-deployed', detail: 'no accounts connected' };
    let soonest: number | null = null;
    for (const a of accounts) {
      const exp = a.secretExpiresAt ? new Date(a.secretExpiresAt).getTime() : null;
      if (exp !== null && (soonest === null || exp < soonest)) soonest = exp;
    }
    if (soonest === null) {
      return { kind: 'role', status: 'healthy', detail: `${accounts.length} account(s) · secret-less / no expiry` };
    }
    const days = Math.floor((soonest - nowMs) / 86_400_000);
    if (days < 0) return { kind: 'role', status: 'down', detail: 'a credential has EXPIRED — reconnect the account' };
    const status: ConnectorComponentStatus = days <= SECRET_EXPIRY_WARN_DAYS ? 'degraded' : 'healthy';
    return { kind: 'role', status, detail: `credential expiring in ${days}d` };
  }

  private workerRow(): ConnectorComponentHealthV1 {
    const s = this.reconcile.getStatus();
    if (s.stalled) return { kind: 'worker', status: 'down', detail: 'reconcile worker STALLED — may be stuck (not progressing)' };
    if (!s.lastRunOk) return { kind: 'worker', status: 'degraded', detail: 'reconcile worker last run had errors' };
    const age = s.lastRunAt ? `last run ${this.ageSec(s.lastRunAt)}s ago` : 'no run yet';
    return { kind: 'worker', status: s.lastRunAt ? 'healthy' : 'unknown', detail: `reconcile worker converging · ${age}` };
  }

  private ageSec(iso: string): number {
    return Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
  }
}
