import { armFetch } from './arm-fetch';
import { randomUUID } from 'node:crypto';
import { AccountRef, ARM_SCOPE, credentialFor } from './azure-credential';
import { CryptoService } from '../crypto/crypto.service';

/** Nonsecret, allowlisted LRO metadata. Never persist an SDK poller (it can contain request bodies/headers). */
export interface CreateOperationReceipt {
  targetId: string;
  subscriptionId: string;
  tenantId: string;
  pollUrl?: string;
  mode?: 'status' | 'resource' | 'result';
  terminal?: 'Succeeded';
  /** Provider-signed query, encrypted at rest and bound to this exact target/route. Never a plaintext signature. */
  protectedQuery?: string;
}
export interface CreateWriteEvent {
  operationId: string;
  purpose: 'create' | 'delete';
  receipt: CreateOperationReceipt;
  phase: 'intent' | 'accepted' | 'completed';
}
export type CreateWriteJournal = (event: CreateWriteEvent) => Promise<void>;
type Poller<T> = { pollUntilDone(): Promise<T>; toString(): string; isDone?(): boolean; getOperationState?(): unknown };
export const createResourceId = (account: AccountRef, rg: string, provider: string, type: string, name: string): string =>
  `/subscriptions/${account.subscriptionId}/resourceGroups/${rg}/providers/${provider}/${type}/${name}`;

