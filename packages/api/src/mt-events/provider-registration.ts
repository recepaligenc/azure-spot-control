import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { armFetch } from '../azure/arm-fetch';
import { BoundedKeyedCache } from '../common/bounded-keyed-cache';
import type { AccountDoc } from '../org/repos/accounts.repo';
import type { TrustedOrgScope } from '../org/trusted-org-scope';
import { MtAzureCredentialFactory } from '../org/mt-reconcile/mt-azure-credential.factory';
import { AzureComputeService } from '../azure/azure-compute.service';
import type {
  EventSourcePrereqV1, PrereqFailureCategory, ProviderRegistrationVerdict,
} from '../../../contracts/src/m5-event-ingestion';

/**
 * IS `Microsoft.EventGrid` REGISTERED IN THE CUSTOMER'S SUBSCRIPTION? (evt-4c)
 *
 * WHY THIS EXISTS. A resource provider must be registered in a subscription before any of its resources can be
 * created there. If `Microsoft.EventGrid` is not registered, the customer's attempt to create the Event Grid
 * subscription that points at our webhook **fails outright** — nothing we build on our side can rescue it, and the
 * failure arrives from Azure with no hint that a one-off registration is the remedy. Found on 2026-08-09 while
 * wiring the first real subscription; the product had no step for it.
 *
 * WHAT IT COSTS THE CUSTOMER IF IT IS MISSING, stated in domain terms: the webhook path for **eviction detection**
 * cannot be established. Detection then falls back to the reconcile worker's polling — which works and is the safe
 * direction, but is slower than an event. Nothing about capacity, quota, max-price or cost is affected; those are
 * separate concerns and this check says nothing about them.
 *
 * READ-ONLY BY CONSTRUCTION. This asks Azure a question. **Registering the provider would be a WRITE to the
 * customer's subscription** and is deliberately not done here — it stays the operator's act (or a separately
 * owner-gated one), so this module can never surprise anyone by mutating their cloud.
 */

/** Azure's own vocabulary. Any other value is not translated into one of ours — see `mapRegistrationState`. */
const REGISTERED = 'registered';
const NOT_REGISTERED = 'notregistered';
const REGISTERING = 'registering';
const UNREGISTERING = 'unregistering';

export interface RegistrationReading {
  verdict: ProviderRegistrationVerdict;
  /** What the operator must do. `null` when nothing is required of them. */
  action: string | null;
  /** Why we cannot tell. NON-NULL exactly when the verdict is `unknown`, so an unknown can never be silent. */
  reason: string | null;
  /** The machine-readable half of `reason`. NON-NULL exactly when the verdict is `unknown`. */
  failure?: PrereqFailureCategory | null;
}

/**
 * PURE (§3.6): ARM's provider record → a verdict we are willing to show a customer.
 *
 * THE DISPOSITION THAT MATTERS IS `unknown`. Anything we cannot read confidently becomes `unknown`, never a guess in
 * either direction — and both directions are harmful, which is why neither is used as a default:
 *  - defaulting to `registered` is a FALSE GREEN: the customer wires everything and Azure refuses at the last step;
 *  - defaulting to `not-registered` sends them to change their subscription for no reason, on our say-so.
 *
 * The hostile table, with each row's disposition (§1.6.1): absent body → unknown · null → unknown · missing field →
 * unknown · empty string → unknown · whitespace → unknown · wrong type (number, object, array) → unknown · unknown
 * value ("Deleted", "") → unknown, and it carries the value we did not recognise so the next reader can act on it ·
 * wrong casing ("REGISTERED") → accepted, because ARM is not consistent about case and refusing on it would be a
 * false unknown.
 */
