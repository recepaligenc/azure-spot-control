import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException, Optional, ServiceUnavailableException } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import type { CloudConnectionInput, CloudConnectionV1, CloudReadinessV1, CloudInventoryV1, CloudVmDetailsV1, GcpSigningKeyVerifyV1 } from '../../../../contracts/src/cloud-connections';
import { OrgService, type OrgContext } from '../org.service';
import { CloudConnectionsRepo, type CloudConnectionDoc } from './cloud-connections.repo';
import { CloudConnectionFactory } from '../../providers/cloud-connection-factory';
import { awsVmTarget, gcpVmTarget } from '../../providers/cloud-vm-details';
import { AwsLiveSdk } from '../../providers/aws/aws-live-sdk';
import { awsCertificateExpiresAt } from '../../providers/aws/aws-identity-certificate';
import { GcpSigningKeyUnavailable, GcpWorkloadAssertion } from '../../providers/gcp/gcp-workload-assertion.port';
import { ConnectionArtifactsService } from '../mt-onboarding/connection-artifacts.service';
import { MongoAuditRepo } from '../repos/audit.repo';
import { awsRoleArn, INSTALLED_NAMES, namesFor, NEW_CONNECTION_GENERATION, ownershipCodeFrom, usableGeneration } from '../../azure/ownership-names';
import { allowNames, NewNamesGuard } from '../new-names/new-names.guard';

