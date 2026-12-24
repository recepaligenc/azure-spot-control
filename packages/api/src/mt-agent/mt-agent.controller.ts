import { Body, Controller, Headers, HttpCode, HttpException, Post, Req } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import type { Request } from 'express';
import { Public } from '../auth/public.decorator';
import { MtAgentService } from './mt-agent.service';
import { AgentError, agentErrorEnvelope, agentErrorStatus } from './agent-error';
import type { AgentTokenResult } from '../../../contracts/src/m9-1-devbox-agent';
import type { IdleReportAck } from '../org/mt-idle/contracts';

/**
 * M9.1 — the session-less devbox-agent boundary (design §2.2 / §2.3 / §2.4). Two `@Public()` routes that enter
 * through the EXISTING gateway (no new external edge, §3.8) and carry NO cookie/session → CSRF N/A by
 * construction (exactly like M5's webhook + M6's `/v1/wake`). Auth is SOLELY the per-box credential; the report
 * BODY never sets the tenant/box. Every failure returns the single { error, code } envelope with the mapped
 * status and NO existence leak; the typed AgentError carries the category for the structured boundary log.
 *
 * Under the app's global `/api` prefix these resolve to POST /api/agent/token + POST /api/agent/idle-report.
 */
@Controller('agent')
export class MtAgentController {
  constructor(private readonly agent: MtAgentService) {}

  /** §2.3 — exchange a PoP enrollment assertion (or mTLS-bound proof) for a ≤15-min report token. */
  @Public()
  @Post('token')
  @HttpCode(200)
  async token(
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Req() req: Request,
  ): Promise<AgentTokenResult> {
    const cid = correlationId ?? newCorrelationId();
    try {
      return await this.agent.mintToken({ popAssertion: parsePop(authorization, req), correlationId: cid });
    } catch (err) {
      throw toHttp(err);
    }
  }

  /** §2.2 — accept an authenticated idle report; the fact write is delegated to M9's ingest (CAS/seq/org-gate). */
  @Public()
  @Post('idle-report')
  @HttpCode(200)
  async idleReport(
    @Headers('authorization') authorization: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Body() body: unknown,
  ): Promise<IdleReportAck> {
    const cid = correlationId ?? newCorrelationId();
    try {
      return await this.agent.ingestReport({ reportToken: parseBearer(authorization), body, correlationId: cid });
    } catch (err) {
      throw toHttp(err);
    }
  }
}

/** Extract the `Bearer <token>` value (the report token), or undefined. */
function parseBearer(authorization: string | undefined): string | undefined {
  if (!authorization) return undefined;
  const m = /^Bearer\s+(.+)$/i.exec(authorization);
  return m ? m[1].trim() : undefined;
}

/**
 * Extract the PoP assertion from `Authorization: PoP <assertion>`. In mTLS mode the gateway terminates the cert
 * and the SAME assertion seam carries the bound proof — kept as one parser so the service has a single credential
 * input (the design's §2.3 envelope). Falls back to a bare Bearer for flexibility, never a raw bootstrap bearer.
 */
function parsePop(authorization: string | undefined, _req: Request): string | undefined {
  if (!authorization) return undefined;
  const pop = /^PoP\s+(.+)$/i.exec(authorization);
  if (pop) return pop[1].trim();
  return parseBearer(authorization);
}

/** Translate a typed AgentError → the single { error, code } envelope; never leak an internal/stack to the client. */
function toHttp(err: unknown): HttpException {
  if (err instanceof AgentError) {
    return new HttpException(agentErrorEnvelope(err.category), agentErrorStatus(err.category));
  }
  // A DELEGATED M9 error (IdleError extends HttpException — validation/claim-mismatch/org-gate/rate-limit/not-found)
  // already carries the correct status + sanitized envelope; pass it through UNCHANGED rather than masking it as a
  // 500 (codex MAJOR-5 — a hostile/garbage body must surface as M9's 400/401/404/429, not INTERNAL).
  if (err instanceof HttpException) return err;
  // an unexpected error → a generic 500, no internal detail (§5.4 — never leak a stack/internal id).
  return new HttpException({ error: 'internal error', code: 'INTERNAL' }, 500);
}

function newCorrelationId(): string {
  return 'cid-' + randomBytes(8).toString('hex');
}
