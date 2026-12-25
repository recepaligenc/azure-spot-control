import { BadRequestException, ConflictException, ForbiddenException, HttpException, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { AWS_ADAPTER_CREDENTIAL_HEADER, type AwsAdapterCostDispatchV1, type AwsAdapterDispatchV1, type AwsAdapterErrorCode, type AwsAdapterRefusalCode } from '../../../../contracts/src/aws-adapter';

/** The capabilities that can be switched to the C# adapter (design/AWS-CSHARP-ADAPTER-PLAN.md §4). */
export type AwsAdapterCapability = 'read' | 'control' | 'cost' | 'events' | 'documents';
const KNOWN: ReadonlySet<string> = new Set(['read', 'control', 'cost', 'events', 'documents']);

/** Parses AWS_ADAPTER_CAPABILITIES. An unknown word makes the whole switch empty (fail closed to the TypeScript path). */
export function adapterCapabilities(raw: string | undefined): ReadonlySet<AwsAdapterCapability> {
  const words = (raw ?? '').split(',').map(w => w.trim()).filter(Boolean);
  if (words.some(w => !KNOWN.has(w))) return new Set();
  return new Set(words as AwsAdapterCapability[]);
}

const CODES: ReadonlySet<string> = new Set<AwsAdapterErrorCode>(['unauthenticated', 'adapter-unconfigured', 'vendor-unconfigured',
  'identity-binding-invalid', 'vendor-identity-mismatch', 'external-id-not-enforced', 'customer-identity-mismatch',
  'permission-denied', 'provider-unavailable', 'vm-not-found', 'vm-out-of-scope', 'bad-request', 'adapter-error',
  'control-not-verified', 'schedule-not-verified', 'control-permission-unverified', 'intent-permission-unverified',
  'billing-trust-unverified']);
/** Slice 2: the 409 fresh-evidence refusals, raised as today's ConflictException with the same code. */
const REFUSALS: ReadonlySet<string> = new Set<AwsAdapterRefusalCode>(['instance-identity-unverified', 'ownership-unverified', 'controller-managed',
  'persistent-spot-required', 'instance-type-unverified', 'local-storage-unverified', 'spot-request-unverified', 'standalone-persistent-request-required',
  'manual-stop-required', 'running-request-required', 'stop-protection-unverified', 'intent-tag-limit']);
const OUTCOMES: ReadonlySet<string> = new Set(['accepted', 'observed', 'rejected', 'not-sent', 'duplicate-dispatch', 'outcome-unknown']);

/**
 * The adapter answered `not-sent`: it stopped before any AWS write (facts changed, a check failed, prepare too old, identity
 * refused). Plan §3.3: the record becomes `failed` with a not-sent code and its lock is released. Only an explicit `not-sent`
 * answer produces this; every other failure after the dispatch request was opened is outcome-unknown.
 */
export class AwsDispatchNotSent extends Error { constructor(readonly reason: string) { super('AWS adapter did not send the request'); } }
/** Plan §8: an unreachable or unreadable adapter keeps its own code instead of reading like an AWS refusal. */
export const isAdapterUnavailable = (e: unknown): boolean =>
  e instanceof ServiceUnavailableException && (e.getResponse() as { code?: unknown } | undefined)?.code === 'aws-adapter-unavailable';

export type AwsAdapterPath = '/v1/read/inventory' | '/v1/read/vm' | '/v1/control/power/verify' | '/v1/control/power/prepare'
  | '/v1/control/schedule/verify' | '/v1/control/schedule/observe' | '/v1/control/schedule/prepare'
  | '/v1/cost/trust/verify' | '/v1/cost/query/prepare';

/**
 * Talks to the C# AWS adapter over the compose network (plan §3.4). Holds the shared service credential, read from Vault
 * at boot into AWS_ADAPTER_SERVICE_CREDENTIAL; it is sent only in the request header and never logged or echoed.
 * Reads are never retried here: the adapter itself retries a read once, as the TypeScript code did.
 * A transport failure or an unreadable answer is "adapter unavailable", never a result.
 */
@Injectable()
export class AwsAdapterClient {
  // Not constructor parameters: Nest's injector would try to resolve them. Tests replace these two fields.
  fetchImpl: typeof fetch = (...args) => fetch(...args);
  env: NodeJS.ProcessEnv = process.env;

  capabilities(): ReadonlySet<AwsAdapterCapability> { return adapterCapabilities(this.env.AWS_ADAPTER_CAPABILITIES); }
  uses(capability: AwsAdapterCapability): boolean { return this.capabilities().has(capability); }

  private base(): string {
    const url = this.env.AWS_ADAPTER_URL?.trim() || 'http://aws-adapter:8080';
    // Only plain HTTP inside the compose network, or HTTPS; never a credentialed or odd URL.
    if (!/^https?:\/\/[a-z0-9.-]+(:[0-9]{1,5})?$/i.test(url)) throw new ServiceUnavailableException({ code: 'aws-adapter-unavailable', message: 'AWS adapter address is not configured' });
    return url;
  }

  /** `read` and `control` together: control alone is refused (plan §4: control may be on only when read is on). */
  controlPath(): 'node' | 'csharp' { return this.uses('control') && this.uses('read') ? 'csharp' : 'node'; }
  /** Slice 3: the billing trust check and paid query. Independent of `read`: the adapter runs its own identity chain. */
  costPath(): 'node' | 'csharp' { return this.uses('cost') ? 'csharp' : 'node'; }

  private credential(): string {
    const credential = this.env.AWS_ADAPTER_SERVICE_CREDENTIAL;
    if (!credential || credential.length < 32) throw new ServiceUnavailableException({ code: 'aws-adapter-unavailable', message: 'AWS adapter credential is not configured' });
    return credential;
  }

  private request(path: string, credential: string, body: unknown, timeoutMs: number): Promise<Response> {
    return this.fetchImpl(this.base() + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [AWS_ADAPTER_CREDENTIAL_HEADER]: credential },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'error',
    });
  }

  /**
   * The one dispatch request of a guarded write (plan §3.1). Never retried. Everything that is not an explicit, readable
   * 200 answer — a transport failure, a timeout, a non-200, an unknown outcome, `duplicate-dispatch` — is `outcome-unknown`,
   * because the request may have reached the adapter. A configuration fault (no credential, a bad address) is found before
   * any request is opened, so it is answered `not-sent` with reason `adapter-unconfigured`: nothing can have been sent, and
   * the caller releases the record instead of holding it for an operator.
   */
  async dispatch(path: '/v1/control/power/dispatch' | '/v1/control/schedule/dispatch', body: unknown, timeoutMs = 70_000): Promise<AwsAdapterDispatchV1> {
    const raw = await this.dispatchAnswer(path, body, timeoutMs);
    if (raw === 'unconfigured') return { outcome: 'not-sent', state: null, reason: 'adapter-unconfigured' };
    if (raw === null) return { outcome: 'outcome-unknown', state: null, reason: null };
    const state = typeof raw.state === 'string' && raw.state.length <= 32 ? raw.state : null;
    return { outcome: raw.outcome as AwsAdapterDispatchV1['outcome'], state, reason: reasonOf(raw) };
  }

  /**
   * The one paid Cost Explorer request (slice 3), with the same rules as `dispatch`. An `accepted` answer without a readable
   * response object is outcome-unknown: the query may have been billed, but there is nothing the API could record as a result.
   */
  async costDispatch(body: unknown, timeoutMs = 70_000): Promise<AwsAdapterCostDispatchV1> {
    const unknown: AwsAdapterCostDispatchV1 = { outcome: 'outcome-unknown', reason: null, response: null };
    const raw = await this.dispatchAnswer('/v1/cost/query/dispatch', body, timeoutMs);
    if (raw === 'unconfigured') return { outcome: 'not-sent', reason: 'adapter-unconfigured', response: null };
    if (raw === null || raw.outcome === 'observed') return unknown; // a cost query has no "already desired" state
    if (raw.outcome !== 'accepted') return { outcome: raw.outcome as AwsAdapterCostDispatchV1['outcome'], reason: reasonOf(raw), response: null };
    const response = raw.response;
    if (!response || typeof response !== 'object' || Array.isArray(response)) return unknown;
    return { outcome: 'accepted', reason: null, response: response as Record<string, unknown> };
  }

  /** 'unconfigured' = found before any request was opened; null = anything that may have reached the adapter but is not a readable answer. */
  private async dispatchAnswer(path: string, body: unknown, timeoutMs: number): Promise<Record<string, unknown> | 'unconfigured' | null> {
    let credential: string;
    try { credential = this.credential(); this.base(); }
    catch { return 'unconfigured'; }
    let res: Response, parsed: unknown;
    try { res = await this.request(path, credential, body, timeoutMs); parsed = await res.json(); }
    catch { return null; }
    if (res.status !== 200 || !parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const raw = parsed as Record<string, unknown>;
    if (typeof raw.outcome !== 'string' || !OUTCOMES.has(raw.outcome) || raw.outcome === 'duplicate-dispatch') return null;
    return raw;
  }

  /**
   * The name tables the running adapter holds (OSS-P2-005 wave 4). An adapter from before this route answers
   * 404: null. Anything else that is not a readable 200 answer throws, so "could not ask" never reads as an answer.
   */
  async namesTables(timeoutMs = 5_000): Promise<number[] | null> {
    const unavailable = () => new ServiceUnavailableException({ code: 'aws-adapter-unavailable', message: 'AWS adapter did not say which name tables it holds' });
    const url = `${this.base()}/v1/names`, credential = this.credential();
    let res: Response, parsed: unknown;
    try {
      res = await this.fetchImpl(url, { headers: { [AWS_ADAPTER_CREDENTIAL_HEADER]: credential }, signal: AbortSignal.timeout(timeoutMs), redirect: 'error' });
      if (res.status === 404) return null;
      parsed = await res.json();
    } catch { throw unavailable(); }
    if (res.status !== 200 || !parsed || typeof parsed !== 'object') throw unavailable();
    const tables = (parsed as { namesTables?: unknown }).namesTables;
    if (!Array.isArray(tables) || !tables.every((t): t is number => Number.isInteger(t))) throw unavailable();
    return tables;
  }

  async post<T>(path: AwsAdapterPath, body: unknown, timeoutMs = 70_000): Promise<T> {
    const credential = this.credential();
    let res: Response;
    try {
      res = await this.request(path, credential, body, timeoutMs);
    } catch (e) {
      if (e instanceof HttpException) throw e;
      throw new ServiceUnavailableException({ code: 'aws-adapter-unavailable', message: 'AWS adapter is unreachable' });
    }
    let parsed: unknown;
    try { parsed = await res.json(); } catch { parsed = undefined; }
    if (res.ok) {
      if (parsed === undefined || parsed === null || typeof parsed !== 'object') throw new ServiceUnavailableException({ code: 'aws-adapter-unavailable', message: 'AWS adapter returned an unreadable answer' });
      return parsed as T;
    }
    throw toNestException(res.status, parsed);
  }
}

