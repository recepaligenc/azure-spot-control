import { Controller, Get, Req, Res, UseGuards } from '@nestjs/common';
import type { Request, Response } from 'express';
import type { GatewayBoundRequest } from '../../auth/gateway-context.service';
import { CurrentOrg } from '../current-org.decorator';
import { OrgContextGuard } from '../org-context.guard';
import { OrgService, type OrgContext } from '../org.service';
import { ipAllowed } from '../../auth/ip-allowlist';
import { NotificationStreamService } from './notification-stream.service';

@Controller('mt/notifications')
@UseGuards(OrgContextGuard)
export class NotificationStreamController {
  constructor(private readonly stream: NotificationStreamService, private readonly orgs: OrgService) {}

  @Get('stream')
  async events(@CurrentOrg() ctx: OrgContext, @Req() req: Request, @Res() res: Response): Promise<void> {
    const release = await this.stream.connect(ctx.orgId);
    if (res.destroyed) { release(); return; }
    const header = req.headers['last-event-id'];
    let cursor = (typeof header === 'string' ? header : typeof req.query.cursor === 'string' ? req.query.cursor : undefined);
    let closed = false; let running = false;
    const timers: { interval?: ReturnType<typeof setInterval>; deadline?: ReturnType<typeof setTimeout> } = {};
    const close = () => {
      if (closed) return; closed = true;
      clearInterval(timers.interval); clearTimeout(timers.deadline); release(); res.end();
    };
    const write = (event: string, data: unknown, id?: string) => {
      if (closed || res.destroyed) { close(); return; }
      // A slow client is closed, not accumulated into an unbounded write queue; replay/reset repairs it.
      if (!res.write(`${id ? `id: ${id}\n` : ''}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)) close();
    };
    res.on('close', close);
    const check = async (initial = false) => {
      if (closed || running) return;
      running = true;
      try {
        const active = await this.orgs.resolveContext(ctx.userId, ctx.orgId);
        if (!ipAllowed(req.ip ?? '', active.ipAllowlist)) { close(); return; }
        const state = await this.stream.read(ctx.orgId, cursor);
        if (closed) return;
        if (initial) {
          res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-store', 'X-Accel-Buffering': 'no' });
          res.flushHeaders(); res.write('retry: 1500\n\n');
        }
        if (state.reset) write('reset', { reason: state.reset }, state.cursor);
        else if (state.changed) write('invalidate', {}, state.cursor);
        else if (initial) write('ready', {}, state.cursor);
        else if (!res.write(': heartbeat\n\n')) close();
        cursor = state.cursor;
      } catch {
        if (res.headersSent) { write('unavailable', {}); close(); }
        else { release(); closed = true; res.status(503).json({ code: 'notification_stream_unavailable', message: 'Refresh the current notification list' }); }
      } finally { running = false; }
    };
    await check(true);
    if (closed) return;
    timers.interval = setInterval(() => { void check(); }, 1000);
    const exp = (req as GatewayBoundRequest).gatewayContext?.exp;
    const lifetime = Math.min(25_000, exp ? Math.max(0, exp * 1000 - Date.now() - 1000) : 25_000);
    timers.deadline = setTimeout(close, lifetime);
  }
}
