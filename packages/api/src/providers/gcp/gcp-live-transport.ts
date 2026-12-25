import { gcpFetch } from './gcp-fetch';
import { ForbiddenException, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import type { CloudConnectionDoc } from '../../org/mt-cloud-connections/cloud-connections.repo';
import { gcpVmDetails, gcpVmTarget, objectRecord } from '../cloud-vm-details';
import type { CloudInventoryV1, CloudVmDetailsV1 } from '../../../../contracts/src/cloud-connections';
import { GcpWorkloadAssertion, type GcpSigningSelection } from './gcp-workload-assertion.port';
import { gcpNameGeneration } from '../../azure/ownership-names';

/** Fixed Google endpoints only; tokens and provider error bodies never cross the API boundary. */
@Injectable()
export class GcpLiveTransport {
  constructor(private readonly assertion: GcpWorkloadAssertion) {}
  private async json(url: string, signal: AbortSignal, init: RequestInit = {}, token?: string): Promise<Record<string, unknown>> {
    const response = await gcpFetch(url, token, { ...init, signal });
    if (response.status === 401 || response.status === 403) throw new ForbiddenException({ code: 'permission-denied', message: 'Google Cloud rejected this identity or its permissions' });
    if (!response.ok) throw new ServiceUnavailableException({ code: 'provider-unavailable', message: 'Google Cloud could not complete the request' });
    // Enforce a byte bound while reading, rather than allocating an unbounded response.text().
    const reader = response.body?.getReader();
    if (!reader) throw new ServiceUnavailableException('Google Cloud returned an invalid response');
    const chunks: Uint8Array[] = []; let bytes = 0;
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        bytes += chunk.value.byteLength;
        if (bytes > 5_000_000) { await reader.cancel(); throw new ServiceUnavailableException('Google Cloud response is too large'); }
        chunks.push(chunk.value);
      }
    } finally { reader.releaseLock(); }
    const text = Buffer.concat(chunks).toString('utf8');
    try { const data: unknown = JSON.parse(text); if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error(); return data as Record<string, unknown>; }
    catch { throw new ServiceUnavailableException('Google Cloud returned an invalid response'); }
  }
  private async read(connection: CloudConnectionDoc, signingCandidate?: GcpSigningSelection, targetId?: string): Promise<{ inventory: CloudInventoryV1; vm: CloudVmDetailsV1 | null }> {
    const gcp = connection.gcp;
    if (!gcp || connection.provider !== 'gcp' || gcp.projectId !== connection.scopeId || !/^[1-9][0-9]{5,29}$/.test(gcp.projectNumber) || gcpNameGeneration(gcp) === null || !gcp.serviceAccount.endsWith(`@${gcp.projectId}.iam.gserviceaccount.com`)) throw new ForbiddenException('Google Cloud identity binding is invalid');
    const signal = AbortSignal.timeout(60_000);
    const audience = `//iam.googleapis.com/projects/${gcp.projectNumber}/locations/global/workloadIdentityPools/${gcp.poolId}/providers/${gcp.providerId}`;
    if (gcp.audience !== `https:${audience}`) throw new ForbiddenException('Google Cloud audience binding is invalid');
    const assertion = await this.assertion.mint(connection, signingCandidate);
    const exchange = await this.json('https://sts.googleapis.com/v1/token', signal, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ grantType: 'urn:ietf:params:oauth:grant-type:token-exchange', requestedTokenType: 'urn:ietf:params:oauth:token-type:access_token', subjectTokenType: 'urn:ietf:params:oauth:token-type:jwt', audience, scope: 'https://www.googleapis.com/auth/cloud-platform', subjectToken: assertion }),
    });
    if (typeof exchange.access_token !== 'string' || (typeof exchange.token_type !== 'string' || exchange.token_type.toLowerCase() !== 'bearer') || !(Number(exchange.expires_in) > 0)) throw new ServiceUnavailableException('Google STS returned incomplete credentials');
    const requestedAt = Date.now();
    const minted = await this.json(`https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${encodeURIComponent(gcp.serviceAccount)}:generateAccessToken`, signal, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ scope: ['https://www.googleapis.com/auth/cloud-platform'], lifetime: '900s' }),
    }, exchange.access_token);
    // Reject an unexpected lifetime instead of claiming a 15-minute bound for an unchecked response.
    if (typeof minted.accessToken !== 'string' || typeof minted.expireTime !== 'string' || !(Date.parse(minted.expireTime) > Date.now()) ||
        Date.parse(minted.expireTime) > requestedAt + 900_000 + 60_000) throw new ServiceUnavailableException('Google Cloud returned invalid credential lifetime');
    const project = await this.json(`https://cloudresourcemanager.googleapis.com/v3/projects/${gcp.projectId}`, signal, {}, minted.accessToken);
    if (project.projectId !== gcp.projectId || project.name !== `projects/${gcp.projectNumber}` || project.state !== 'ACTIVE') throw new ForbiddenException({ code: 'project-mismatch', message: 'Google Cloud project identity did not match the requested project' });
    const result: CloudInventoryV1 = { resources: [], complete: true, errors: [], asOf: new Date().toISOString() };
    let selected: CloudVmDetailsV1 | null = null;
    let token: string | undefined;
    const seen = new Set<string>(), resourceIds = new Set<string>();
    const invalid = () => new ServiceUnavailableException('Invalid Google Cloud inventory');
    const warning = (value: unknown, scope: string) => {
      if (!objectRecord(value) || typeof value.code !== 'string' || !value.code || value.code.length > 100) throw invalid();
      if (value.code !== 'NO_RESULTS_ON_PAGE') { result.complete = false; result.errors.push({ scope, code: 'partial-inventory' }); }
    };
    for (let page = 0; ; page++) {
      if (page >= 100) throw new ServiceUnavailableException('Google Cloud inventory limit reached');
      const url = new URL(`https://compute.googleapis.com/compute/v1/projects/${gcp.projectId}/aggregated/instances`);
      url.searchParams.set('maxResults', '500'); url.searchParams.set('returnPartialSuccess', 'true');
      if (token) url.searchParams.set('pageToken', token);
      const body = await this.json(url.href, signal, {}, minted.accessToken);
      if (body.unreachables !== undefined) {
        if (!Array.isArray(body.unreachables) || body.unreachables.length > 1000 || body.unreachables.some(scope => typeof scope !== 'string' || !/^[a-z][a-z0-9/-]{0,99}$/.test(scope))) throw invalid();
        for (const scope of body.unreachables) { result.complete = false; result.errors.push({ scope, code: 'inventory-unavailable' }); }
      }
      if (body.warning !== undefined) warning(body.warning, gcp.projectId);
      if (body.items !== undefined && !objectRecord(body.items)) throw invalid();
      const entries = Object.entries(body.items ?? {});
      if (entries.length > 1000) throw invalid();
      for (const [scope, item] of entries) {
        if (!/^zones\/[a-z]+-[a-z0-9]+[0-9]-[a-z]$/.test(scope) || !objectRecord(item) || (item.instances !== undefined && !Array.isArray(item.instances))) throw invalid();
        if (item.warning !== undefined) warning(item.warning, scope);
        for (const raw of (item.instances ?? []) as unknown[]) {
          if (result.resources.length >= 10_000) throw new ServiceUnavailableException('Google Cloud inventory limit reached');
          const vm = gcpVmDetails(connection, scope, raw);
          if (resourceIds.has(vm.id)) throw invalid();
          resourceIds.add(vm.id);
          result.resources.push({ id: vm.id, name: vm.name, location: vm.location, state: vm.state, spot: vm.provisioning === 'spot' });
          if (vm.id === targetId) selected = vm;
        }
      }
      if (result.errors.length > 1000) throw invalid();
      if (body.nextPageToken === undefined || body.nextPageToken === '') break;
      if (typeof body.nextPageToken !== 'string' || body.nextPageToken.length > 2048 || seen.has(body.nextPageToken)) throw new ServiceUnavailableException('Invalid Google Cloud page token');
      token = body.nextPageToken; seen.add(token);
    }
    result.asOf = new Date().toISOString();
    if (selected) selected.asOf = result.asOf;
    return { inventory: result, vm: selected };
  }
  async inventory(connection: CloudConnectionDoc, signingCandidate?: GcpSigningSelection): Promise<CloudInventoryV1> {
    return (await this.read(connection, signingCandidate)).inventory;
  }
  async vm(connection: CloudConnectionDoc, resourceId: string): Promise<CloudVmDetailsV1> {
    gcpVmTarget(connection, resourceId);
    // Normal pinned mint only. Detail reads never use candidate keys or promote a binding.
    const result = await this.read(connection, undefined, resourceId);
    if (!result.inventory.complete) throw new ServiceUnavailableException({ code: 'inventory-incomplete', message: 'Google Cloud could not complete the VM read. Retry shortly.' });
    if (!result.vm) throw new NotFoundException('VM not found in this connection');
    return result.vm;
  }
}