const reasonOf = (raw: Record<string, unknown>): string | null => typeof raw.reason === 'string' && /^[a-z-]{1,64}$/.test(raw.reason) ? raw.reason : null;

/** Re-raises an adapter refusal as the same Nest exception today's aws-live-sdk.ts throws for that code. */
export function toNestException(status: number, body: unknown): HttpException {
  const raw = body && typeof body === 'object' ? (body as { code?: unknown; message?: unknown }) : {};
  const code = typeof raw.code === 'string' && (CODES.has(raw.code) || (status === 409 && REFUSALS.has(raw.code))) ? raw.code : null;
  const message = typeof raw.message === 'string' && raw.message.length <= 200 ? raw.message : 'AWS adapter refused the request';
  if (code === null) return new ServiceUnavailableException({ code: 'aws-adapter-unavailable', message: 'AWS adapter returned an unexpected answer' });
  // The adapter's own credential problems are a deployment fault, never the caller's: they surface as unavailable.
  if (code === 'unauthenticated' || code === 'adapter-unconfigured' || code === 'adapter-error' || code === 'bad-request')
    return new ServiceUnavailableException({ code: 'aws-adapter-unavailable', message: 'AWS adapter is not usable from this deployment' });
  if (code === 'vendor-unconfigured') return new ServiceUnavailableException({ code: 'vendor-unconfigured', message: 'AWS vendor runtime identity is not configured' });
  if (code === 'vm-not-found' || status === 404) return new NotFoundException('VM not found in this connection');
  if (code === 'vm-out-of-scope') return new BadRequestException('Choose a VM in this connection scope');
  if (status === 409 && REFUSALS.has(code)) return new ConflictException({ code, message: 'Fresh AWS evidence does not permit this action.' });
  if (status === 403) return new ForbiddenException({ code, message });
  return new ServiceUnavailableException({ code, message });
}