@Injectable()
export class CloudConnectionsService {
  private readonly busy = new Set<string>();
  private readonly logger = new Logger(CloudConnectionsService.name);
  // The durable connection timestamps are the metric source. Audit delivery can retry with the
  // same event ID; a temporary audit failure must not rewrite successful cloud evidence as failed.
  private async event(ctx: OrgContext, action: string, doc: CloudConnectionDoc, suffix: string): Promise<void> {
    try { await this.audit.append(ctx, { actorUserId: ctx.userId, action, detail: `${doc._id} ${doc.provider}`, providerEventId: `${doc._id}:${suffix}` }); }
    catch { this.logger.warn(`Cloud connection audit delivery failed (${action}); durable connection state retained`); }
  }
  constructor(private readonly repo: CloudConnectionsRepo, private readonly factory: CloudConnectionFactory,
    private readonly aws: AwsLiveSdk, private readonly assertion: GcpWorkloadAssertion,
    private readonly artifacts: ConnectionArtifactsService, private readonly audit: MongoAuditRepo,
    private readonly orgs: OrgService, @Optional() private readonly newNames?: NewNamesGuard) {}
  readiness(): CloudReadinessV1 {
    let gcp = this.assertion.configured();
    if (gcp) { try { this.assertion.publicJwks(); } catch { gcp = false; } }
    const awsEnd = this.aws.configured() ? awsCertificateExpiresAt() : null;
    return { aws: { configured: this.aws.configured(), reason: this.aws.configured() ? null : 'vendor-unconfigured', ...(awsEnd ? { certificateExpiresAt: awsEnd.toISOString() } : {}) }, gcp: { configured: gcp, reason: gcp ? null : 'issuer-unconfigured' } };
  }
  private safe(d: CloudConnectionDoc): CloudConnectionV1 {
    return { id: d._id, provider: d.provider, name: d.name, scopeId: d.scopeId, regions: d.regions, status: d.status, generation: d.generation,
      createdAt: d.createdAt.toISOString(), verifiedAt: d.verifiedAt?.toISOString() ?? null, firstInventoryAt: d.firstInventoryAt?.toISOString() ?? null, errorCode: d.errorCode,
      capabilities: { inventory: true, power: d.provider === 'aws' && d.status === 'connected' && this.aws.configured() &&
        process.env.AWS_CONTROL_ENABLED === 'true' && d.aws?.control?.status === 'verified' &&
        d.aws.control.verifiedAt instanceof Date && Number.isFinite(d.aws.control.verifiedAt.getTime()), cost: false,
        automation: d.provider === 'aws' && d.status === 'connected' && this.aws.configured() && process.env.AWS_CONTROL_ENABLED === 'true' && process.env.AWS_SCHEDULE_ENABLED === 'true'
          && d.aws?.control?.status === 'verified' && d.aws?.schedule?.status === 'verified'
          && d.aws.control.verifiedAt instanceof Date && Number.isFinite(d.aws.control.verifiedAt.getTime())
          && d.aws.schedule.verifiedAt instanceof Date && Number.isFinite(d.aws.schedule.verifiedAt.getTime())
          && d.aws.ownershipNonce === d.aws.control.nonce && d.aws.schedule.nonce === d.aws.control.nonce },
      ...(d.aws?.control ? { awsControl: { status: d.aws.control.status, ownershipTag: { key: namesFor(d.aws.control.nonce).owner, value: d.aws.control.nonce },
        verifiedAt: d.aws.control.verifiedAt?.toISOString() ?? null } } : {}),
      ...(d.aws?.billing ? { awsBilling: { status: d.aws.billing.status, ownershipTag: { key: namesFor(d.aws.billing.ownershipNonce).owner, value: d.aws.billing.ownershipNonce },
        trustVerifiedAt: d.aws.billing.trustVerifiedAt instanceof Date && Number.isFinite(d.aws.billing.trustVerifiedAt.getTime()) ? d.aws.billing.trustVerifiedAt.toISOString() : null, verification: 'trust-only' as const } } : {}),
      ...(d.aws?.schedule ? { awsSchedule: { status: d.aws.schedule.status, ownershipTag: { key: namesFor(d.aws.schedule.nonce).owner, value: d.aws.schedule.nonce },
        verifiedAt: d.aws.schedule.verifiedAt instanceof Date && Number.isFinite(d.aws.schedule.verifiedAt.getTime()) ? d.aws.schedule.verifiedAt.toISOString() : null } } : {}),
      ...(d.gcp ? { signingKey: { kid: d.gcp.signingKey?.kid ?? null,
        status: !d.gcp.signingKey ? 'legacy-unbound' as const : this.assertion.bindingAvailable(d.gcp.signingKey) ? 'available' as const : 'unavailable' as const,
        verifiedAt: d.gcp.signingKey?.verifiedAt?.toISOString() ?? null } } : {}) };
  }
  async list(ctx: OrgContext) { return (await this.repo.list(ctx)).map(d => this.safe(d)); }
  async create(ctx: OrgContext, input: CloudConnectionInput): Promise<CloudConnectionV1> {
    const name = input.name?.trim() ?? '';
    if (!name || name.length > 80 || [...name].some(c => c.charCodeAt(0) < 32)) throw new BadRequestException('A connection name is required (up to 80 characters)');
    if (!['aws', 'gcp'].includes(input.provider)) throw new BadRequestException('Choose AWS or Google Cloud');
    if ((await this.repo.list(ctx)).length >= 200) throw new BadRequestException('Connection limit reached');
    const id = this.repo.newId();
    const doc: CloudConnectionDoc = { _id: id, orgId: ctx.orgId, name: input.name.trim(), provider: input.provider, scopeId: '', regions: [], generation: 1, status: 'pending', createdAt: new Date(), verifiedAt: null, firstInventoryAt: null, errorCode: null };
    if (input.provider === 'aws') {
      if (!/^[0-9]{12}$/.test(input.accountId ?? '') || !Array.isArray(input.regions) || input.regions.length < 1 || input.regions.length > 20 || input.regions.some(r => typeof r !== 'string' || !/^(?!cn-|us-gov-)[a-z]{2}-[a-z]+-[1-9][0-9]?$/.test(r)) || input.projectId || input.projectNumber) throw new BadRequestException('Provide an AWS commercial account and 1–20 valid regions');
      doc.scopeId = input.accountId!; doc.regions = [...new Set(input.regions)].sort();
      const ownershipNonce = ownershipCodeFrom(randomBytes(12).toString('hex'), await allowNames(this.newNames, NEW_CONNECTION_GENERATION, 'aws'));
      doc.aws = { ownershipNonce, roleArn: awsRoleArn('inventory', ownershipNonce, input.accountId!, id), externalId: randomBytes(32).toString('hex'), vendorPrincipal: this.aws.vendorPrincipal() };
    } else {
      if (!/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(input.projectId ?? '') || !/^[1-9][0-9]{5,29}$/.test(input.projectNumber ?? '') || input.accountId || input.regions?.length) throw new BadRequestException('Provide a Google Cloud project ID and its project number');
      const issuer = this.assertion.issuer(); this.assertion.publicJwks();
      const names = INSTALLED_NAMES[usableGeneration(await allowNames(this.newNames, NEW_CONNECTION_GENERATION))], poolId = `${names.gcpPool}${id.slice(2, 18)}`, providerId = 'inventory';
      doc.scopeId = input.projectId!;
      doc.gcp = { projectId: input.projectId!, projectNumber: input.projectNumber!, serviceAccount: `${names.gcpServiceAccount}${id.slice(2, 18)}@${input.projectId}.iam.gserviceaccount.com`, poolId, providerId, issuer, subject: `${ctx.orgId}:${id}`, audience: `https://iam.googleapis.com/projects/${input.projectNumber}/locations/global/workloadIdentityPools/${poolId}/providers/${providerId}`, signingKey: this.assertion.defaultBinding() };
    }
    await this.repo.insert(ctx, doc);
    await this.event(ctx, 'cloud.connection.started', doc, 'started');
    return this.safe(doc);
  }
  private async active(ctx: OrgContext, id: string, bindLegacy = true): Promise<CloudConnectionDoc> {
    if (!/^cc[0-9a-f]{24}$/.test(id)) throw new NotFoundException('Connection not found');
    const doc = await this.repo.get(ctx, id);
    if (!doc || doc.orgId !== ctx.orgId) throw new NotFoundException('Connection not found');
    if (doc.status === 'disconnected') throw new ConflictException('This connection was disconnected; create a new connection');
    if (bindLegacy && doc.provider === 'gcp' && doc.gcp && !doc.gcp.signingKey) {
      // Persist the explicit OLD compatibility key once; never adopt a later default kid silently.
      if (doc.gcp.issuer !== this.assertion.issuer()) throw new GcpSigningKeyUnavailable();
      const saved = await this.repo.bindLegacySigningKey(ctx, doc, this.assertion.legacyBinding());
      if (saved) return saved;
      const current = await this.repo.get(ctx, id);
      if (!current?.gcp?.signingKey || current.status === 'disconnected') throw new ConflictException('Connection changed while binding its legacy key');
      return current;
    }
    return doc;
  }
  async artifact(ctx: OrgContext, id: string) { return this.artifacts.artifact(await this.active(ctx, id, false)); }
  private async read(ctx: OrgContext, id: string, verify: boolean): Promise<CloudInventoryV1> {
    const doc = await this.active(ctx, id);
    if (!verify && doc.status !== 'connected') throw new ConflictException('Verify the connection before reading inventory');
    const key = `${ctx.orgId}:${id}`;
    if (this.busy.has(key) || this.busy.size >= 100 || [...this.busy].filter(k => k.startsWith(`${ctx.orgId}:`)).length >= 5) throw new ConflictException('A connection check is already running; retry shortly');
    this.busy.add(key);
    try {
      const result = await this.factory.inventory(doc, verify);
      if (!await this.repo.recordResult(ctx, doc, result.complete, result.complete ? null : 'partial-inventory') || !await this.repo.active(ctx, id, doc.generation)) throw new ConflictException('Connection changed while checking; the result was discarded');
      if (result.complete) {
        await this.event(ctx, 'cloud.connection.started', doc, 'started');
        await this.event(ctx, 'cloud.connection.first-inventory', doc, 'first-inventory');
      }
      if (!await this.repo.active(ctx, id, doc.generation)) throw new ConflictException('Connection was disconnected; the result was discarded');
      return result;
    } catch (err) {
      if (err instanceof ConflictException) throw err;
      const refused = err instanceof ForbiddenException;
      const awsEnd = doc.provider === 'aws' ? awsCertificateExpiresAt() : null;
      if (awsEnd && awsEnd.getTime() <= Date.now()) this.logger.warn(`AWS check failed and the app's AWS client certificate ended at ${awsEnd.toISOString()}; renew it with scripts/aws-identity/renew-certificate.mjs`);
      await this.repo.recordResult(ctx, doc, false, err instanceof GcpSigningKeyUnavailable ? 'signing-key-unavailable' : refused ? 'provider-refused' : 'provider-unavailable');
      try { await this.audit.append(ctx, { actorUserId: ctx.userId, action: 'cloud.connection.check-failed', detail: `${id} ${doc.provider} ${refused ? 'provider-refused' : 'provider-unavailable'}` }); }
      catch { this.logger.warn('Cloud connection failure audit delivery failed'); }
      if (err instanceof GcpSigningKeyUnavailable) throw err;
      if (refused) throw new ForbiddenException({ code: 'provider-refused', message: 'Cloud identity or permissions did not match this connection. Review the setup and retry.' });
      throw new ServiceUnavailableException({ code: 'provider-unavailable', message: 'Cloud verification is temporarily unavailable. Check the setup and retry.' });
    } finally { this.busy.delete(key); }
  }
  async verify(ctx: OrgContext, id: string) {
    const inventory = await this.read(ctx, id, true);
    return { connection: this.safe(await this.active(ctx, id)), inventory };
  }
  inventory(ctx: OrgContext, id: string) { return this.read(ctx, id, false); }
  async vm(ctx: OrgContext, id: string, resourceId: string): Promise<CloudVmDetailsV1> {
    const doc = await this.active(ctx, id, false);
    if (doc.status !== 'connected') throw new ConflictException('Verify the connection before reading VM details');
    if (doc.provider === 'gcp' && !doc.gcp?.signingKey) throw new ConflictException('Verify the connection to bind its signing key before reading VM details');
    if (doc.provider === 'aws') awsVmTarget(doc, resourceId); else gcpVmTarget(doc, resourceId);
    const key = `${ctx.orgId}:${id}`;
    if (this.busy.has(key) || this.busy.size >= 100 || [...this.busy].filter(k => k.startsWith(`${ctx.orgId}:`)).length >= 5) throw new ConflictException('A connection check is already running; retry shortly');
    this.busy.add(key);
    try {
      const result = await this.factory.vm(doc, resourceId);
      if (!await this.repo.active(ctx, id, doc.generation)) throw new ConflictException('Connection changed while reading; the result was discarded');
      result.management = { power: this.safe(doc).capabilities.power ? 'enabled' : 'not-enabled', eligibility: 'not-assessed' };
      return result;
    } catch (error) {
      if (error instanceof ConflictException || error instanceof NotFoundException || error instanceof GcpSigningKeyUnavailable) throw error;
      if (error instanceof ForbiddenException) throw new ForbiddenException({ code: 'provider-refused', message: 'Cloud identity or permissions did not allow this VM read.' });
      throw new ServiceUnavailableException({ code: 'provider-unavailable', message: 'Fresh VM details are temporarily unavailable. Retry shortly.' });
    } finally { this.busy.delete(key); }
  }
  async signingKey(ctx: OrgContext, id: string) {
    const doc = await this.active(ctx, id, false);
    if (doc.provider !== 'gcp') throw new BadRequestException('This connection has no Google Cloud signing key');
    return this.assertion.metadata(doc);
  }
  async verifySigningKey(ctx: OrgContext, id: string, input: GcpSigningKeyVerifyV1) {
    const doc = await this.active(ctx, id, false);
    if (doc.provider !== 'gcp') throw new BadRequestException('This connection has no Google Cloud signing key');
    const metadata = this.assertion.metadata(doc);
    if (input.expectedGeneration !== doc.generation || input.jwksDigest !== metadata.jwksDigest) throw new ConflictException('Signing-key setup changed; reload the current setup');
    const candidate = this.assertion.candidate(doc, input.targetKid, input.jwksDigest);
    const currentOrg = await this.orgs.resolveContext(ctx.userId, ctx.orgId);
    if (currentOrg.role !== 'org-admin') throw new ForbiddenException('A current workspace admin must verify signing keys');
    const key = `${ctx.orgId}:${id}`;
    if (this.busy.has(key) || this.busy.size >= 100 || [...this.busy].filter(k => k.startsWith(`${ctx.orgId}:`)).length >= 5) throw new ConflictException('A connection check is already running; retry shortly');
    this.busy.add(key);
    const attemptId = randomBytes(16).toString('hex');
    let promotionAttempted = false;
    try {
      const inventory = await this.factory.verifyGcpSigningKey(doc, candidate);
      if (!inventory.complete) throw new ServiceUnavailableException({ code: 'signing-key-verification-incomplete', message: 'The candidate key did not complete verification. The current key is unchanged.' });
      if ((await this.orgs.resolveContext(ctx.userId, ctx.orgId)).role !== 'org-admin') throw new ForbiddenException('Workspace administration changed during verification');
      // Recheck both public manifest AND private availability before committing this candidate.
      const still = this.assertion.candidate(doc, candidate.kid, candidate.publicDigest);
      if (still.jwkThumbprint !== candidate.jwkThumbprint) throw new GcpSigningKeyUnavailable();
      promotionAttempted = true;
      const saved = await this.repo.promoteSigningKey(ctx, doc, { kid: candidate.kid, jwkThumbprint: candidate.jwkThumbprint,
        verifiedAt: new Date(), source: 'sts-verified' });
      if (!saved) throw new ConflictException('Connection changed during signing-key verification; reload its current state');
      await this.event(ctx, 'cloud.connection.signing-key-promoted', saved, `signing-key:${saved.generation}:${candidate.kid}`);
      await this.event(ctx, 'cloud.connection.started', saved, 'started');
      await this.event(ctx, 'cloud.connection.first-inventory', saved, 'first-inventory');
      if (!await this.repo.active(ctx, id, saved.generation)) throw new ConflictException('Connection was disconnected; the result was discarded');
      return { connection: this.safe(saved), inventory };
    } catch (error) {
      if (error instanceof ConflictException || error instanceof GcpSigningKeyUnavailable) throw error;
      if (promotionAttempted) throw new ServiceUnavailableException({ code: 'signing-key-result-unknown', message: 'The signing key may have been saved, but its latest status could not be confirmed. Reload the connection before retrying.' });
      await this.event(ctx, 'cloud.connection.signing-key-check-failed', doc, `signing-key-check-failed:${doc.generation}:${candidate.kid}:${attemptId}`);
      // A failed candidate MUST NOT overwrite the healthy old pin/status or publish unverified progress.
      throw new ServiceUnavailableException({ code: 'signing-key-verification-failed', message: 'The replacement key could not be verified. Apply the complete public key setup and retry; the current key is unchanged.' });
    } finally { this.busy.delete(key); }
  }
  async disconnect(ctx: OrgContext, id: string): Promise<{ disconnected: true }> {
    const doc = await this.repo.get(ctx, id);
    if (!doc || doc.orgId !== ctx.orgId) throw new NotFoundException('Connection not found');
    await this.repo.disconnect(ctx, id);
    await this.event(ctx, 'cloud.connection.disconnected', doc, 'disconnected');
    return { disconnected: true };
  }
}
