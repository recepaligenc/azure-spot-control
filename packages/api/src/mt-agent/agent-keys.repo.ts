import { Injectable } from '@nestjs/common';
import type { Collection } from 'mongodb';
import { MongoService } from '../mongo/mongo.service';
import { CryptoService } from '../crypto/crypto.service';
import type { AgentAuthMode } from '../../../contracts/src/m9-1-devbox-agent';

/**
 * M9.1 — the GLOBAL `agent_keys` credential registry (design §1.1b). The PEER of M6's `activator_keys` + M5's
 * `event_sources`: a narrow GLOBAL directory used SOLELY to authenticate the session-less agent ingest BEFORE any
 * org context exists (an inbound report has no org until the credential resolves to one). It is a global per-BOX
 * registry — NOT a per-org tenant collection — so it deliberately does NOT touch `org-store.ts` TENANT_COLLECTIONS
 * (it is reached via `MongoService.registryCollection('agent_keys')`, the registry-only seam, exactly like
 * `activator_keys`). One row binds exactly one box (`vmResourceId`), so a compromised box-A root physically cannot
 * mint/report as box B (the §5 T3 structural cross-box defense).
 *
 * `verifierMaterial` (the per-box PUBLIC key / cert thumbprint) is AES-256-GCM at rest (CryptoService) and is
 * NEVER returned by any API (§5.3). The Mongo `_id` is the `kid`; we NEVER put `unique:true` on `_id` (Mongo
 * rejects it — the M11 regression) — `_id` is unique by definition. Any secondary index is on `kid`/`vmResourceId`.
 */
export interface AgentKeyDoc {
  _id: string; // = kid
  kid: string;
  orgId: string;
  accountId: string;
  vmResourceId: string;
  spotOrgNonce: string;
  authMode: AgentAuthMode;
  verifierMaterialEnc: string; // AES-256-GCM ciphertext of the per-box verifier (public key / cert thumbprint)
  revocationEpoch: number;
  status: 'active' | 'disabled';
  agentVersionMin?: string;
  allowlistVersion?: number;
  enrolledAt: Date;
  lastReportAt?: Date | null;
  bootstrapExpiresAt?: Date | null;
}

/** The narrow seam the service depends on (so it is unit-testable with a fake) — global, no org context. */
export interface AgentKeysRegistry {
  /** Resolve a kid → its row (the only global read on the auth hot path), or null. */
  findByKid(kid: string): Promise<AgentKeyDoc | null>;
  /** Enroll a per-box credential (the verifier is encrypted at rest before this is called). */
  insert(doc: AgentKeyDoc): Promise<AgentKeyDoc>;
  /** Bump the revocationEpoch (instant revoke of ALL live tokens for the box) → the new epoch, or null. */
  bumpRevocationEpoch(kid: string): Promise<number | null>;
  /** Disable a credential (offboarding / abuse) — reject every report AND every mint thereafter. */
  setStatus(kid: string, status: 'active' | 'disabled'): Promise<AgentKeyDoc | null>;
  /** Diagnosability: stamp the last accepted report time (feeds the agent-health panel). */
  markReport(kid: string, at: Date): Promise<void>;
}

export const AGENT_KEYS_REGISTRY = Symbol('AGENT_KEYS_REGISTRY');

/** The decrypted verifier the auth path needs (kept off the DTO so plaintext never lands in a view). */
export interface ResolvedAgentKey {
  doc: AgentKeyDoc;
  verifier: string; // decrypted verifier material — used ONLY in-process to verify a signature, never returned
}

@Injectable()
export class MongoAgentKeysRegistry implements AgentKeysRegistry {
  constructor(private readonly mongo: MongoService) {}

  private coll(): Collection<AgentKeyDoc> {
    return this.mongo.registryCollection<AgentKeyDoc>('agent_keys');
  }

  findByKid(kid: string): Promise<AgentKeyDoc | null> {
    if (!kid) return Promise.resolve(null);
    return this.coll().findOne({ _id: kid } as never) as Promise<AgentKeyDoc | null>;
  }

  async insert(doc: AgentKeyDoc): Promise<AgentKeyDoc> {
    await this.coll().insertOne(doc as never);
    return doc;
  }

  async bumpRevocationEpoch(kid: string): Promise<number | null> {
    const cur = await this.coll().findOne({ _id: kid } as never);
    if (!cur) return null;
    const next = cur.revocationEpoch + 1;
    await this.coll().updateOne({ _id: kid } as never, { $set: { revocationEpoch: next } } as never);
    return next;
  }

  async setStatus(kid: string, status: 'active' | 'disabled'): Promise<AgentKeyDoc | null> {
    const r = await this.coll().updateOne({ _id: kid } as never, { $set: { status } } as never);
    if (r.matchedCount !== 1) return null;
    return this.coll().findOne({ _id: kid } as never) as Promise<AgentKeyDoc | null>;
  }

  async markReport(kid: string, at: Date): Promise<void> {
    await this.coll().updateOne({ _id: kid } as never, { $set: { lastReportAt: at } } as never);
  }
}

/**
 * The CryptoService boundary for the verifier material — encrypt at enroll, decrypt only in-process on the auth
 * path. A tiny named helper so the encryption is in ONE place (and the plaintext verifier never reaches a DTO/log).
 */
@Injectable()
export class AgentVerifierCrypto {
  constructor(private readonly crypto: CryptoService) {}
  encrypt(verifier: string): string {
    return this.crypto.encrypt(verifier);
  }
  decrypt(enc: string): string {
    return this.crypto.decrypt(enc);
  }
}
