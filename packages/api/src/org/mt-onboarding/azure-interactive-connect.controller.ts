import { interactiveMetricContext } from '../repos/azure-connection-metrics.repo';
import { Body, Controller, ForbiddenException, Get, Post, Query, Req, Res, UseGuards, HttpException, HttpStatus } from '@nestjs/common';
import type { Response } from 'express';
import { IsIn, IsOptional, IsString, Matches, MaxLength, MinLength } from 'class-validator';
import type { GatewayBoundRequest } from '../../auth/gateway-context.service';
import { OrgContextGuard } from '../org-context.guard';
import { CurrentOrg } from '../current-org.decorator';
import { OrgRoles, OrgRolesGuard } from '../org-roles.guard';
import type { OrgContext } from '../org.service';
import { AzureInteractiveConnectService, type InteractiveActor } from './azure-interactive-connect.service';
import { AzureInteractiveVmService } from '../mt-vms/azure-interactive-vm.service';

class StartInput {
  @IsOptional() @IsString() @Matches(/^[0-9a-f]{48}$/) metricAttemptId?: string;
  @IsOptional() @IsString() @Matches(/^[0-9a-f]{48}$/) connection?: string;
  @IsOptional() @IsString() @MaxLength(253) tenantId?: string;
}
class VmInput {
  @IsString() @Matches(/^[0-9a-f]{48}$/) connection!: string;
  @IsString() @MaxLength(512) resourceId!: string;
}
class PowerInput extends VmInput { @IsIn(['start', 'stop']) action!: 'start' | 'stop'; }
class DisconnectInput { @IsOptional() @IsString() @Matches(/^[0-9a-f]{48}$/) connection?: string; }
class ForgetDirectoryInput { @IsString() @Matches(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i) tenantId!: string; }
class CancelDiscoveryInput { @IsString() @Matches(/^[0-9a-f]{48}$/) discovery!: string; }
class SelectDirectoryInput extends CancelDiscoveryInput { @IsString() @Matches(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i) tenantId!: string; }
class RenewInput { @IsString() @Matches(/^[0-9a-f]{48}$/) connection!: string; }
class ConfigureInput {
  @IsString() @Matches(/^[0-9a-f]{48}$/) connection!: string;
  // Service validates the trimmed length and rejects controls before trimming.
  @IsString() @MinLength(1) name!: string;
  @IsString() @Matches(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i) subscriptionId!: string;
  @IsOptional() @IsString() @Matches(/^[a-zA-Z0-9_.()-]{1,90}$/) resourceGroup?: string;
}

export function interactiveActor(ctx: OrgContext, req: GatewayBoundRequest): InteractiveActor {
  const gw = req.gatewayContext;
  if (gw) {
    if (typeof gw.sessionBinding !== 'string' || !/^[0-9a-f]{64}$/.test(gw.sessionBinding)) throw new ForbiddenException('Reconnect through an updated gateway');
    return { userId: ctx.userId, orgId: ctx.orgId, session: `gateway:${gw.sessionBinding}` };
  }
  if (!req.sessionID) throw new ForbiddenException('Sign in before connecting Azure');
  return { userId: ctx.userId, orgId: ctx.orgId, session: `api:${req.sessionID}` };
}

