import { BadRequestException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { EVENT_SOURCE_REGISTRY, type EventSourceRegistry, type EventSourceDoc } from './event-store';
import { MongoAccountsRepo, type AccountDoc } from '../org/repos/accounts.repo';
import { MongoAuditRepo } from '../org/repos/audit.repo';
import { CryptoService } from '../crypto/crypto.service';
import type { OrgContext } from '../org/org.service';
import { isAzureTenantId } from '../providers/azure/azure-tenant-id';
import { trustedScopeFromContext } from '../org/trusted-org-scope';
import { EventSourcePrereqService } from './provider-registration';
import type {
  EventSourceView, EventSourceCreatedV1, EventSourcePrereqV1, IngestAuthMode, IngestProvider,
} from '../../../contracts/src/m5-event-ingestion';

/**
 * Which provider an event source gets — the ONE place it is decided.
 *
 * A comment promising "this becomes `account.provider` when v2 lands" is aspirational: nothing makes it happen,
 * and a constant survives quietly past the day it stopped being true (review, 2026-08-31). So the value is
 * DERIVED from the account, and the switchover needs no action from anyone — the day the deferred migration
 * starts writing `provider`, this starts reading it.
 *
 * A v1 doc has no `provider` and is Azure by construction: it carries `azureTenantId` and Azure credential
 * sources and nothing else. Both branches are tested today, so the future one is not hypothetical — it is
 * covered code waiting for data, which is the difference between a mechanism and a promise.
 *
 * AND ABSENCE IS NOT ASSUMED TO MEAN AZURE. Reading a missing `provider` as Azure is only sound while the
 * document proves it: an account that records NEITHER a provider NOR a WELL-FORMED Azure tenant is not a legacy
 * Azure account, it is a partially-migrated one, and calling it Azure would silently mis-attribute a non-Azure
 * customer's source (review, 2026-08-31 — the ambiguity is in the data, not in the type, so the type could
 * never have closed it). The evidence needed to tell those apart is already in the document, so it is used
 * rather than a version discriminator invented for a migration nobody has specified yet.
 *
 * The tenant is checked for SHAPE, not truthiness: `'   '` is a truthy string and proves nothing, so a
 * whitespace-only value would otherwise have been accepted as evidence of an Azure account. The grammar comes
 * from the Azure provider module — the same single rule onboarding validates against, imported from its OWNER
 * rather than from another flow's helper.
 *
 * It throws a DOMAIN error, which the route maps to a 500. Two separate points, and the first version conflated
 * them: the classification is right (the caller sent a valid request; the server found its own persisted state
 * inconsistent, and telling a customer to fix something they cannot see is the wrong answer), but throwing an
 * HTTP-framework exception out of a transport-independent derivation is layer leakage — the same function would
 * be reached by a worker or a CLI, neither of which has a status code (review, 2026-08-31).
 *
 * WHAT THIS STILL CANNOT SEE, said rather than implied: a future non-Azure account that keeps a stale, valid
 * `azureTenantId` while omitting `provider` is observationally identical to a legitimate legacy Azure one. No
 * read-side check can separate those — it closes on the WRITER side, when the v2 migration makes `provider`
 * mandatory for every non-Azure document. Deferred and recorded, not eliminated.
 */
/**
 * The account's persisted state contradicts itself — a fault of ours, not of the caller.
 *
 * A DOMAIN error, deliberately: the derivation below is transport-independent and could as easily be reached by
 * a worker as by a route, so it must not know about status codes. The HTTP boundary maps this to a 500 and says
 * nothing about the account's internals while doing it.
 */
export class InconsistentAccountStateError extends Error {
  constructor(message: string) { super(message); this.name = 'InconsistentAccountStateError'; }
}

export function deriveEventSourceProvider(account: AccountDoc): IngestProvider {
  if (account.provider) return account.provider;
  if (!isAzureTenantId(account.azureTenantId)) {
    throw new InconsistentAccountStateError('account records neither a provider nor a well-formed Azure tenant');
  }
  return 'azure';
}

export interface CreateEventSourceSpec {
  accountId: string;
  // No `provider`: it is derived inside `create`, so the type cannot let a caller supply one. Removing the field
  // rather than ignoring it is what makes the derivation checkable at compile time.
  authMode: IngestAuthMode;
  expectedSubscriptionName?: string | null;
  expectedSubscriptionNames?: string[] | null;
}

const ENDPOINT_ID = () => 'es' + randomBytes(16).toString('hex'); // 128-bit unguessable (T7) — IS the binding
const SECRET = () => randomBytes(24).toString('base64url'); // the one-time shared secret (eventgrid-secret/hmac-relay)
const VALID_AUTH_MODES: IngestAuthMode[] = ['eventgrid-entra', 'eventgrid-secret', 'hmac-relay'];

/** Build the SAFE view of a source — NEVER carries any secret material (design §4.1 / §8.4, T1). */
function toView(doc: EventSourceDoc): EventSourceView {
  return {
    v: 1,
    endpointId: doc._id,
    orgId: doc.orgId,
    accountId: doc.accountId,
    provider: doc.provider,
    subscriptionId: doc.subscriptionId,
    authMode: doc.authMode,
    expectedSubscriptionName: doc.expectedSubscriptionName ?? null,
    expectedSubscriptionNames: doc.expectedSubscriptionNames ?? null,
    status: doc.status,
    createdAt: doc.createdAt.toISOString(),
    lastDeliveryAt: doc.lastDeliveryAt ? doc.lastDeliveryAt.toISOString() : null,
    lastValidatedAt: doc.lastValidatedAt ? doc.lastValidatedAt.toISOString() : null,
    webhookPath: `/ingest/${doc.provider}/${doc._id}`,
  };
}

/**
 * EventSource management — the ONE mutating M5 surface (design §8.4), org-scoped + org-admin-only (enforced at the
 * controller). Metadata-only: a registry write, NO cloud mutation → ✅ SAFE to build (the live Event Grid wiring that
 * makes the URL reachable is GATE-D — codex M14). It mints an internet-reachable ingress credential, so every write
 * audits, and any shared secret is returned EXACTLY ONCE at creation and never re-fetchable (T1).
 */
@Injectable()
export class EventSourcesService {
  constructor(
    @Inject(EVENT_SOURCE_REGISTRY) private readonly registry: EventSourceRegistry,
    private readonly accounts: MongoAccountsRepo,
    private readonly audit: MongoAuditRepo,
    private readonly crypto: CryptoService,
    // evt-4c, appended LAST on purpose: inserting a dependency mid-list shifts every positional construction, and
    // the only reason that was caught here is that one hand-built test site happens to exist.
    private readonly prereq: EventSourcePrereqService,
  ) {}

  async list(ctx: OrgContext): Promise<EventSourceView[]> {
    return (await this.registry.listByOrg(ctx.orgId)).map(toView);
  }

  /** Register a new EventSource for an account in the CALLER's org. The account MUST belong to this org (T3). */
  async create(ctx: OrgContext, spec: CreateEventSourceSpec): Promise<EventSourceCreatedV1> {
    if (!VALID_AUTH_MODES.includes(spec.authMode)) throw new BadRequestException('invalid authMode');
    const validName = (name: unknown): name is string => typeof name === 'string' && /^[A-Za-z0-9._-]{1,128}$/.test(name);
    if (spec.expectedSubscriptionName != null && !validName(spec.expectedSubscriptionName)) {
      throw new BadRequestException('invalid subscription name');
    }
    if (spec.expectedSubscriptionNames != null && (
      !Array.isArray(spec.expectedSubscriptionNames) || spec.expectedSubscriptionNames.length > 4 ||
      !spec.expectedSubscriptionNames.every(validName)
    )) {
      throw new BadRequestException('invalid additional subscription names');
    }
    // the account MUST belong to THIS org — never bind a source to a foreign account (cross-org, T3)
    const account = await this.accounts.get(ctx, spec.accountId);
    if (!account) throw new BadRequestException('no such account in this organization');

    /**
     * THE PROVIDER IS DERIVED, NOT ASKED (review, 2026-08-31).
     *
     * It was accepted from the caller and stored verbatim while the very next lines read the account's AZURE
     * tenant to build the credential and stamped its Azure subscription onto the source. So `provider: 'aws'`
     * produced a record whose webhook path said aws and whose identity was an Azure tenant — accepted without
     * complaint, unusable forever, indistinguishable from a working one in the list.
     *
     * The first fix refused the impossible values. That stopped the harm and left the contract still claiming
     * the client owns the field, which is incoherent with "derived". So it left the request entirely: the server
     * assigns it. Today that is a constant, because the authoritative provider lives on the deferred
     * `AccountDoc` v2 fields (`account-registration.port.ts`) and every account this route can reach is the
     * Azure-shaped v1 doc. When v2 lands, this constant becomes `account.provider` and nothing else moves.
     */
    const provider = deriveEventSourceProvider(account);


    // eventgrid-entra has NO shared secret (the Entra token is the auth); the others mint a one-time secret.
    const oneTimeSecret = spec.authMode === 'eventgrid-entra' ? null : SECRET();
    const ingestSecretEnc = oneTimeSecret ? this.crypto.encrypt(oneTimeSecret) : this.crypto.encrypt('entra:' + account.azureTenantId);

    const doc: EventSourceDoc = {
      _id: ENDPOINT_ID(),
      orgId: ctx.orgId,
      accountId: spec.accountId,
      provider,
      subscriptionId: account.subscriptionId,
      authMode: spec.authMode,
      ingestSecretEnc,
      ingestSecretId: 'k1',
      prevSecretEnc: null,
      expectedSubscriptionName: spec.expectedSubscriptionName ?? null,
      expectedSubscriptionNames: spec.expectedSubscriptionNames ?? null,
      status: 'active',
      createdAt: new Date(),
      lastDeliveryAt: null,
      lastValidatedAt: null,
    };
    const saved = await this.registry.insert(doc);
    await this.audit.append(ctx, { actorUserId: ctx.userId, action: 'event-source-created', detail: `${provider}/${spec.authMode}` });
    return { v: 1, source: toView(saved), oneTimeSecret };
  }

  /**
   * evt-4c: can this account's subscription actually host an Event Grid subscription yet?
   *
   * READ-ONLY, and advisory. It answers before the customer goes to Azure and is refused there for a reason Azure
   * does not explain. It never registers anything — that would be a WRITE to their subscription and stays their act.
   *
   * The account is resolved through the ORG's repo, so a foreign account id is a 400 and not a cross-org read (T3),
   * and the credential is minted under a TRUSTED org scope like every other account-scoped read (U1).
   */
  async prerequisites(ctx: OrgContext, accountId: string): Promise<EventSourcePrereqV1> {
    const account = await this.accounts.get(ctx, accountId);
    if (!account) throw new BadRequestException('no such account in this organization');
    return this.prereq.read(trustedScopeFromContext(ctx), account);
  }

  /** Rotate the source's secret (zero-downtime: current→prev overlap, §6.4). Metadata write, no cloud mutation. */
  async rotateKey(ctx: OrgContext, endpointId: string): Promise<EventSourceCreatedV1> {
    const existing = await this.registry.findById(endpointId);
    // a cross-org / unknown endpoint is NOT found within this org (no leak — return 404)
    if (!existing || existing.orgId !== ctx.orgId) throw new NotFoundException('event source not found');
    if (existing.authMode === 'eventgrid-entra') throw new BadRequestException('an eventgrid-entra source has no shared secret to rotate');
    const newSecret = SECRET();
    const updated = await this.registry.rotateSecret(ctx.orgId, endpointId, this.crypto.encrypt(newSecret), 'k' + randomBytes(4).toString('hex'));
    if (!updated) throw new NotFoundException('event source not found');
    await this.audit.append(ctx, { actorUserId: ctx.userId, action: 'event-source-rotated', detail: endpointId });
    return { v: 1, source: toView(updated), oneTimeSecret: newSecret };
  }

  /** Disable a source (offboarding / abuse) — deliveries then fail closed. Metadata write, no cloud mutation. */
  async disable(ctx: OrgContext, endpointId: string): Promise<EventSourceView> {
    const existing = await this.registry.findById(endpointId);
    if (!existing || existing.orgId !== ctx.orgId) throw new NotFoundException('event source not found');
    const updated = await this.registry.setStatus(ctx.orgId, endpointId, 'disabled');
    if (!updated) throw new NotFoundException('event source not found');
    await this.audit.append(ctx, { actorUserId: ctx.userId, action: 'event-source-disabled', detail: endpointId });
    return toView(updated);
  }
}