export function mapRegistrationState(raw: unknown): RegistrationReading {
  const rec = raw as { registrationState?: unknown } | null | undefined;
  const value = rec && typeof rec === 'object' ? rec.registrationState : undefined;

  if (typeof value !== 'string' || value.trim() === '') {
    return {
      verdict: 'unknown',
      action: null,
      failure: 'unreadable-answer',
      reason:
        value === undefined
          ? 'Azure did not report a registration state for Microsoft.EventGrid.'
          : `Azure reported a registration state we could not read (${describe(value)}).`,
    };
  }

  switch (value.trim().toLowerCase()) {
    case REGISTERED:
      return { verdict: 'registered', action: null, reason: null };
    case NOT_REGISTERED:
      return {
        verdict: 'not-registered',
        action:
          'Register the Microsoft.EventGrid resource provider in this subscription before creating the Event Grid ' +
          'subscription — otherwise Azure refuses to create it. In the portal: Subscriptions → your subscription → ' +
          'Resource providers → Microsoft.EventGrid → Register. It is free and needs no downtime, and it requires ' +
          'the Microsoft.EventGrid/register/action permission — normally held by Contributor or Owner on the ' +
          'subscription. (No duration is quoted here because we have not measured one.)',
        reason: null,
      };
    case REGISTERING:
      // CORRECTED after review (2026-08-25): this used to say "wait for it to finish". Microsoft's own guidance is
      // that registration completes region by region and applications should NOT block resource creation while it
      // is in progress — so telling the operator to wait can idle them for no reason.
      return {
        verdict: 'in-progress',
        action:
          'Registration is still completing in Azure. You can go ahead and create the Event Grid subscription — if ' +
          'Azure refuses it, wait a short while and try again rather than registering a second time.',
        reason: null,
      };
    case UNREGISTERING:
      // CORRECTED after review: this used to answer `not-registered`. During a transition that is a FALSE
      // assertion — the provider is neither registered nor cleanly unregistered — and a consumer branching on
      // "not-registered" would act on a state that is still moving. `in-progress` is what is actually true; the
      // action still says what the operator will have to do.
      return {
        verdict: 'in-progress',
        action:
          'Microsoft.EventGrid is being UNREGISTERED in this subscription. Once that finishes, register it again ' +
          'before creating the Event Grid subscription.',
        reason: null,
      };
    default:
      return {
        verdict: 'unknown',
        action: null,
        failure: 'unreadable-answer',
        reason: `Azure reported an unfamiliar registration state (${JSON.stringify(value)}).`,
      };
  }
}

/** Describe a value for a message without ever printing a caller-controlled blob back at them (§5.4). */
function describe(v: unknown): string {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'an array';
  return typeof v;
}

export const EVENTGRID_PROVIDER = 'Microsoft.EventGrid' as const;

export const AZURE_RESOURCE_PROVIDERS = Symbol('AZURE_RESOURCE_PROVIDERS');

/**
 * A read failure that KEEPS ITS CATEGORY.
 *
 * Added after review: collapsing every failure into "the request failed" makes a PERMANENT one — a 403 saying this
 * credential may not read the subscription, which somebody has to go and fix — indistinguishable from a transient
 * timeout. The customer-facing sentence stays gentle either way; this is what an operator surface and a log can
 * actually branch on (§3.7 typed errors carrying context).
 */
export class ProviderReadError extends Error {
  constructor(
    readonly category: PrereqFailureCategory,
    message: string,
    /** How long Azure asked us to wait, when it said so (429 `Retry-After`). */
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = 'ProviderReadError';
  }
}

/** `Retry-After` in seconds, bounded: an absurd or missing value must not park the answer for hours. */
export function retryAfterMs(res: { headers: { get(name: string): string | null } }): number | undefined {
  const raw = res.headers.get('retry-after');
  if (!raw) return undefined;
  const seconds = Number(raw.trim());
  if (!Number.isFinite(seconds) || seconds <= 0) return undefined;
  return Math.min(seconds, 300) * 1000;
}

export interface AzureResourceProvidersPort {
  /** READ the provider record. Throws `ProviderReadError`; the caller turns that into an honest `unknown`. */
  read(input: { scope: TrustedOrgScope; account: AccountDoc; namespace: string; signal: AbortSignal }): Promise<unknown>;
}

/** ONE end-to-end deadline for the whole read. Two independent 10s budgets could add up to twenty (review F7). */
export const PREREQ_DEADLINE_MS = 10_000;

/** How long a registration answer stays good enough to reuse. It is subscription state that changes rarely. */
export const PREREQ_CACHE_TTL_MS = 60_000;

/**
 * How long a FAILED read is remembered. Deliberately much shorter than a good answer: it exists to stop a refresh
 * loop making a token+ARM call every time, not to keep a stale error on screen. Azure's own `Retry-After` overrides
 * it whenever Azure sends one.
 */
export const PREREQ_FAILURE_TTL_MS = 10_000;

@Injectable()
export class AzureResourceProviders implements AzureResourceProvidersPort {
  constructor(
    private readonly compute: AzureComputeService,
    private readonly creds: MtAzureCredentialFactory,
  ) {}

