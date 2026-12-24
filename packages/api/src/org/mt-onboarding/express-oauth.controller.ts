import { Body, Controller, Get, HttpStatus, Logger, Post, Query, Req, Res, UseGuards, BadRequestException } from '@nestjs/common';
import type { Response } from 'express';
import { IsOptional, IsString, MaxLength } from 'class-validator';
import type { GatewayBoundRequest } from '../../auth/gateway-context.service';
import type { OrgContext } from '../org.service';
import { CurrentOrg } from '../current-org.decorator';
import { OrgContextGuard } from '../org-context.guard';
import { OrgRoles, OrgRolesGuard } from '../org-roles.guard';
import { ExpressConnectService, expressActorBinding, type ExpressActor } from './express-connect.service';
import { ExpressOAuthStateRepo } from './express-oauth-state.repo';
import { ExpressTokenReader } from './express-token-reader';
import { interactiveActor } from './azure-interactive-connect.controller';

class SigninPostDto {
  @IsOptional() @IsString() @MaxLength(8192) id_token?: string;
  @IsOptional() @IsString() @MaxLength(512) state?: string;
  @IsOptional() @IsString() @MaxLength(128) error?: string;
  @IsOptional() @IsString() @MaxLength(512) error_description?: string;
}

/** GET authorization returns retain SameSite=Lax cookies. A cloud callback never creates an application session. */
@Controller('mt/express/oauth')
@UseGuards(OrgContextGuard, OrgRolesGuard)
@OrgRoles('org-admin')
export class ExpressOAuthController {
  private readonly log = new Logger(ExpressOAuthController.name);
  constructor(private readonly express: ExpressConnectService, private readonly states: ExpressOAuthStateRepo,
    private readonly tokens: ExpressTokenReader) {}

  /** Compatibility refusal: an old implicit-token request cannot advance the new flow. */
  @Post('signin-callback')
  async signinCallback(@Body() _dto: SigninPostDto, @Res() res: Response): Promise<void> {
    this.bounce(res, 'restart Azure connection to use authorization code sign-in');
  }

  @Get('code-callback')
  async codeCallback(@Query('code') code: string | undefined, @Query('state') state: string | undefined,
    @Query('error') error: string | undefined, @Res() res: Response,
    @CurrentOrg() ctx?: OrgContext, @Req() req?: GatewayBoundRequest): Promise<void> {
    this.headers(res);
    const actor = this.actor(ctx,req);
    const resolved = state && state.length <= 512 ? await this.states.consume(state,'code',expressActorBinding(ctx!,actor)) : null;
    if (!resolved || resolved.orgId !== ctx!.orgId) return this.bounce(res,'this authorization does not belong to this application session');
    try {
      const result = await this.express.redeemAuthorizationCode(ctx!,resolved.attemptId,{code,state,error},actor);
      if (result.authorizationUrl) { res.redirect(HttpStatus.FOUND,result.authorizationUrl); return; }
      if (result.consentUrl) { res.redirect(HttpStatus.FOUND,result.consentUrl); return; }
      this.bounce(res,null,resolved.attemptId);
    } catch {
      this.log.warn(`Express code callback refused attempt=${resolved.attemptId}`);
      this.bounce(res,'Azure authorization could not be verified; restart the connection',resolved.attemptId);
    }
  }

  @Get('consent-callback')
  async consentCallback(@Query('state') state: string | undefined, @Query('admin_consent') adminConsent: string | undefined,
    @Query('tenant') tenant: string | undefined, @Query('error') error: string | undefined, @Res() res: Response,
    @CurrentOrg() ctx?: OrgContext, @Req() req?: GatewayBoundRequest): Promise<void> {
    this.headers(res);
    const actor = this.actor(ctx,req);
    const resolved = state && state.length <= 512 ? await this.states.consume(state,'consent',expressActorBinding(ctx!,actor)) : null;
    if (!resolved || resolved.orgId !== ctx!.orgId) return this.bounce(res,'this approval does not belong to this application session');
    try {
      await this.express.consentCallback(ctx!,resolved.attemptId,{state,admin_consent:adminConsent,tenant,error},actor);
      this.bounce(res,null,resolved.attemptId);
    } catch {
      this.log.warn(`Express consent callback refused attempt=${resolved.attemptId}`);
      this.bounce(res,'Azure approval could not be verified',resolved.attemptId);
    }
  }
  private actor(ctx?: OrgContext, req?: GatewayBoundRequest): ExpressActor {
    if (!ctx || !req) throw new BadRequestException('an authenticated application session is required');
    return {...interactiveActor(ctx,req),kind:'app'};
  }
  private headers(res: Response) { res.setHeader('Cache-Control','no-store'); res.setHeader('Referrer-Policy','no-referrer'); }
  private bounce(res: Response, reason: string | null, attemptId?: string): void {
    const base = (process.env.APP_BASE_URL ?? '').replace(/\/+$/,'');
    const query = new URLSearchParams();
    if (attemptId) query.set('attempt',attemptId);
    if (reason) query.set('reason',reason);
    res.redirect(HttpStatus.FOUND,`${base}/accounts?${query}`);
  }
}
