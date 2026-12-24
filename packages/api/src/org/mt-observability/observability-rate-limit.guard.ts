/**
 * Per-org observability rate-limit guard (design §5 O7 — DoS / expensive-aggregation, and live-read amplification).
 *
 * O7 names two abuse shapes: (1) flooding the cheap reads (/metrics, /slo, /billing, /drift, /quota) to exhaust the
 * API, and (2) flooding the EXPENSIVE paths — `?live=1` (a live cloud read per mirrored box once a real GATE-D
 * adapter is bound) and `/export` (a bulk egress) — to amplify into cloud calls. So this guard applies a per-(org,
 * user) token bucket BEFORE the handler does any DB/cloud work, with a TIGHTER bucket for the expensive class:
 *   - cheap reads → the default bucket (generous: dashboards poll several panels);
 *   - a live read (`?live=1`/`true`) OR `/export` → the strict bucket (a handful per window — these hit the cloud
 *     or egress in bulk).
 * Over the bucket the guard answers 429 (TooManyRequests) and the handler runs ZERO expensive work — exactly the
 * O7 mitigation ("the live cloud read can't be amplified one-per-request; a burst on cheap /metrics does zero cloud
 * calls"). The key is (orgId,userId) from the session-resolved OrgContext — NEVER a request param (an attacker
 * cannot widen their own bucket by forging an org). Single-process by design (the modular-monolith deploy); the
 * seam is the injectable `IngestRateLimiter`, swapped for a shared store (Redis) when the gateway goes multi-instance.
 */
import { CanActivate, ExecutionContext, HttpException, HttpStatus, Injectable } from '@nestjs/common';
import { IngestRateLimiter } from '../../mt-events/ingest-rate-limiter';
import type { OrgBoundRequest } from '../org-context.guard';

/** Cheap reads: generous burst (a dashboard opens several panels at once) but a bounded sustained rate. */
const CHEAP = { capacity: 60, refillPerSecond: 1, maxKeys: 50_000 };
/** Expensive paths (live cloud read / bulk export): a handful per window — these hit the cloud or egress in bulk. */
const EXPENSIVE = { capacity: 10, refillPerSecond: 0.1, maxKeys: 50_000 };

@Injectable()
export class ObservabilityRateLimitGuard implements CanActivate {
  // Two buckets: a generous one for cheap reads, a strict one for the live/export amplification paths.
  private readonly cheap = new IngestRateLimiter(CHEAP);
  private readonly expensive = new IngestRateLimiter(EXPENSIVE);

  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<OrgBoundRequest>();
    // OrgContextGuard runs first and binds req.orgContext; if it is somehow absent we fail closed (no unkeyed bypass).
    const orgId = req.orgContext?.orgId;
    const userId = req.orgContext?.userId ?? req.session?.userId;
    if (!orgId || !userId) {
      throw new HttpException({ error: 'observability rate-limit could not resolve the caller', code: 'rate_limit_unscoped' }, HttpStatus.FORBIDDEN);
    }
    const expensive = isExpensive(req);
    const key = `${orgId}:${userId}:${expensive ? 'x' : 'r'}`;
    const ok = (expensive ? this.expensive : this.cheap).check(key);
    if (!ok) {
      throw new HttpException(
        { error: 'too many observability requests — slow down', code: 'rate_limited' },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    return true;
  }
}

/** An expensive request: a live cloud read (`?live=1`/`true`) or the bulk export egress (POST /export). */
function isExpensive(req: OrgBoundRequest): boolean {
  const live = (req.query?.live as string | undefined) ?? undefined;
  if (live === '1' || live === 'true') return true;
  return req.method === 'POST' && /\/export\/?$/.test(req.path ?? req.url ?? '');
}
