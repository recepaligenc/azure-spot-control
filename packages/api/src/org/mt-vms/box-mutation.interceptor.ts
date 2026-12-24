import { CallHandler, ConflictException, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';
import { finalize, type Observable } from 'rxjs';
import type { OrgBoundRequest } from '../org-context.guard';
import { MongoVmsRepo } from '../repos/vms.repo';
import { BoxActivityRegistry } from './box-activity-registry';

const READS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * EVERY MUTATING BOX ACTION REGISTERS, THEN CHECKS THE FENCE (LIFE-1 Part 2 A2/A4, design/BOX-LIFECYCLE-PLAN.md).
 *
 * Applied to the per-box action controller (`mt/vms/:id`). For every non-read request except DELETE (the delete
 * registers itself, as a delete) it: registers the action for the box — refused while a delete of that box runs in
 * this process — then reads the box row and refuses while a delete operation fences it, and only then lets the
 * handler run; the registration ends when the handler finishes, whatever the outcome. The order is the point: a delete
 * that starts after the registration cannot accept until the action ends, and a fence set before it is seen here.
 *
 * Reads are not fenced (the result of a delete stays readable). A request without an org context or a box id is
 * passed through: the guards before this already refused it, or the handler refuses it.
 */
@Injectable()
export class BoxMutationInterceptor implements NestInterceptor {
  constructor(private readonly registry: BoxActivityRegistry, private readonly vms: MongoVmsRepo) {}

  async intercept(context: ExecutionContext, next: CallHandler): Promise<Observable<unknown>> {
    const req = context.switchToHttp().getRequest<OrgBoundRequest & { params?: Record<string, string> }>();
    const boxId = req.params?.id;
    if (READS.has(req.method) || req.method === 'DELETE' || !boxId || !req.orgContext) return next.handle();
    if (!this.registry.tryBeginAction(boxId)) {
      throw new ConflictException('this box is being deleted — the action was refused');
    }
    try {
      const row = await this.vms.get(req.orgContext, boxId);
      if (row?.deleting) throw new ConflictException('this box is being deleted — the action was refused (see Operations in progress and finished)');
    } catch (err) {
      this.registry.endAction(boxId);
      throw err;
    }
    return next.handle().pipe(finalize(() => this.registry.endAction(boxId)));
  }
}
