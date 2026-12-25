import { Injectable } from '@nestjs/common';
import { ManagementLockClient } from '@azure/arm-locks';
import type { VmLock } from '@idlezero/contracts';
import { AccountRef, credentialFor } from './azure-credential';
import { safeAzureMessage } from './azure-error';

/** Azure RESOURCE-LOCK reads (S6 safety). A CanNotDelete/ReadOnly management lock — set on the VM, its RG,
 *  or the subscription — silently fails a mutation with a cryptic Azure error. We read the EFFECTIVE lock
 *  (atScope() includes inherited locks) so the control plane can refuse a gated op up-front with a clear
 *  message + show a lock badge. Read-only; we never create/remove locks. Live ARM; tests inject a mock. */
@Injectable()
export class AzureLockService {
  private clientFor(account: AccountRef): ManagementLockClient {
    return new ManagementLockClient(credentialFor(account), account.subscriptionId);
  }

  /** The strongest effective lock on `resourceId` (incl. inherited from RG/subscription). 'none' on error
   *  is NOT returned — errors propagate so a lock read failure never masquerades as "unlocked" (safety). */
  async getEffectiveLock(account: AccountRef, resourceId: string): Promise<VmLock> {
    try {
      const names: string[] = [];
      let level: VmLock['level'] = 'none';
      for await (const lock of this.clientFor(account).managementLocks.listByScope(resourceId, { filter: 'atScope()' })) {
        if (lock.name) names.push(lock.name);
        // CanNotDelete < ReadOnly in strength (ReadOnly blocks writes too) → keep the strongest seen
        if (lock.level === 'ReadOnly') level = 'read-only';
        else if (lock.level === 'CanNotDelete' && level !== 'read-only') level = 'cannot-delete';
      }
      return { level, names };
    } catch (err) {
      throw new Error(`read resource locks failed: ${safeAzureMessage(err)}`);
    }
  }
}