  async read({ scope, account, namespace, signal }: {
    scope: TrustedOrgScope; account: AccountDoc; namespace: string; signal: AbortSignal;
  }): Promise<unknown> {
    // The namespace is ours, never a caller's — but it lands in a URL PATH, so it is still checked rather than
    // trusted by provenance (§5.1). A future caller passing something else cannot escape the path.
    if (!/^[A-Za-z][A-Za-z0-9.]{0,63}$/.test(namespace)) throw new ProviderReadError('request-failed', 'invalid resource-provider namespace');
    let token: string;
    try {
      // ONE signal threaded through both hops, so the deadline is the whole operation's and not each leg's.
      token = await this.compute.getManagementToken(await this.creds.toAccountRef(scope, account), signal);
    } catch (e) {
      // CORRECTED after review: this used to answer `forbidden`, which tells the operator to grant Reader — wrong
      // advice for an expired secret, a wrong tenant or an unavailable credential. ARM never refused anything here;
      // we never got far enough to ask it.
      throw new ProviderReadError(
        isAbort(e) ? 'timeout' : 'credential-failed',
        `could not obtain a management token: ${categoryOf(e)}`,
      );
    }
    let res: Response;
    try {
      res = await armFetch(
        `https://management.azure.com/subscriptions/${account.subscriptionId}/providers/${namespace}?api-version=2021-04-01`,
        token,
        { signal },
      );
    } catch (e) {
      throw new ProviderReadError(isAbort(e) ? 'timeout' : 'request-failed', `provider read failed: ${categoryOf(e)}`);
    }
    if (res.status === 401 || res.status === 403) {
      throw new ProviderReadError('forbidden', `provider read refused (HTTP ${res.status})`);
    }
    if (res.status === 429) {
      // Azure asked us to slow down and says for how long. Ignoring that and retrying on the next refresh is how a
      // throttle becomes a longer throttle (review round 2).
      throw new ProviderReadError('throttled', `Azure throttled the read (HTTP 429)`, retryAfterMs(res));
    }
    if (res.status >= 500) throw new ProviderReadError('azure-unavailable', `Azure returned HTTP ${res.status}`);
    if (!res.ok) throw new ProviderReadError('request-failed', `provider read failed (HTTP ${res.status})`);
    try {
      return await res.json();
    } catch {
      throw new ProviderReadError('unreadable-answer', 'provider read returned a body that is not JSON');
    }
  }
}

const isAbort = (e: unknown): boolean =>
  e instanceof Error && (e.name === 'AbortError' || e.name === 'TimeoutError');

/** The CATEGORY of a failure, never its message: an Azure error can carry ids and internals (§5.3, §5.4). */
const categoryOf = (e: unknown): string => (isAbort(e) ? 'timed out' : e instanceof Error ? e.name : 'unknown error');

/** What an operator is told, per category — gentle in the surface, precise in the log. */
const FAILURE_TEXT: Record<PrereqFailureCategory, string> = {
  forbidden:
    'This account\'s credential is not allowed to read the subscription\'s resource providers, so we cannot check ' +
    'this prerequisite. It needs at least Reader on the subscription.',
  timeout: 'Azure did not answer in time, so we could not check this prerequisite.',
  'azure-unavailable': 'Azure could not answer right now, so we could not check this prerequisite.',
  'credential-failed':
    'We could not use this account\'s credential to reach Azure, so we could not check this prerequisite. It may ' +
    'have expired or been changed.',
  throttled: 'Azure asked us to slow down, so we could not check this prerequisite just now.',
  'request-failed': 'We could not ask Azure about Microsoft.EventGrid for this account.',
  'unreadable-answer': 'Azure answered in a shape we could not read.',
};

/**
 * Read the prerequisite for one account, and NEVER fail the caller because Azure was unhelpful.
 *
 * A failed read becomes `unknown` — with a CATEGORY, a customer-readable reason, and a log line at the boundary.
 * The surface stays 200 because this is advisory: a screen that 500s because a hint could not be fetched is worse
 * than one that says "could not check". What must not happen is the failure being silent.
 *
 * WHAT BOUNDS THE ARM TRAFFIC (all three, after review round 2 showed a cache alone does not):
 *  1. a TTL'd, bounded cache keyed by SUBSCRIPTION — the state belongs to the subscription, not the account;
 *  2. SINGLE-FLIGHT per subscription — a cold burst of refreshes collapses into one call, which a cache cannot do
 *     because every request in the burst misses before the first result exists;
 *  3. a SHORT NEGATIVE window on failures, honouring Azure's own `Retry-After` when it sends one — otherwise a
 *     persistent 403 or a throttle makes a fresh token+ARM call on every single refresh, which is precisely the
 *     shape that turns a throttle into a longer throttle.
 */
@Injectable()
export class EventSourcePrereqService {
  private readonly log = new Logger(EventSourcePrereqService.name);

  private readonly cache = new BoundedKeyedCache<CachedReading>({ maxKeys: 500 });
  /** One outstanding read per subscription. Cleared in `finally`, so a rejection can never wedge the key. */
  private readonly inFlight = new Map<string, Promise<CachedReading>>();

