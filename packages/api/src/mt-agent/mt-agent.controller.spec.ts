import { HttpException } from '@nestjs/common';
import type { Request } from 'express';
import { MtAgentController } from './mt-agent.controller';
import { AgentError } from './agent-error';
import type { MtAgentService, AgentReportRequest, AgentTokenRequest } from './mt-agent.service';

function makeController(svc: Partial<MtAgentService>): MtAgentController {
  return new MtAgentController(svc as MtAgentService);
}
const req = {} as Request;

describe('MtAgentController (§2.2/§2.3 — session-less @Public routes; typed error → { error, code } envelope)', () => {
  it('POST /agent/token: parses a PoP header + supplies a correlation id, returns the mint result', async () => {
    let captured: AgentTokenRequest | undefined;
    const svc = makeController({
      mintToken: async (r: AgentTokenRequest) => { captured = r; return { token: 't', expiresInSec: 900, nextRotateBeforeSec: 450 }; },
    });
    const res = await svc.token('PoP the-assertion', undefined, req);
    expect(res.token).toBe('t');
    expect(captured?.popAssertion).toBe('the-assertion');
    expect(captured?.correlationId).toMatch(/^cid-/); // a correlation id is always stamped
  });

  it('POST /agent/token: honors an inbound x-correlation-id (threaded end-to-end)', async () => {
    let captured: AgentTokenRequest | undefined;
    const svc = makeController({ mintToken: async (r) => { captured = r; return { token: 't', expiresInSec: 900, nextRotateBeforeSec: 450 }; } });
    await svc.token('PoP a', 'corr-from-gateway', req);
    expect(captured?.correlationId).toBe('corr-from-gateway');
  });

  it('POST /agent/idle-report: parses a Bearer token + the raw body, returns the ack', async () => {
    let captured: AgentReportRequest | undefined;
    const svc = makeController({
      ingestReport: async (r: AgentReportRequest) => { captured = r; return { accepted: true, assignedSeq: 1, nextReportSec: 60 }; },
    });
    const ack = await svc.idleReport('Bearer the-report-token', undefined, { v: 1 });
    expect(ack.accepted).toBe(true);
    expect(captured?.reportToken).toBe('the-report-token');
    expect(captured?.body).toEqual({ v: 1 });
  });

  it('maps a typed AgentError → the right HTTP status + the sanitized { error, code } envelope', async () => {
    const svc = makeController({
      ingestReport: async () => { throw new AgentError('claim-mismatch', { operation: 'x' }); },
    });
    await expect(svc.idleReport('Bearer t', undefined, {})).rejects.toMatchObject({
      response: { error: 'unauthorized', code: 'CLAIM_MISMATCH' },
      status: 401,
    });
  });

  it('a DELEGATED M9 HttpException (IdleError) PASSES THROUGH unchanged, not masked as 500 (codex MAJOR-5)', async () => {
    const m9err = new HttpException({ error: 'idle claim-mismatch' }, 401);
    const svc = makeController({ ingestReport: async () => { throw m9err; } });
    await expect(svc.idleReport('Bearer t', undefined, {})).rejects.toBe(m9err);
  });

  it('an UNEXPECTED error → a generic 500 (no internal/stack leak)', async () => {
    const svc = makeController({ ingestReport: async () => { throw new Error('boom: secret detail'); } });
    let thrown: HttpException | undefined;
    try {
      await svc.idleReport('Bearer t', undefined, {});
    } catch (e) {
      thrown = e as HttpException;
    }
    expect(thrown?.getStatus()).toBe(500);
    expect(JSON.stringify(thrown?.getResponse())).not.toMatch(/secret detail/);
  });

  it('a missing Authorization header → undefined token (the service then 401s)', async () => {
    let captured: AgentReportRequest | undefined;
    const svc = makeController({ ingestReport: async (r) => { captured = r; return { accepted: false, assignedSeq: 0, nextReportSec: 60 }; } });
    await svc.idleReport(undefined, undefined, {});
    expect(captured?.reportToken).toBeUndefined();
  });
});
