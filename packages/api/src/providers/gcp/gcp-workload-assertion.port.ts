import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { SignJWT, type JWK } from 'jose';
import type { CloudConnectionDoc, GcpSigningBinding } from '../../org/mt-cloud-connections/cloud-connections.repo';
import type { GcpSigningKeyMetadataV1 } from '../../../../contracts/src/cloud-connections';
import { GCP_ASSERTION_TTL_SECONDS, parseGcpSigningKeyring, type GcpSigningKeyringSnapshot } from './gcp-signing-keyring';

/** A server-selected candidate is used only for explicit rotation verification, never as fallback. */
export interface GcpSigningSelection { kid: string; jwkThumbprint: string; publicDigest: string; }
export class GcpSigningKeyUnavailable extends ServiceUnavailableException {
  constructor() { super({ code: 'signing-key-unavailable', message: 'The connection signing key is unavailable. Restore its key or verify a replacement.' }); }
}
@Injectable()
export class GcpWorkloadAssertion {
  configured(): boolean { try { return !!parseGcpSigningKeyring(); } catch { return false; } }
  private snapshot(): GcpSigningKeyringSnapshot {
    try { const config = parseGcpSigningKeyring(); if (config) return config; } catch { /* never expose config material */ }
    throw new ServiceUnavailableException({ code: 'issuer-unconfigured', message: 'Google Cloud workload signing key is invalid or not configured' });
  }
  issuer(): string { return this.snapshot().issuer; }
  publicJwks(): { keys: JWK[] } { return this.snapshot().publicJwks; }
  defaultBinding(): GcpSigningBinding {
    const config = this.snapshot(), key = config.keys.get(config.defaultKid)!;
    return { kid: key.kid, jwkThumbprint: key.thumbprint, verifiedAt: null, source: 'created' };
  }
  legacyBinding(): GcpSigningBinding {
    const config = this.snapshot(), key = config.legacyKid ? config.keys.get(config.legacyKid) : undefined;
    if (!key?.privateKey) throw new GcpSigningKeyUnavailable();
    return { kid: key.kid, jwkThumbprint: key.thumbprint, verifiedAt: null, source: 'legacy' };
  }
  bindingAvailable(binding: GcpSigningBinding | undefined): boolean {
    try {
      const key = binding && this.snapshot().keys.get(binding.kid);
      return !!key?.privateKey && key.thumbprint === binding!.jwkThumbprint;
    } catch { return false; }
  }
  metadata(connection: CloudConnectionDoc): GcpSigningKeyMetadataV1 {
    const config = this.snapshot(), current = connection.gcp?.signingKey;
    this.assertIdentity(connection, config);
    return { connectionId: connection._id, generation: connection.generation,
      current: current ? { kid: current.kid, jwkThumbprint: current.jwkThumbprint, verifiedAt: current.verifiedAt?.toISOString() ?? null } : null,
      available: this.bindingAvailable(current), jwksDigest: config.publicDigest,
      candidates: [...config.keys.values()].filter(k => k.privateKey && !(current?.kid === k.kid && current.jwkThumbprint !== k.thumbprint))
        .map(k => ({ kid: k.kid, jwkThumbprint: k.thumbprint })) };
  }
  candidate(connection: CloudConnectionDoc, targetKid: string, digest: string): GcpSigningSelection {
    const config = this.snapshot(); this.assertIdentity(connection, config);
    const key = config.keys.get(targetKid);
    if (!key?.privateKey || digest !== config.publicDigest ||
        (connection.gcp?.signingKey?.kid === targetKid && connection.gcp.signingKey.jwkThumbprint !== key.thumbprint)) throw new GcpSigningKeyUnavailable();
    return { kid: key.kid, jwkThumbprint: key.thumbprint, publicDigest: config.publicDigest };
  }
  private assertIdentity(connection: CloudConnectionDoc, config: GcpSigningKeyringSnapshot) {
    if (connection.provider !== 'gcp' || !connection.gcp || connection.gcp.issuer !== config.issuer ||
        connection.gcp.subject !== `${connection.orgId}:${connection._id}`) {
      throw new ServiceUnavailableException({ code: 'identity-binding-invalid', message: 'Reconnect with the configured workload issuer' });
    }
  }
  async mint(connection: CloudConnectionDoc, candidate?: GcpSigningSelection): Promise<string> {
    const config = this.snapshot(); this.assertIdentity(connection, config);
    const binding = candidate ?? connection.gcp!.signingKey;
    const key = binding && config.keys.get(binding.kid);
    if (!key?.privateKey || key.thumbprint !== binding!.jwkThumbprint || (candidate && candidate.publicDigest !== config.publicDigest)) throw new GcpSigningKeyUnavailable();
    const now = Math.floor(Date.now() / 1000), gcp = connection.gcp!;
    return new SignJWT({ generation: connection.generation }).setProtectedHeader({ alg: 'ES256', kid: key.kid })
      .setIssuer(gcp.issuer).setSubject(gcp.subject).setAudience(gcp.audience).setIssuedAt(now)
      .setExpirationTime(now + GCP_ASSERTION_TTL_SECONDS).setJti(randomUUID()).sign(key.privateKey);
  }
}
