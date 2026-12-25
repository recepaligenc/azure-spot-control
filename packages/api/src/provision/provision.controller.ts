import { Controller, Get } from '@nestjs/common';
import type { ProvisionPolicy } from '@idlezero/contracts';
import { parseHolidays } from '../reconcile-shared/now';

/**
 * Provision-time policy (S6 name-prefix). Surfaces the ACTIVE MANAGED_NAME_PREFIX so the UI enforces the
 * SAME prefix the reconcile isolation gate uses — instead of hard-coding one that can silently disagree.
 * Read-only, authenticated. (The real create backend is ⛔ owner-gated; this is the policy it will enforce.)
 */
@Controller('provision')
export class ProvisionController {
  @Get('policy')
  policy(): ProvisionPolicy {
    return { namePrefix: process.env.MANAGED_NAME_PREFIX ?? '', holidays: [...parseHolidays()].sort() };
  }
}