  constructor(
    @Inject(AZURE_RESOURCE_PROVIDERS) private readonly providers: AzureResourceProvidersPort,
    /**
     * The failure window, injectable ONLY so it can be tested without sleeping for it. A test that waits ten real
     * seconds to prove a cache expires is slow and flaky, and would eventually be deleted rather than fixed.
     *
     * `@Optional()` IS LOad-BEARING, not decoration (caught in review, 2026-08-25): a TypeScript default value does
     * NOT make a constructor parameter optional to Nest. Nest reads the emitted parameter TYPE and tries to resolve
     * a provider for `Number`, which no module supplies — so without this the whole application fails to boot. The
     * unit tests could never catch it, because they construct this class by hand; only an e2e that builds the real
     * Nest graph can, which is why one is run below. Same DI class as the 2026-07-27 regression this repo already
     * has a comment about in mt-events.module.ts.
     */
    @Optional() private readonly failureTtlMs: number = PREREQ_FAILURE_TTL_MS,
  ) {}

  async read(scope: TrustedOrgScope, account: AccountDoc): Promise<EventSourcePrereqV1> {
    /**
     * TWO KEYS, and the split is a correctness rule rather than an optimisation (review round 3).
     *
     * A CONFIDENT answer is a fact about the SUBSCRIPTION: whether Microsoft.EventGrid is registered there is the
     * same answer whoever asks, so two accounts on one subscription may share it.
     *
     * A FAILURE is a fact about the CREDENTIAL that asked: an expired secret or a 403 belongs to ONE account. The
     * first version cached and collapsed both under the subscription, which meant account A's broken credential
     * could be reported as account B's answer — a wrong and very confusing one, since B's credential is fine.
     */
    const subKey = account.subscriptionId;
    const acctKey = `${account.subscriptionId}::${account._id}`;
    const entry = this.cache.get(subKey) ?? this.cache.get(acctKey) ?? (await this.readOnce(subKey, acctKey, scope, account));
    return {
      v: 1,
      provider: EVENTGRID_PROVIDER,
      accountId: account._id,
      verdict: entry.reading.verdict,
      action: entry.reading.action,
      reason: entry.reading.reason,
      failure: entry.reading.failure ?? null,
      // The moment the ANSWER was obtained — carried with the cached entry, so a cache hit reports when Azure was
      // actually asked and not when this request happened to arrive (review round 2, finding 3).
      observedAt: entry.observedAt,
    };
  }

  /**
   * Collapse concurrent misses onto one live read — keyed by ACCOUNT, not by subscription.
   *
   * Per-subscription collapsing would hand one account's in-flight read (and therefore its credential's failure) to
   * a different account. The burst worth collapsing is one screen refreshing anyway.
   */
  private async readOnce(
    subKey: string, acctKey: string, scope: TrustedOrgScope, account: AccountDoc,
  ): Promise<CachedReading> {
    const existing = this.inFlight.get(acctKey);
    if (existing) return existing;
    const p = this.readLive(scope, account)
      .then((entry) => {
        if (entry.reading.verdict === 'unknown') {
          // A failure is cached BRIEFLY, and against THIS ACCOUNT only: long enough to stop a refresh loop hammering
          // Azure, short enough that a transient one disappears almost as soon as it heals.
          this.cache.set(acctKey, entry, Date.now() + (entry.retryAfterMs ?? this.failureTtlMs));
        } else {
          this.cache.set(subKey, entry, Date.now() + PREREQ_CACHE_TTL_MS);
        }
        return entry;
      })
      .finally(() => this.inFlight.delete(acctKey));
    this.inFlight.set(acctKey, p);
    return p;
  }

  private async readLive(scope: TrustedOrgScope, account: AccountDoc): Promise<CachedReading> {
    try {
      const raw = await this.providers.read({
        scope, account, namespace: EVENTGRID_PROVIDER, signal: AbortSignal.timeout(PREREQ_DEADLINE_MS),
      });
      // Stamped HERE, after the answer exists — a timestamp taken before the await dates the reading earlier than
      // it is, and by the length of the call.
      return { reading: mapRegistrationState(raw), observedAt: new Date().toISOString() };
    } catch (e) {
      const category: PrereqFailureCategory = e instanceof ProviderReadError ? e.category : 'request-failed';
      const retryAfterMs = e instanceof ProviderReadError ? e.retryAfterMs : undefined;
      // At the BOUNDARY, with the org and the category — never the raw Azure message (§3.7, §5.3).
      this.log.warn(
        `event-source prerequisite unreadable org=${scope.orgId} account=${account._id} category=${category}`,
      );
      return {
        reading: { verdict: 'unknown', action: null, reason: FAILURE_TEXT[category], failure: category },
        observedAt: new Date().toISOString(),
        retryAfterMs,
      };
    }
  }
}

interface CachedReading {
  reading: RegistrationReading;
  /** When Azure was actually asked — NOT when a later cache hit was served. */
  observedAt: string;
  /** Azure's own backoff, when it sent one; used as this entry's TTL. */
  retryAfterMs?: number;
}
