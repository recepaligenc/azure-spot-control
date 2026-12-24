import { Body, Controller, Headers, HttpCode, HttpException, HttpStatus, Post, Req } from '@nestjs/common';
import { IsBoolean, IsInt, IsNumber, IsOptional, IsString, MaxLength, Min, ValidateNested } from 'class-validator';
import { Type } from 'class-transformer';
import type { Request } from 'express';
import { Public } from '../auth/public.decorator';
import { MtActivatorService } from './mt-activator.service';
import { WakeError, wakeErrorStatus } from './wake-error';
import type { WakeResultV1, WakeSource } from '../../../contracts/src/m6-activator';

class ProbeDto {
  @IsBoolean() backendUp!: boolean;
  @IsNumber() @Min(0) lastProbeMs!: number;
}

/** §3.1 wake ingress body (WakeRequestV1). The host comes from the Host HEADER (canonicalized in the service);
 *  boxAzureIdHint is OPTIONAL + advisory-only (the binding is authoritative — never used to pick a box/upstream). */
class WakeRequestDto {
  @IsOptional() @IsString() @MaxLength(400) boxAzureIdHint?: string;
  @IsInt() @Min(0) registryVersion!: number;
  @ValidateNested() @Type(() => ProbeDto) probe!: ProbeDto;
}

/**
 * §3.1 — the activator → control-plane wake ingress (the ONE authenticated hot path). PUBLIC (no session): the
 * caller is the CUSTOMER's activator authenticating with a signed `x-activator-token` (the token's orgId/accountId
 * are the authority — the body NEVER sets the tenant, §3.1.1). The route is CSRF-EXEMPT (token-auth, cookieless —
 * the integration stage adds the exemption in app.setup, mirroring the Stripe webhook). Every gate failure → the
 * mapped status with NO side effect; the typed WakeError carries the category the client sees.
 *
 * NOTE: under the app's global `/api` prefix this resolves to POST /api/v1/wake.
 */
@Controller('v1/wake')
export class ActivatorIngressController {
  constructor(private readonly activator: MtActivatorService) {}

  @Post()
  @Public()
  @HttpCode(HttpStatus.OK)
  async wake(
    @Body() body: WakeRequestDto,
    @Headers('x-activator-token') token: string | undefined,
    @Headers('host') hostHeader: string | string[] | undefined,
    @Headers('x-forwarded-host') forwardedHost: string | string[] | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Req() req: Request,
  ): Promise<WakeResultV1> {
    // an absent token is an unauthorized request (401) — never reach the service with no credential.
    if (!token) {
      throw new HttpException({ error: 'missing x-activator-token', code: 'activator_unauthorized' }, wakeErrorStatus('activator_unauthorized'));
    }
    const sni = (req.socket as { servername?: string } | undefined)?.servername; // TLS SNI when terminated here
    try {
      return await this.activator.wakeIngress({
        token,
        host: hostHeader ?? '',
        forwardedHost,
        sni,
        registryVersion: body.registryVersion,
        probe: body.probe,
        correlationId: correlationId ?? cryptoRandomId(),
        source: 'activator' as WakeSource,
      });
    } catch (err) {
      if (err instanceof WakeError) {
        // typed category → HTTP status; the body is the project error envelope { error, code } (no SDK/cred leak).
        // The CLIENT-FACING message for an AUTH FAILURE (the 401 categories) is GENERIC — the fine-grained reason
        // (bad_signature | expired | revoked | replayed | scope_mismatch) stays in the structured LOG only (logged at
        // mt-activator.service.ts), never the response body: exposing it is a kid→org binding / token-state oracle a
        // prober could use to distinguish "valid kid, wrong org" (scope_mismatch) from a bad signature (the T7
        // no-existence-leak rule applied to the wake edge). Non-auth categories keep their descriptive message
        // (host_unregistered / registry_stale / etc. carry no secret and aid the connector operator).
        const message = wakeErrorStatus(err.category) === 401 ? 'unauthorized' : err.message;
        throw new HttpException({ error: message, code: err.category }, wakeErrorStatus(err.category));
      }
      throw err;
    }
  }
}

function cryptoRandomId(): string {
  return 'cid-' + Math.random().toString(36).slice(2) + Date.now().toString(36);
}
