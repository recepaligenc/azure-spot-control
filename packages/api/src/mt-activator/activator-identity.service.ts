import { Injectable } from '@nestjs/common';
import { MongoService } from '../mongo/mongo.service';
import type { ActivatorIdentityProvider } from './mt-activator.service';
import type { ActivatorKeyRecord } from './activator-token';

/**
 * The default ActivatorIdentityProvider (design §3.1.1) — backs the wake hot path's NON-session org authority.
 * Reads the narrow GLOBAL credential registry (`activator_keys`, the only global read on this path) for the
 * signing key, and the `orgs` registry for org-active (a platform-suspended org cannot wake). A bounded in-memory
 * jti replay cache (TTL-pruned) enforces the ±60s replay window. The org/account-active + revocation-epoch checks
 * are layered in the service + the token verifier — kid-valid alone is NOT enough (codex MAJOR).
 *
 * MOCKED BUILD: reads Mongo registry collections (no live cloud); the actual key issuance/rotation is ops (§8).
 */
interface ActivatorKeyDoc extends ActivatorKeyRecord {
  _id: string; // = kid
}

@Injectable()
export class ActivatorIdentityService implements ActivatorIdentityProvider {
  // jti → the unix-second expiry after which it may be evicted (the replay window is short, so this stays small).
  private readonly seen = new Map<string, number>();
  private readonly REPLAY_TTL_SEC = 120;

  constructor(private readonly mongo: MongoService) {}

  async keyForKid(kid: string): Promise<ActivatorKeyRecord | null> {
    if (!kid) return null;
    const doc = (await this.mongo.registryCollection<ActivatorKeyDoc>('activator_keys').findOne({ _id: kid } as never)) as ActivatorKeyDoc | null;
    if (!doc) return null;
    // Carry the row's authority binding ({orgId, accountId}) so the token verifier can REBIND the token's tenant
    // claims to THIS row (the scope-widen defense — a connector's kid wakes only its own org/account, codex BLOCKER).
    return { kid: doc.kid, orgId: doc.orgId, accountId: doc.accountId, secret: doc.secret, enabled: doc.enabled, revocationEpoch: doc.revocationEpoch };
  }

  /** Record-and-test the jti within the replay window: returns true if ALREADY seen (a replay). Prunes lazily. */
  seenJti(jti: string): boolean {
    const nowSec = Math.floor(Date.now() / 1000);
    this.prune(nowSec);
    if (this.seen.has(jti)) return true;
    this.seen.set(jti, nowSec + this.REPLAY_TTL_SEC);
    return false;
  }

  async orgActive(orgId: string): Promise<boolean> {
    const org = (await this.mongo.registryCollection('orgs').findOne({ _id: orgId } as never)) as { suspendedAt?: Date | null } | null;
    return !!org && org.suspendedAt == null;
  }

  private prune(nowSec: number): void {
    for (const [jti, exp] of this.seen) {
      if (exp <= nowSec) this.seen.delete(jti);
    }
  }
}
