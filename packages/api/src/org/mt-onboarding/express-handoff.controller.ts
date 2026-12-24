import { BadRequestException, Body, Controller, ForbiddenException, Get, Post, Query, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { IsOptional, IsString, Matches, MaxLength } from 'class-validator';
import { Public } from '../../auth/public.decorator';
import type { OrgContext } from '../org.service';
import { ExpressHandoffRepo } from './express-handoff.repo';
import { ExpressConnectService, expressActorBinding } from './express-connect.service';
import { ExpressOAuthStateRepo } from './express-oauth-state.repo';
import { requireExpressConfig } from './express-config';
import { CONNECT_LIMITS } from './connect-time-limits';

const COOKIE = 'express_handoff';
class RedeemDto {
  @IsString() @Matches(/^[a-z0-9]{1,80}$/i) orgId!: string;
  @IsString() @Matches(/^ea[0-9a-f]{24}$/) attemptId!: string;
  @IsString() @MaxLength(256) token!: string;
}
class DiscoverDto { @IsOptional() @IsString() @Matches(/^[0-9a-f-]{36}$/i) subscriptionId?: string; }
class ScopeDto { @IsString() @MaxLength(300) scope!: string; }
class GrantDto { @IsString() @Matches(/^[0-9a-f]{64}$/) previewDigest!: string; }

/** Its cookie is a capability for exactly one attempt. It cannot authenticate any application route. */
@Public()
@Controller('mt/express/handoff')
export class ExpressHandoffController {
  constructor(private readonly guests: ExpressHandoffRepo, private readonly express: ExpressConnectService,
    private readonly states: ExpressOAuthStateRepo) {}

  @Post('redeem')
  async redeem(@Req() req: Request, @Res({passthrough:true}) res: Response, @Body() body: RedeemDto) {
    this.mutation(req); this.headers(res);
    const result = await this.express.redeemHandoff(this.ctx(body.orgId),body.attemptId,body.token,req.ip ?? '');
    res.cookie(COOKIE,result.session,{httpOnly:true,secure:true,sameSite:'lax',path:'/api/mt/express/handoff',maxAge:CONNECT_LIMITS.guestSessionMs});
    return result.attempt;
  }
  @Get('session')
  async session(@Req() req: Request, @Res({passthrough:true}) res: Response) {
    this.headers(res); const guest = await this.resolve(req);
    return this.express.get(guest.ctx,guest.attemptId);
  }
  @Post('discover')
  async discover(@Req() req: Request, @Body() body: DiscoverDto) {
    this.mutation(req); const guest = await this.resolve(req);
    return this.express.discover(guest.ctx,guest.attemptId,body.subscriptionId);
  }
  @Post('scope')
  async scope(@Req() req: Request, @Body() body: ScopeDto) {
    this.mutation(req); const guest = await this.resolve(req);
    return this.express.chooseScope(guest.ctx,guest.attemptId,body.scope);
  }
  @Post('grant')
  async grant(@Req() req: Request, @Body() body: GrantDto) {
    this.mutation(req); const guest = await this.resolve(req);
    return this.express.grant(guest.ctx,guest.attemptId,body.previewDigest);
  }
  /** W2 — a refused Microsoft return gets a fresh request for the same administrator session, not a dead end. */
  @Post('authorize')
  async authorize(@Req() req: Request) {
    this.mutation(req); const guest = await this.resolve(req);
    return this.express.reissueGuestAuthorization(guest.ctx,guest.attemptId,guest.raw,req.ip ?? '');
  }
  @Get('code-callback')
  async callback(@Req() req: Request,@Res() res: Response,@Query('state') state?: string,@Query('code') code?: string,@Query('error') error?: string) {
    this.headers(res);
    const guest = await this.resolve(req);
    const actor = {kind:'guest' as const,userId:'express-guest',session:guest.raw};
    const resolved = state && state.length <= 512 ? await this.states.consume(state,'code',expressActorBinding(guest.ctx,actor)) : null;
    if (!resolved || resolved.orgId !== guest.ctx.orgId || resolved.attemptId !== guest.attemptId) throw new BadRequestException('this authorization does not belong to this administrator session');
    let result = 'ready';
    try { await this.express.redeemAuthorizationCode(guest.ctx,guest.attemptId,{state,code,error},actor); }
    catch { result = 'refused'; }
    res.redirect(`${requireExpressConfig().browserOrigin}/express-handoff?result=${result}`);
  }
  private async resolve(req: Request) {
    const raw = typeof req.cookies?.[COOKIE] === 'string' ? req.cookies[COOKIE] as string : '';
    const stored = await this.guests.guestSession(raw);
    if (!stored) throw new ForbiddenException('administrator session expired or invalid');
    const ctx = this.ctx(stored.orgId);
    await this.express.assertGuest(ctx,stored.attemptId,raw,req.ip ?? '');
    return {ctx,attemptId:stored.attemptId,raw};
  }
  private mutation(req: Request) {
    const config = requireExpressConfig();
    if (!config.handoffCodeRedirectUri || req.get('Origin') !== config.browserOrigin || req.get('X-Express-Handoff') !== '1') {
      throw new ForbiddenException('administrator requests require the same application origin');
    }
  }
  private ctx(orgId: string): OrgContext { return {orgId,userId:'express-guest'} as OrgContext; }
  private headers(res: Response) { res.setHeader('Cache-Control','no-store');res.setHeader('Referrer-Policy','no-referrer'); }
}