@Controller('mt/azure-interactive')
@UseGuards(OrgContextGuard, OrgRolesGuard)
@OrgRoles('org-admin', 'operator')
export class AzureInteractiveConnectController {
  constructor(private readonly connections: AzureInteractiveConnectService, private readonly vms: AzureInteractiveVmService) {}
  @Get('status')
  async status(@CurrentOrg() ctx: OrgContext, @Req() req: GatewayBoundRequest) {
    const actor = interactiveActor(ctx, req), enabled = this.connections.enabled();
    const directoryHistory = enabled ? await this.connections.directoryHistory(actor) : { available: true, directories: [] };
    return { metricContext: interactiveMetricContext(actor), enabled, directoryHistory, discovery: enabled ? this.connections.discoveryStatus(actor) : { configured: false, pending: [] }, connections: enabled ? this.connections.list(actor) : [] };
  }
  @Post('select-directory')
  selectDirectory(@CurrentOrg() ctx: OrgContext, @Req() req: GatewayBoundRequest, @Body() input: SelectDirectoryInput) {
    return this.connections.selectDirectory(interactiveActor(ctx, req), input.discovery, input.tenantId);
  }
  @Post('cancel-discovery')
  cancelDiscovery(@CurrentOrg() ctx: OrgContext, @Req() req: GatewayBoundRequest, @Body() input: CancelDiscoveryInput) {
    this.connections.cancelDiscovery(interactiveActor(ctx, req), input.discovery); return { cancelled: true };
  }
  @Post('forget-directory')
  forgetDirectory(@CurrentOrg() ctx: OrgContext, @Req() req: GatewayBoundRequest, @Body() input: ForgetDirectoryInput) {
    return this.connections.forgetDirectory(interactiveActor(ctx, req), input.tenantId);
  }
  @Post('start')
  async start(@CurrentOrg() ctx: OrgContext, @Req() req: GatewayBoundRequest, @Body() input: StartInput) {
    return this.connections.start(interactiveActor(ctx, req), input.connection, input.tenantId, input.metricAttemptId);
  }
  @Post('disconnect')
  async disconnect(@CurrentOrg() ctx: OrgContext, @Req() req: GatewayBoundRequest, @Body() input: DisconnectInput = {}) { await this.connections.disconnectDurably(interactiveActor(ctx, req), input.connection); return { disconnected: true }; }
  @Post('configure')
  configure(@CurrentOrg() ctx: OrgContext, @Req() req: GatewayBoundRequest, @Body() input: ConfigureInput) {
    return this.connections.configure(interactiveActor(ctx, req), input);
  }
  @Post('renew')
  renew(@CurrentOrg() ctx: OrgContext, @Req() req: GatewayBoundRequest, @Body() input: RenewInput) {
    return this.connections.renew(interactiveActor(ctx, req), input.connection);
  }
  @Post('reauthorize')
  reauthorize(@CurrentOrg() ctx: OrgContext, @Req() req: GatewayBoundRequest, @Body() input: RenewInput) {
    return this.connections.reauthorize(interactiveActor(ctx, req), input.connection);
  }
  @Post('disconnect-session')
  disconnectSession(@CurrentOrg() ctx: OrgContext, @Req() req: GatewayBoundRequest) { this.connections.disconnectSession(interactiveActor(ctx, req)); return { disconnected: true }; }
  @Get('resource-groups')
  groups(@CurrentOrg() ctx: OrgContext, @Req() req: GatewayBoundRequest, @Query('connection') connection: string, @Query('subscription') subscription: string) {
    return this.connections.resourceGroups(interactiveActor(ctx, req), connection, subscription);
  }
  @Get('vms')
  list(@CurrentOrg() ctx: OrgContext, @Req() req: GatewayBoundRequest, @Query('connection') connection: string, @Query('subscription') subscription: string, @Query('resourceGroup') rg?: string) {
    return this.vms.list(interactiveActor(ctx, req), connection, subscription, rg);
  }
  @Get('vm')
  details(@CurrentOrg() ctx: OrgContext, @Req() req: GatewayBoundRequest, @Query('connection') connection: string, @Query('resourceId') resourceId: string) {
    return this.vms.details(interactiveActor(ctx, req), connection, resourceId);
  }
  @Post('enroll')
  async enroll(@CurrentOrg() ctx: OrgContext, @Req() req: GatewayBoundRequest, @Body() input: VmInput) {
    await this.vms.enroll(ctx, interactiveActor(ctx, req), input.connection, input.resourceId); return { enrolled: true };
  }
  @Post('power')
  power(@CurrentOrg() ctx: OrgContext, @Req() req: GatewayBoundRequest, @Body() input: PowerInput) {
    return this.vms.power(ctx, interactiveActor(ctx, req), input.connection, input.resourceId, input.action);
  }
}

