import { Inject, Injectable } from '@nestjs/common';
import type { Document } from 'mongodb';
import type { OrgContext } from '../org/org.service';
import { WAKE_STORE, type WakeStore, type DefaultWakeStore } from './wake-store';

/**
 * Per-org host→box wake-binding PROJECTION (o_<orgId>_host_registry) — design §2. M6 owns ONLY the wake-binding
 * projection; M8 owns the verified-domain truth and emits domain.verified/box-mapped events that M6 projects into
 * this read-optimized binding. The activator + control plane reject any Host NOT in this registry for the
 * authenticated account BEFORE any cloud action (the §5.6 boundary). `_id` IS the canonical host.
 *
 * SSRF root-cause guard (§5.2): `upstream` is computed from the box's CLOUD VM identity (via the connector/cloud
 * API), recomputed on box power changes — NEVER trusted from a request or free-text config.
 *
 * All access routes through the WakeStore choke point (the isolation boundary; the collection name carries the
 * org id, fail-closed without one) — mirroring OrgStore exactly, per the mt-idle seam convention.
 */
export interface HostBindingDoc extends Document {
  _id: string; // the canonical host (e.g. box-foo.acme.dev)
  orgId: string; // defense-in-depth stamp
  boxAzureId: string;
  accountId: string;
  upstream?: { scheme: 'http' | 'https'; addr: string; port: number }; // absent on a disabled unmap tombstone
  registryVersion: number; // signed-snapshot version (the activator's staleness check)
  signatureKid?: string; // absent on a disabled unmap tombstone
  sourceDomainId: string; // the M8 domain this projection was built from
  enabled: boolean;
  projectionEpoch?: number;
  mappingRevision?: number;
}

@Injectable()
export class HostRegistryRepo {
  constructor(@Inject(WAKE_STORE) private readonly store: WakeStore) {}

  private coll(ctx: OrgContext) {
    return this.store.for(ctx.orgId).collection<HostBindingDoc>('host_registry');
  }

  /** Resolve a canonical host → its binding WITHIN the caller's org (a cross-org host simply isn't here → null). */
  async getByHost(ctx: OrgContext, host: string): Promise<HostBindingDoc | null> {
    const binding = await this.coll(ctx).findOne({ _id: host } as never) as HostBindingDoc | null;
    if (!binding || binding.orgId !== ctx.orgId) return null;
    if (binding.projectionEpoch === undefined) return binding;
    const domain = await this.store.for(ctx.orgId).collection('domain_projection').findOne({ _id: `domain:${binding.sourceDomainId}` } as never);
    return { ...binding, enabled: binding.enabled && domain?.orgId === ctx.orgId && domain?.ownership === 'verified' && domain.ownershipEpoch === binding.projectionEpoch };
  }

  /** Project an M8 domain.box-mapped binding into this read-optimized registry (upsert by host). */
  async upsertBinding(ctx: OrgContext, doc: Omit<HostBindingDoc, 'orgId'>): Promise<void> {
    await (this.store as DefaultWakeStore).ensureProvisioned?.(ctx.orgId);
    const { _id, ...rest } = this.store.for(ctx.orgId).stamp(doc);
    await this.coll(ctx).updateOne({ _id } as never, { $set: rest as never, $setOnInsert: { _id } as never }, { upsert: true });
  }

  /** The current signed-snapshot version for an account (the activator staleness check, §3.1.1/§4). */
  async latestRegistryVersion(ctx: OrgContext, accountId: string): Promise<number> {
    const rows = (await this.coll(ctx)
      .find({ accountId } as never)
      .project({ registryVersion: 1 } as never)
      .sort({ registryVersion: -1 } as never)
      .limit(1)
      .toArray()) as Array<{ registryVersion: number }>;
    const counter = await this.store.for(ctx.orgId).collection('domain_projection').findOne({ _id: `account:${accountId}` } as never);
    return Math.max(rows[0]?.registryVersion ?? 0, typeof counter?.registryVersion === 'number' ? counter.registryVersion : 0);
  }
}