/** Refuse URL normalization tricks before parsing; only top-level resources used by this create flow are supported. */
function resourceParts(id: string): RegExpExecArray | null {
  if (typeof id !== 'string' || id.length > 2048 || /[%\\?#\s]/.test(id) || /(?:^|\/)\.{1,2}(?:\/|$)/.test(id)) return null;
  return /^\/subscriptions\/([a-z0-9-]+)\/resourceGroups\/([a-z0-9_.()-]+)\/providers\/(Microsoft\.(?:Compute|Network))\/(virtualMachines|disks|networkInterfaces|networkSecurityGroups|publicIPAddresses)\/([a-z0-9_.()-]+)$/i.exec(id);
}
const SIGNED_QUERY_KEYS = new Set(['api-version', 'p', 't', 'c', 's', 'h']);
function validSignedSearch(search: string): boolean {
  if (typeof search !== 'string' || search.length > 8192 || !search.startsWith('?') || /[\s\\#]/.test(search)) return false;
  const entries = [...new URLSearchParams(search).entries()];
  return entries.length === SIGNED_QUERY_KEYS.size && new Set(entries.map(([k]) => k)).size === entries.length
    && entries.every(([k, v]) => SIGNED_QUERY_KEYS.has(k) && v.length <= 4096 && ![...v].some(c => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)
      && (!['api-version', 'p', 'h'].includes(k) || v.length > 0))
    && /^\d{4}-\d{2}-\d{2}(?:-preview)?$/.test(new URLSearchParams(search).get('api-version') ?? '');
}
function protectedBinding(receipt: CreateOperationReceipt) {
  return { targetId: receipt.targetId, subscriptionId: receipt.subscriptionId, tenantId: receipt.tenantId,
    pollUrl: receipt.pollUrl, mode: receipt.mode };
}
/** Decryption is local, before a token or transport. Moving ciphertext to another receipt fails closed. */
function revealSearch(receipt: CreateOperationReceipt): string | null {
  try {
    if (typeof receipt.protectedQuery !== 'string' || receipt.protectedQuery.length > 24_000) return null;
    const decoded = JSON.parse(new CryptoService().decrypt(receipt.protectedQuery));
    if (decoded.version !== 1 || JSON.stringify(decoded.binding) !== JSON.stringify(protectedBinding(receipt))
        || !validSignedSearch(decoded.search)) return null;
    const version = new URLSearchParams(decoded.search).get('api-version');
    return version === new URL(receipt.pollUrl!).searchParams.get('api-version') ? decoded.search : null;
  } catch { return null; }
}
export function validCreateReceipt(account: Pick<AccountRef, 'subscriptionId' | 'tenantId' | 'scopeRg' | 'listingPolicy'>, receipt: CreateOperationReceipt): boolean {
  const p = resourceParts(receipt?.targetId);
  if (!p || typeof receipt.subscriptionId !== 'string' || typeof receipt.tenantId !== 'string' || p[1].toLowerCase() !== account.subscriptionId.toLowerCase()
      || receipt.subscriptionId.toLowerCase() !== account.subscriptionId.toLowerCase()
      || receipt.tenantId.toLowerCase() !== account.tenantId.toLowerCase()) return false;
  const rg = account.listingPolicy?.resourceGroup ?? account.scopeRg;
  if (rg && p[2].toLowerCase() !== rg.toLowerCase()) return false;
  if (receipt.terminal !== undefined) return receipt.terminal === 'Succeeded' && !receipt.pollUrl && !receipt.mode && !receipt.protectedQuery;
  if (typeof receipt.pollUrl !== 'string' || receipt.pollUrl.length > 4096 || /[%\\\s]/.test(receipt.pollUrl)
      || /(?:^|\/)\.{1,2}(?:\/|$)/.test(receipt.pollUrl)) return false;
  let u: URL;
  try { u = new URL(receipt.pollUrl); } catch { return false; }
  if (u.protocol !== 'https:' || u.hostname !== 'management.azure.com' || u.port || u.username || u.password || u.hash) return false;
  const q = [...u.searchParams.entries()];
  if (q.length !== 1 || q[0][0] !== 'api-version' || !/^\d{4}-\d{2}-\d{2}(?:-preview)?$/.test(q[0][1])) return false;
  if (receipt.protectedQuery !== undefined && (receipt.mode !== 'status' || revealSearch(receipt) === null)) return false;
  if (receipt.mode === 'resource') return u.pathname.toLowerCase() === receipt.targetId.toLowerCase();
  if (receipt.mode !== 'status' && receipt.mode !== 'result') return false;
  // Regional Compute/Network operation URLs legitimately have no resource group. Bind their subscription/provider
  // independently to the exact target; never follow a Location/redirect supplied by a later response.
  const op = /^\/subscriptions\/([a-z0-9-]+)\/(?:resourceGroups\/([a-z0-9_.()-]+)\/)?providers\/(Microsoft\.(?:Compute|Network))\/locations\/[a-z0-9-]+\/(?:operations|operationResults|azureAsyncOperation)\/[a-z0-9-]+$/i.exec(u.pathname);
  return !!op && op[1].toLowerCase() === p[1].toLowerCase() && op[3].toLowerCase() === p[3].toLowerCase()
    && (!op[2] || op[2].toLowerCase() === p[2].toLowerCase());
}

function acceptedReceipt<T>(account: AccountRef, targetId: string, poller: Poller<T>): CreateOperationReceipt {
  const base = { targetId, subscriptionId: account.subscriptionId, tenantId: account.tenantId };
  try {
    const text = poller.toString();
    if (text.length > 65_536) return base;
    const state = JSON.parse(text)?.state;
    const config = state?.config;
    const mode = config?.metadata?.mode ?? config?.mode;
    // With a PUT 201 and no async-operation header, the installed SDK uses Body
    // polling and serializes its route TEMPLATE rather than the expanded request
    // URL. Expand only this exact resource route from our already-bound target;
    // never infer an operation URL or follow an arbitrary serialized address.
    let pollUrl = config?.operationLocation;
    if (mode === 'Body' && typeof pollUrl === 'string') {
      const target = resourceParts(targetId);
      const parts = pollUrl.split('/');
      if (target && parts.length === 9 && parts[1] === 'subscriptions'
          && parts[3] === 'resourceGroups' && parts[5] === 'providers'
          && parts[6].toLowerCase() === target[3].toLowerCase()
          && parts[7].toLowerCase() === target[4].toLowerCase()
          && [2, 4, 8].every((i) => /^\{[A-Za-z][A-Za-z0-9]*\}$/.test(parts[i]))) {
        const version = target[3].toLowerCase() === 'microsoft.network' ? '2024-05-01'
          : target[4].toLowerCase() === 'disks' ? '2024-03-02' : '2024-07-01';
        pollUrl = `https://management.azure.com${targetId}?api-version=${version}`;
      }
    }
    const receipt: CreateOperationReceipt = { ...base, pollUrl,
      mode: mode === 'OperationLocation' ? 'status' : mode === 'Body' ? 'resource' : mode === 'ResourceLocation' ? 'result' : undefined };
    // Real Compute responses can carry provider-signed p/t/c/s/h fields. Keep the
    // same strict route/subscription/provider boundary and encrypt only this known
    // query shape. The public URL contains api-version only; raw pollers, tokens
    // and signatures are never written into a journal or returned to a caller.
    if (receipt.mode === 'status' && typeof pollUrl === 'string') {
      const u = new URL(pollUrl);
      if (validSignedSearch(u.search)) {
        const search = u.search;
        u.search = new URLSearchParams({ 'api-version': u.searchParams.get('api-version')! }).toString();
        receipt.pollUrl = u.toString();
        if (!validCreateReceipt(account, receipt)) return base;
        receipt.protectedQuery = new CryptoService().encrypt(JSON.stringify({ version: 1, binding: protectedBinding(receipt), search }));
      }
    }
    if (validCreateReceipt(account, receipt)) return receipt;
  } catch { /* An unsupported SDK shape is unknown, never terminal proof. */ }
  return base;
}

/** Prepare the durable send intent while leaving the actual billable SDK call in its money-gated method. */
export async function prepareCreateWrite(account: AccountRef, targetId: string, purpose: 'create' | 'delete', journal: CreateWriteJournal): Promise<<T>(poller: Poller<T>) => Promise<T>> {
  const operationId = randomUUID();
  const receipt: CreateOperationReceipt = { targetId, subscriptionId: account.subscriptionId, tenantId: account.tenantId };
  if (!resourceParts(targetId)) throw new Error('invalid create operation target');
  await journal({ operationId, purpose, receipt, phase: 'intent' });
  return async <T>(poller: Poller<T>): Promise<T> => {
    await journal({ operationId, purpose, receipt: acceptedReceipt(account, targetId, poller), phase: 'accepted' });
    const result = await poller.pollUntilDone();
    // Firsthand completion survives expiration of the provider's status endpoint.
    await journal({ operationId, purpose, receipt: { targetId, subscriptionId: account.subscriptionId, tenantId: account.tenantId, terminal: 'Succeeded' }, phase: 'completed' });
    return result;
  };
}

/** Intent before send, acceptance before awaiting the returned poller; a missing receipt never replays a write. */
export async function journalCreateWrite<T>(account: AccountRef, targetId: string, purpose: 'create' | 'delete', journal: CreateWriteJournal,
  begin: () => Promise<Poller<T>>): Promise<T> {
  const complete = await prepareCreateWrite(account, targetId, purpose, journal);
  return complete(await begin());
}

/** Exactly one bounded GET, no SDK begin/resume, redirects, retries or mutation methods. Validate before minting a token. */
export async function readCreateOperation(account: AccountRef, receipt: CreateOperationReceipt): Promise<'Succeeded' | 'Failed' | 'Canceled' | 'InProgress' | 'unreadable'> {
  try {
    if (!validCreateReceipt(account, receipt)) return 'unreadable';
    if (receipt.terminal) return receipt.terminal;
    const parsed = new URL(receipt.pollUrl!);
    const apiVersion = parsed.searchParams.get('api-version')!;
    const query = receipt.protectedQuery ? revealSearch(receipt)?.slice(1) : `api-version=${apiVersion}`;
    if (!query) return 'unreadable';
    return await readValidatedCreateOperation(account, receipt, query);
  } catch { return 'unreadable'; }
}

/** Private transport seam: immutable, validated query in; only the three inventoried GET routes out.
 * Revalidate before the token. This keeps the route inventory independent of native cipher implementation details;
 * the bound-query checks and adversarial tests remain mandatory, with no scanner exception or extra grant. */
async function readValidatedCreateOperation(account: AccountRef, receipt: CreateOperationReceipt, query: string): Promise<'Succeeded' | 'Failed' | 'Canceled' | 'InProgress' | 'unreadable'> {
  try {
    if (!validCreateReceipt(account, receipt) || receipt.terminal) return 'unreadable';
    const parsed = new URL(receipt.pollUrl!);
    const apiVersion = parsed.searchParams.get('api-version')!;
    if (query !== (receipt.protectedQuery ? revealSearch(receipt)?.slice(1) : `api-version=${apiVersion}`)) return 'unreadable';
    const target = receipt.targetId.split('/');
    const subscriptionId = account.subscriptionId;
    const resourceGroup = target[4], provider = target[6], resourceType = target[7], resourceName = target[8];
    const segments = parsed.pathname.split('/');
    const location = segments[segments.length - 3], operationType = segments[segments.length - 2], operationId = segments[segments.length - 1];
    const resourceGroupOperation = segments[3]?.toLowerCase() === 'resourcegroups';
    const token = await credentialFor(account).getToken(ARM_SCOPE);
    if (!token) return 'unreadable';
    const options = { method: 'GET', signal: AbortSignal.timeout(15_000), headers: { Accept: 'application/json' } };
    // Reconstruct only the three validated ARM route shapes. The call inventory declares each route and permission.
    const response = receipt.mode === 'resource'
      ? await armFetch(`https://management.azure.com/subscriptions/${subscriptionId}/resourceGroups/${resourceGroup}/providers/${provider}/${resourceType}/${resourceName}?${query}`, token.token, options)
      : resourceGroupOperation
        ? await armFetch(`https://management.azure.com/subscriptions/${subscriptionId}/resourceGroups/${resourceGroup}/providers/${provider}/locations/${location}/${operationType}/${operationId}?${query}`, token.token, options)
        : await armFetch(`https://management.azure.com/subscriptions/${subscriptionId}/providers/${provider}/locations/${location}/${operationType}/${operationId}?${query}`, token.token, options);
    if (receipt.mode === 'result') {
      await response.body?.cancel();
      if ([200, 201, 204].includes(response.status)) return 'Succeeded';
      return response.status === 202 ? 'InProgress' : 'unreadable';
    }
    if (response.status !== 200 || !response.body) { await response.body?.cancel(); return 'unreadable'; }
    const reader = response.body.getReader();
    let size = 0;
    const chunks: Uint8Array[] = [];
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > 65_536) { await reader.cancel(); return 'unreadable'; }
        chunks.push(value);
      }
    } finally { reader.releaseLock(); }
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const status = receipt.mode !== 'resource' ? body?.status : body?.properties?.provisioningState;
    if (receipt.mode === 'resource' && (typeof body?.id !== 'string' || body.id.toLowerCase() !== receipt.targetId.toLowerCase())) return 'unreadable';
    switch (typeof status === 'string' ? status.toLowerCase() : '') {
      case 'succeeded': return 'Succeeded';
      case 'failed': return 'Failed';
      case 'canceled': case 'cancelled': return 'Canceled';
      case 'running': case 'inprogress': case 'creating': case 'updating': case 'deleting': case 'accepted': return 'InProgress';
      default: return 'unreadable';
    }
  } catch { return 'unreadable'; }
}