/** Cloud consent returns to the SAME authenticated application actor and organization. */
@Controller('mt/azure-interactive')
@UseGuards(OrgContextGuard, OrgRolesGuard)
@OrgRoles('org-admin', 'operator')
export class AzureInteractiveOAuthController {
  constructor(private readonly connections: AzureInteractiveConnectService) {}
  @Get('callback')
  async callback(@CurrentOrg() ctx: OrgContext, @Req() req: GatewayBoundRequest, @Res() res: Response, @Query('state') state?: string, @Query('code') code?: string) {
    res.setHeader('Cache-Control', 'no-store'); res.setHeader('Referrer-Policy', 'no-referrer');
    /**
     * THE OUTCOME IS AN ALLOWLISTED CODE, not one word for everything (2026-09-25, finding
     * `interactive-first-discovery-failure-strands-the-customer`).
     *
     * Every failure used to collapse to `failed`, and the screen printed one sentence — so "Azure refused your
     * account", "you came back in a different browser" and "the network broke" were indistinguishable, and the
     * person had nothing to act on. The code is chosen from a FIXED set here, never derived from the exception's
     * text: an error message is attacker- and provider-influenced, and putting it in a redirect would hand a
     * stranger a way to write on our screen (§5.1).
     */
    let result: 'connected' | 'directory-required' | 'directory-selection-required' | 'discovery-empty' | 'discovery-failed' | 'expired' | 'refused' | 'browser' | 'failed' = 'connected';
    let connectionId: string | undefined;
    let discoveryId: string | undefined;
    try {
      if (typeof state !== 'string' || state.length > 128 || (code !== undefined && typeof code !== 'string')) throw new Error();
      const next = await this.connections.callback(state, code ?? '', interactiveActor(ctx, req));
      if (next && 'authorizeUrl' in next) { res.redirect(next.authorizeUrl); return; }
      if (next && 'outcome' in next) result = next.outcome;
      if (next && 'discoveryId' in next && /^[0-9a-f]{48}$/.test(next.discoveryId)) discoveryId = next.discoveryId;
      if (next && 'connectionId' in next && /^[0-9a-f]{48}$/.test(next.connectionId)) connectionId = next.connectionId;
    } catch (err) {
      const status = err instanceof HttpException ? err.getStatus() : 0;
      const text = err instanceof Error ? err.message : '';
      // ORDER MATTERS, and it is ordered from the MOST specific fact to the least. A reauth-coded refusal is an
      // EXPIRY, not a refusal of access — reading it as "refused" would tell the customer their account lacks
      // rights when the token simply ran out (round-10 review). The browser mismatch is checked on its own wording
      // because the service now says something different when the attempt merely expired.
      const body = err instanceof HttpException ? err.getResponse() : undefined;
      const code = typeof body === 'object' && body !== null ? (body as { code?: unknown }).code : undefined;
      result = code === 'azure-reauth-required' || (status === HttpStatus.FORBIDDEN && code === 'azure-connection-unavailable') ? 'expired'
        : /does not belong to this browser session/.test(text) ? 'browser'
          : /expired|cancelled|already been used|already used/.test(text) ? 'expired'
            : status === HttpStatus.FORBIDDEN ? 'refused'
              : 'failed';
    }
    // Operator-configured SPA origin only; no callback/query-controlled open redirect.
    const target = process.env.AZURE_INTERACTIVE_WEB_ORIGIN ?? '';
    if (target && !/^https:\/\/[a-zA-Z0-9.-]+(?::[0-9]+)?$/.test(target)) throw new ForbiddenException('Invalid application origin configuration');
    res.redirect(`${target}/accounts?azure_connection=${result}${result === 'connected' && connectionId ? `&azure_connection_id=${connectionId}` : ''}${result === 'directory-selection-required' && discoveryId ? `&azure_discovery_id=${discoveryId}` : ''}`);
  }
}
