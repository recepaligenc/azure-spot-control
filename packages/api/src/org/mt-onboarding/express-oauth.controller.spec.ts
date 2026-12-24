import { ExpressOAuthController } from './express-oauth.controller';
import { expressActorBinding } from './express-connect.service';
import type { OrgContext } from '../org.service';
import type { GatewayBoundRequest } from '../../auth/gateway-context.service';
import type { Response } from 'express';
import { IS_PUBLIC_KEY } from '../../auth/public.decorator';

const ctx={orgId:'org1',userId:'u1',role:'org-admin'} as OrgContext;
const req={sessionID:'s1',session:{userId:'u1'}} as GatewayBoundRequest;
function harness(){
 const express={redeemAuthorizationCode:jest.fn(async()=>({consentUrl:'https://login.microsoftonline.com/tenant/adminconsent'})),consentCallback:jest.fn(async()=>({state:'granting'}))};
 const states={consume:jest.fn(async()=>({orgId:'org1',attemptId:'a1'}))};
 const res={redirect:jest.fn(),setHeader:jest.fn()} as unknown as Response;
 return {express,states,res,controller:new ExpressOAuthController(express as never,states as never,{} as never)};
}
it('code callback binds state to the same actor, org and session before redeeming',async()=>{
 const h=harness();await h.controller.codeCallback('secret-code','raw-state',undefined,h.res,ctx,req);
 const actor={kind:'app' as const,userId:'u1',orgId:'org1',session:'api:s1'};
 expect(h.states.consume).toHaveBeenCalledWith('raw-state','code',expressActorBinding(ctx,actor));
 expect(h.express.redeemAuthorizationCode).toHaveBeenCalledWith(ctx,'a1',{code:'secret-code',state:'raw-state',error:undefined},actor);
 expect(h.res.redirect).toHaveBeenCalledWith(302,'https://login.microsoftonline.com/tenant/adminconsent');
});
it('automatically redirects verified identity routing to ARM before considering consent',async()=>{
 const h=harness();
 h.express.redeemAuthorizationCode.mockResolvedValue({authorizationUrl:'https://login.microsoftonline.com/tenant/oauth2/v2.0/authorize',consentUrl:'unused'} as never);
 await h.controller.codeCallback('identity-code','raw-state',undefined,h.res,ctx,req);
 expect(h.res.redirect).toHaveBeenCalledWith(302,'https://login.microsoftonline.com/tenant/oauth2/v2.0/authorize');
});
it('no application actor cannot redeem even a matching raw state',async()=>{
 const h=harness();await expect(h.controller.codeCallback('c','s',undefined,h.res)).rejects.toThrow(/application session/);
 expect(h.states.consume).not.toHaveBeenCalled();
});
it('wrong session or wrong state fails without redemption',async()=>{
 const h=harness();h.states.consume.mockResolvedValue(null as never);
 await h.controller.codeCallback('c','s',undefined,h.res,ctx,req);
 expect(h.express.redeemAuthorizationCode).not.toHaveBeenCalled();
});
it('a state resolved to another organization never advances it',async()=>{
 const h=harness();h.states.consume.mockResolvedValue({orgId:'other',attemptId:'a2'});
 await h.controller.codeCallback('c','s',undefined,h.res,ctx,req);
 expect(h.express.redeemAuthorizationCode).not.toHaveBeenCalled();
});
it('provider error details and authorization codes never enter redirects',async()=>{
 const h=harness();h.express.redeemAuthorizationCode.mockRejectedValue(new Error('sensitive-provider-error secret-code'));
 await h.controller.codeCallback('secret-code','raw-state',undefined,h.res,ctx,req);
 expect(JSON.stringify((h.res.redirect as jest.Mock).mock.calls)).not.toMatch(/sensitive-provider-error|secret-code|raw-state/);
 expect(h.res.setHeader).toHaveBeenCalledWith('Referrer-Policy','no-referrer');
});
it('consent callback uses its own purpose and identical actor binding',async()=>{
 const h=harness();await h.controller.consentCallback('s','True','tenant',undefined,h.res,ctx,req);
 expect(h.states.consume).toHaveBeenCalledWith('s','consent',expect.any(String));
 expect(h.express.consentCallback).toHaveBeenCalledWith(ctx,'a1',{state:'s',admin_consent:'True',tenant:'tenant',error:undefined},expect.objectContaining({kind:'app'}));
});
it('OAuth returns are application-session routes, distinct from guest capabilities',()=>{
 expect(Reflect.getMetadata(IS_PUBLIC_KEY,ExpressOAuthController)).not.toBe(true);
 expect(Reflect.getMetadata(IS_PUBLIC_KEY,ExpressOAuthController.prototype.codeCallback)).not.toBe(true);
});
