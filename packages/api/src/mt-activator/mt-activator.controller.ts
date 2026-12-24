import { Controller, Get, HttpCode, HttpException, HttpStatus, Param, Post, UseGuards } from '@nestjs/common';
import { OrgContextGuard } from '../org/org-context.guard';
import { OrgRoles, OrgRolesGuard } from '../org/org-roles.guard';
import { CurrentOrg } from '../org/current-org.decorator';
import type { OrgContext } from '../org/org.service';
import { MtActivatorService } from './mt-activator.service';
import { ConnectorHealthService } from './connector-health.service';
import { WakeError, wakeErrorStatus } from './wake-error';
import type { MtConnectorHealthV1, WakeResultV1 } from '../../../contracts/src/m6-activator';

/**
 * §3.2 — the UI / org-scoped wake control (the HUMAN path) + §7 the connector trust panel. SessionAuth +
 * OrgContext + per-route OrgRoles. Wake = a run-override USER action (operator+); the connector view is read-only
 * for any member but the controller filters infra topology detail from auditor/finops (§7.2). All resolution is
 * org-scoped (a cross-org id never resolves → not-found, 404). Mutating routes get CSRF + an audit row (in the
 * service). NOTE: under the global `/api` prefix these resolve to /api/v1/mt/...
 */
@Controller('v1/mt')
@UseGuards(OrgContextGuard, OrgRolesGuard)
export class MtActivatorController {
  constructor(
    private readonly activator: MtActivatorService,
    private readonly connector: ConnectorHealthService,
  ) {}

  /** Wake a box now (run-override) — operator+ only; a forbidden role is 403 (UI hides the button, §7.2). */
  @Post('vms/:id/wake')
  @OrgRoles('org-admin', 'operator')
  @HttpCode(HttpStatus.OK)
  async wake(@CurrentOrg() ctx: OrgContext, @Param('id') id: string): Promise<WakeResultV1> {
    try {
      return await this.activator.wakeByUi(ctx, id);
    } catch (err) {
      if (err instanceof WakeError) throw new HttpException({ error: err.message, code: err.category }, wakeErrorStatus(err.category));
      throw err;
    }
  }

  /** Poll the in-flight wake (the interstitial / UI status) — any org member, org-scoped. */
  @Get('wake/:boxId/status')
  async status(@CurrentOrg() ctx: OrgContext, @Param('boxId') boxId: string): Promise<WakeResultV1> {
    try {
      return await this.activator.getWakeStatus(ctx, boxId);
    } catch (err) {
      if (err instanceof WakeError) throw new HttpException({ error: err.message, code: err.category }, wakeErrorStatus(err.category));
      throw err;
    }
  }

  /**
   * §7 the connector/health trust panel — any org member sees the health STATUS; infra topology/version detail is
   * filtered out for auditor/finops (§7.2 — a read-only role must not learn the data-plane layout). The `detail`
   * strings here are status summaries, not raw host addrs/replica topology, so the summary view is role-safe; the
   * filtering hook removes any future detail-bearing fields for the summary-only roles.
   */
  @Get('connector')
  async connectorHealth(@CurrentOrg() ctx: OrgContext): Promise<MtConnectorHealthV1> {
    const view = await this.connector.health(ctx);
    const summaryOnly = ctx.role === 'auditor' || ctx.role === 'finops';
    if (!summaryOnly) return view;
    // summary-only roles: keep kind + status, redact any infra detail to a coarse label (no versions/addrs/topology).
    return {
      asOf: view.asOf,
      components: view.components.map((c) => ({ kind: c.kind, status: c.status, detail: coarseDetail(c.status) })),
    };
  }
}

/** A coarse, topology-free status label for summary-only roles (§7.2 — no deployment shape leaked). */
function coarseDetail(status: string): string {
  switch (status) {
    case 'healthy': return 'healthy';
    case 'degraded': return 'degraded';
    case 'down': return 'down';
    case 'not-deployed': return 'not deployed';
    default: return 'unknown';
  }
}
