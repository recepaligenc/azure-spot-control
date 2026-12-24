import { AzureConnectionMetricsRepo, INTERACTIVE_METRIC_ID } from '../repos/azure-connection-metrics.repo';
import { AzureDirectoryHistoryRepo, validHistoryTenant } from '../repos/azure-directory-history.repo';
import { MongoAccountsRepo } from '../repos/accounts.repo';
import { armFetch } from '../../azure/arm-fetch';
import { DelegatedTokenCache } from '../../auth/obo/delegated-token-cache.service';
import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException, Optional, ServiceUnavailableException } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import type { AzureDirectoryHistoryV1, AzureInteractiveConfigureV1, AzureInteractiveConnectionV1, AzureInteractiveScopeV1, AzureInteractiveDiscoveryStatusV1 } from '../../../../contracts/src/azure-interactive-connect';
import { EntraOidcProvider, type EntraHomeAccount } from '../../auth/oidc/entra-oidc.provider';
import { OidcError } from '../../auth/oidc/oidc-provider.port';
import { verifyIdToken } from '../../auth/oidc/id-token-validator';
import { buildAuthorizeUrl, codeChallengeS256, generateCodeVerifier, generateNonce, generateState } from '../../auth/oidc/pkce';
import { TenantResolver } from './tenant-resolver';
import { isTenantRef } from './express-consent';
import { isPersonalAccountTenant } from './express-signin';
import { CONNECT_LIMITS } from './connect-time-limits';
import { AzureInteractiveConnectionStore, type StoredInteractiveConnection } from './azure-interactive-connection.store';
import { CryptoService } from '../../crypto/crypto.service';

export const ARM_ORIGIN = 'https://management.azure.com';
export const AZURE_GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export interface InteractiveActor { userId: string; orgId: string; session: string }
interface Pending { metricAttemptId: string; actor: InteractiveActor; verifier: string; nonce: string; tenant?: string; phase: 'identity' | 'azure' | 'discovery'; discoveryTenant?: string; discoveryPath?: boolean; homeAccount?: EntraHomeAccount; discoveryId?: string; publishedConnection?: { id: string; historyState: object }; identityContinuation?: boolean; expectedOid?: string; fromConnection?: string; renewing?: Connection; expiresAt: number; ready?: boolean; cancelled?: boolean }
export type InteractiveCallbackResult = { authorizeUrl: string } | { outcome: 'directory-required' | 'discovery-empty' | 'discovery-failed' } | { outcome: 'directory-selection-required'; discoveryId: string } | { connectionId: string } | void;
interface PendingDiscovery { pending: Pending; directories: Array<{ id: string; name: string }> }
interface Connection {
  metricAttemptId: string; actor: InteractiveActor; tenantId: string; oid: string; token: string; expiresAt: number;
  refreshToken?: string; retainUntil: number; invalidated?: boolean; credentialVersion: number; pending?: Pending;
  directoryHistoryState?: { saved?: boolean };
  name?: string; scope?: AzureInteractiveScopeV1;
  subscriptions: Array<{ id: string; name: string }>;
  tenants: Array<{ id: string; name: string }>;
  /** Which half of discovery answered — so an empty list is distinguishable from one we could not ask for. */
  discovery?: { subscriptions: 'ok' | 'failed'; tenants: 'ok' | 'failed' };
  enrolled: Set<string>;
}
export interface ArmResponse { status: number; body: Record<string, unknown> }
const actorKey = (a: InteractiveActor) => JSON.stringify([a.userId, a.orgId, a.session]);
const RESOURCE_GROUP = /^[a-zA-Z0-9_.()-]{1,90}$/;
const VM_ID = /^\/subscriptions\/([0-9a-f-]{36})\/resourceGroups\/([a-zA-Z0-9_.()-]{1,90})\/providers\/Microsoft.Compute\/virtualMachines\/([a-zA-Z0-9_.-]{1,64})$/i;
const RETENTION_MS = CONNECT_LIMITS.interactiveRetentionMs;
const RENEW_HEADROOM_MS = 60_000;
/** Machine bound for a token handed over WITHOUT a refresh token (TOKEN=REUSE): it must outlive the setup's first steps. */
const HANDOVER_MIN_LIFETIME_MS = 10 * 60_000;

/**
 * Separate interactive store: no AccountDoc, workload credential or worker registration. Tokens persist ONLY as the
 * encrypted restart mirror (`AzureInteractiveConnectionStore`, owner decision KEEP=STORE-ENCRYPTED, 2026-10-04),
 * bounded by the same 8-hour retention, and leave the store only through `handOverAzureAccess` (TOKEN=REUSE).
 */
@Injectable()
export class AzureInteractiveConnectService {
  private readonly log = new Logger(AzureInteractiveConnectService.name);
  private readonly pending = new Map<string, Pending>();
  private readonly connections = new Map<string, Connection>();
  private readonly discoveries = new Map<string, PendingDiscovery>();
  private readonly inFlight = new Set<Pending>();
  private readonly renewals = new WeakMap<Connection, Promise<void>>();
  private readonly cleanup = setInterval(() => this.prune(), 60_000).unref();
  private readonly unsubscribe?: () => void;
  constructor(private readonly identity: EntraOidcProvider, @Optional() cache?: DelegatedTokenCache,
    @Optional() private readonly metrics?: AzureConnectionMetricsRepo,
    @Optional() private readonly tenants: TenantResolver = new TenantResolver(),
    @Optional() private readonly accounts?: MongoAccountsRepo,
    @Optional() private readonly history?: AzureDirectoryHistoryRepo,
    @Optional() private readonly store?: AzureInteractiveConnectionStore,
    @Optional() private readonly crypto?: CryptoService) {
    this.unsubscribe = cache?.onSessionEvicted(sid => this.evictSession(`api:${sid}`));
  }
  /** KEEP=STORE-ENCRYPTED: reload the connections that were alive when the process stopped (W6, 2026-10-04). */
  async onModuleInit(): Promise<void> {
    if (!this.persists()) return;
    const rows = await this.store!.loadLive();
    let restored = 0;
    for (const row of rows) {
      const c = this.fromStored(row);
      if (!c) { this.enqueue(row._id, () => this.store!.remove([row._id])); continue; }
      if (this.connections.size >= 2000) break;
      this.connections.set(row._id, c); restored++;
    }
    if (rows.length) this.log.log(`azure_interactive_connections_restored count=${restored}`);
  }
  async onModuleDestroy(): Promise<void> {
    clearInterval(this.cleanup); this.unsubscribe?.();
    for (const p of this.inFlight) p.cancelled = true;
    this.pending.clear();
    this.discoveries.clear();
    // Queued mirror writes land FIRST, while their connections still exist (review N2: a refusal saved after
    // teardown would be dropped). Bounded, so a stuck store cannot hold shutdown (review N3).
    await Promise.race([this.flushPersistence(), new Promise(resolve => setTimeout(resolve, 15_000).unref())]);
    // Shutdown clears MEMORY only. The encrypted mirror is exactly what the next process must find.
    for (const id of this.connections.keys()) this.removeConnection(id, false);
  }
  private removeConnection(id: string, forget = true): void {
    const c = this.connections.get(id);
    if (c) { c.invalidated = true; this.clearCredential(c); } // invalidate in-flight requests and renewals
    this.connections.delete(id);
    if (forget && this.store) this.enqueue(id, () => this.store!.remove([id]), 3);
  }

  // ── KEEP=STORE-ENCRYPTED: the restart mirror ──────────────────────────────────────────────────────────────────
  private readonly persistence = new Map<string, Promise<void>>();
  // Without Mongo or the encryption key the mirror is OFF and connections are memory-only, exactly as before.
  private persists(): boolean { return !!this.store?.available && !!this.crypto?.ready; }
  /**
   * Per-connection write order: a later snapshot can never be overtaken by an earlier one. Removals retry, because a
   * removal that silently failed would let a disconnected connection reappear after the next restart (review F2).
   */
  private enqueue(id: string, task: () => Promise<void>, retries = 0): void {
    const attempt = async (left: number): Promise<void> => {
      try { await task(); }
      catch (error) {
        if (left <= 0) throw error;
        await new Promise(resolve => setTimeout(resolve, (4 - left) * 1000).unref());
        await attempt(left - 1);
      }
    };
    const next = (this.persistence.get(id) ?? Promise.resolve()).then(() => attempt(retries))
      .catch(() => this.log.warn('azure_interactive_connection_persist_failed'));
    this.persistence.set(id, next);
    void next.finally(() => { if (this.persistence.get(id) === next) this.persistence.delete(id); });
  }
  /** Waits for every queued mirror write. Used at shutdown and by tests; requests never wait on it. */
  async flushPersistence(): Promise<void> {
    while (this.persistence.size) await Promise.all([...this.persistence.values()]);
  }
  /** `retries` > 0 for writes that LOWER privilege (a cleared credential): those must not be lost (review N1). */
  private persist(id: string, retries = 0): void {
    if (!this.persists()) return;
    this.enqueue(id, async () => {
      const c = this.connections.get(id);
      if (!c || c.invalidated) return; // replaced or removed meanwhile; that change queued its own write
      await this.store!.save(this.toStored(id, c));
    }, retries);
  }
  private persistObject(c: Connection, retries = 0): void {
    for (const [id, value] of this.connections) if (value === c) { this.persist(id, retries); return; }
  }
  private toStored(id: string, c: Connection): StoredInteractiveConnection {
    return { _id: id, orgId: c.actor.orgId, userId: c.actor.userId, session: c.actor.session, metricAttemptId: c.metricAttemptId,
      tenantId: c.tenantId, oid: c.oid, tokenEnc: c.token ? this.crypto!.encrypt(c.token) : null,
      refreshEnc: c.refreshToken ? this.crypto!.encrypt(c.refreshToken) : null,
      expiresAt: new Date(c.expiresAt), retainUntil: new Date(c.retainUntil), credentialVersion: c.credentialVersion,
      ...(c.name ? { name: c.name } : {}), ...(c.scope ? { scope: { ...c.scope } } : {}),
      subscriptions: c.subscriptions.map(x => ({ ...x })), tenants: c.tenants.map(x => ({ ...x })),
      ...(c.discovery ? { discovery: { ...c.discovery } } : {}), enrolled: [...c.enrolled],
      ...(c.directoryHistoryState?.saved !== undefined ? { directoryHistorySaved: c.directoryHistoryState.saved } : {}),
      savedAt: new Date() };
  }
  /** A stored row back into a working connection; null when it cannot be trusted (then it is deleted). */
  private fromStored(row: StoredInteractiveConnection): Connection | null {
    try {
      if (!AZURE_GUID.test(row.tenantId) || typeof row.session !== 'string' || !row.session || row.retainUntil.getTime() <= Date.now()) return null;
      return { metricAttemptId: row.metricAttemptId, actor: { userId: row.userId, orgId: row.orgId, session: row.session },
        tenantId: row.tenantId, oid: row.oid, token: row.tokenEnc ? this.crypto!.decrypt(row.tokenEnc) : '',
        ...(row.refreshEnc ? { refreshToken: this.crypto!.decrypt(row.refreshEnc) } : {}),
        expiresAt: Math.min(row.expiresAt.getTime(), row.retainUntil.getTime()), retainUntil: row.retainUntil.getTime(),
        credentialVersion: row.credentialVersion, ...(row.name ? { name: row.name } : {}), ...(row.scope ? { scope: { ...row.scope } } : {}),
        subscriptions: row.subscriptions ?? [], tenants: row.tenants ?? [], ...(row.discovery ? { discovery: { ...row.discovery } } : {}),
        enrolled: new Set(row.enrolled ?? []), directoryHistoryState: row.directoryHistorySaved === undefined ? {} : { saved: row.directoryHistorySaved } };
    } catch {
      this.log.warn('azure_interactive_connection_restore_failed');
      return null;
    }
  }
  private evictSession(session: string): void {
    // Best effort with retries: a logout cannot fail. A row left behind belongs to a session that no longer exists,
    // so nothing can reach it, and the TTL on `retainUntil` removes it within eight hours.
    if (this.store) this.enqueue(`session:${session}`, () => this.store!.removeSession(session), 3);
    for (const [id, c] of this.connections) if (c.actor.session === session) this.removeConnection(id);
    for (const [id, p] of this.pending) if (p.actor.session === session) { p.cancelled = true; this.pending.delete(id); }
    for (const p of this.inFlight) if (p.actor.session === session) p.cancelled = true;
    for (const [id, d] of this.discoveries) if (d.pending.actor.session === session) { d.pending.cancelled = true; this.discoveries.delete(id); }
  }

  enabled(): boolean { return process.env.AZURE_INTERACTIVE_ENABLED === 'true'; }
  private requireEnabled(): void { if (!this.enabled()) throw new NotFoundException('Interactive Azure connections are disabled'); }
  private prune(): void {
    const now = Date.now();
    for (const [k, v] of this.pending) if (v.expiresAt <= now) this.pending.delete(k);
    for (const [id, d] of this.discoveries) if (d.pending.expiresAt <= now || d.pending.cancelled) this.discoveries.delete(id);
    for (const [k, v] of this.connections) {
      if (v.retainUntil <= now) this.removeConnection(k);
      else if (v.expiresAt <= now) v.token = ''; // retain public metadata and a bounded renewal grant
    }
  }
  private discoveryTenant(): string | undefined {
    const tenant = process.env.AZURE_INTERACTIVE_DISCOVERY_TENANT_ID;
    if (tenant === undefined || tenant === '') return undefined;
    if (!AZURE_GUID.test(tenant) || isPersonalAccountTenant(tenant)) throw new ServiceUnavailableException('Automatic Azure directory discovery is not configured correctly');
    return tenant.toLowerCase();
  }

  discoveryStatus(actor: InteractiveActor): AzureInteractiveDiscoveryStatusV1 {
    this.requireEnabled(); this.prune();
    const configured = !!this.discoveryTenant();
    return { configured, pending: [...this.discoveries].filter(([, d]) => actorKey(d.pending.actor) === actorKey(actor)).map(([id, d]) => ({
      id, metricAttemptId: d.pending.metricAttemptId, expiresAt: new Date(d.pending.expiresAt).toISOString(), directories: d.directories.map(row => ({ ...row })),
    })) };
  }
  selectDirectory(actor: InteractiveActor, id: string, tenantId: string): { authorizeUrl: string; metricAttemptId: string } {
    const cfg = this.config(); this.prune();
    const choice = this.discoveries.get(id);
    if (!choice || actorKey(choice.pending.actor) !== actorKey(actor)) throw this.discoveryUnavailable();
    if (typeof tenantId !== 'string' || !choice.directories.some(row => row.id === tenantId.toLowerCase())) throw new ForbiddenException('Select a directory returned by Azure');
    this.requireCapacity(actor);
    this.discoveries.delete(id); // one-use selection before publishing its new OAuth state
    choice.pending.tenant = tenantId.toLowerCase(); choice.pending.phase = 'azure';
    return { ...this.continueAuthorization(choice.pending, cfg), metricAttemptId: choice.pending.metricAttemptId };
  }
  cancelDiscovery(actor: InteractiveActor, id: string): void {
    this.requireEnabled(); this.prune();
    const candidates = new Set([...this.pending.values(), ...this.inFlight, ...[...this.discoveries.values()].map(d => d.pending)]);
    const owned = [...candidates].filter(p => p.discoveryId === id && actorKey(p.actor) === actorKey(actor));
    if (!owned.length) throw this.discoveryUnavailable();
    for (const p of owned) {
      p.cancelled = true;
      const published = p.publishedConnection;
      // History completion is asynchronous after publication. Cancel only this exact authorization revision;
      // configure copies share its history state, while a newer independent reauthorization does not.
      if (published && this.connections.get(published.id)?.directoryHistoryState === published.historyState) this.removeConnection(published.id);
    }
    this.discoveries.delete(id);
    for (const [state, p] of this.pending) if (owned.includes(p)) this.pending.delete(state);
  }
  private discoveryUnavailable(): ForbiddenException {
    return new ForbiddenException({ code: 'azure-discovery-unavailable', message: 'This directory choice expired or does not belong to this browser session; connect Microsoft again' });
  }
  private continueAuthorization(p: Pending, cfg: { clientId: string; redirectUri: string }): { authorizeUrl: string } {
    if (p.cancelled || p.expiresAt <= Date.now()) throw new ForbiddenException('This connection was cancelled or expired');
    p.identityContinuation = true; p.verifier = generateCodeVerifier(); p.nonce = generateNonce();
    const state = generateState(), authorizeUrl = this.authorizeUrl(p, state, cfg);
    this.pending.set(state, p);
    return { authorizeUrl };
  }
  private config() {
    this.requireEnabled();
    const clientId = process.env.AUTH_SSO_CLIENT_ID;
    const redirectUri = process.env.AZURE_INTERACTIVE_REDIRECT_URI;
    if (!clientId || !redirectUri || !process.env.AUTH_SSO_CLIENT_SECRET) throw new ServiceUnavailableException('Microsoft connection is not configured');
    let u: URL;
    try { u = new URL(redirectUri); } catch { throw new ServiceUnavailableException('Invalid Microsoft redirect configuration'); }
    if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash || u.pathname !== '/api/mt/azure-interactive/callback') {
      throw new ServiceUnavailableException('Invalid Microsoft redirect configuration');
    }
    return { clientId, redirectUri };
  }

  async start(actor: InteractiveActor, fromConnection?: string, tenantId?: string, metricAttemptId?: string, renewal = false): Promise<{ authorizeUrl: string; metricAttemptId: string }> {
    const cfg = this.config(); this.prune();
    if (!renewal) this.requireCapacity(actor);
    if (!this.metrics) throw new ServiceUnavailableException('Connection measurement is unavailable');
    if (metricAttemptId !== undefined && !INTERACTIVE_METRIC_ID.test(metricAttemptId)) throw new BadRequestException('Invalid connection attempt');
    const previous = fromConnection ? this.connection(actor, fromConnection) : undefined;
    if (renewal && !previous) throw new BadRequestException('Select a connection to renew');
    let tenantRef: string | undefined;
    if (tenantId !== undefined) {
      if (typeof tenantId !== 'string' || !isTenantRef(tenantId.trim()) || isPersonalAccountTenant(tenantId.trim())) {
        throw new BadRequestException('Enter an Azure directory ID or verified domain');
      }
      tenantRef = tenantId.trim().toLowerCase();
      // Initial entry is a routing hint, not proof of access. Switching an existing connection still requires
      // a directory actually returned by Azure for that actor; a free-text hint must not weaken that boundary.
      if (previous && !(renewal && tenantRef === previous.tenantId.toLowerCase()) && (!AZURE_GUID.test(tenantRef) || !previous.tenants.some(t => t.id.toLowerCase() === tenantRef))) {
        throw new ForbiddenException('Select a directory returned by Azure');
      }
    }
    // Awaiting starts remain counted after cancellation until their resolver/storage call settles. A pending
    // entry can also be inFlight during start, so count each reservation once.
    const outstanding = new Set([...this.pending.values(), ...this.inFlight, ...[...this.discoveries.values()].map(d => d.pending)]);
    if (outstanding.size >= 2000 || [...outstanding].filter(p => actorKey(p.actor) === actorKey(actor)).length >= 5) {
      throw new BadRequestException('Too many pending connections; finish an existing sign-in or wait ten minutes');
    }
    const state = generateState(), nonce = generateNonce(), verifier = generateCodeVerifier();
    // The browser mints the retry key BEFORE the POST, including a response lost in transit. Directory changes
    // carry the server's existing logical attempt; a client-supplied key cannot replace that binding.
    const id = previous?.metricAttemptId ?? metricAttemptId ?? randomBytes(24).toString('hex');
    const pending: Pending = { metricAttemptId: id, actor: { ...actor }, verifier, nonce, phase: tenantRef ? 'azure' : 'identity', ...(!tenantRef && this.discoveryTenant() ? { discoveryTenant: this.discoveryTenant() } : {}), ...(fromConnection ? { fromConnection } : {}), ...(renewal && previous ? { renewing: previous, expectedOid: previous.oid } : {}), expiresAt: Date.now() + CONNECT_LIMITS.interactivePendingMs };
    this.pending.set(state, pending); // reserve capacity before the first await
    this.inFlight.add(pending);
    const assertCurrent = () => {
      if (pending.cancelled || this.pending.get(state) !== pending || pending.expiresAt <= Date.now()) throw new ForbiddenException('This connection was cancelled or expired');
    };
    try {
      if (tenantRef !== undefined) {
        const resolved = await this.tenants.toTenantId(tenantRef);
        assertCurrent();
        if (!resolved || !AZURE_GUID.test(resolved) || isPersonalAccountTenant(resolved)) throw new BadRequestException('That Azure directory could not be resolved');
        pending.tenant = resolved.toLowerCase();
      }
      await this.metrics.startInteractive(actor, id);
      assertCurrent();
      pending.ready = true;
      return { metricAttemptId: id, authorizeUrl: this.authorizeUrl(pending, state, cfg) };
    } catch (error) { this.pending.delete(state); throw error; }
    finally { this.inFlight.delete(pending); }
  }

  private authorizeUrl(p: Pending, state: string, cfg: { clientId: string; redirectUri: string }): string {
    const url = new URL(buildAuthorizeUrl({ authority: `https://login.microsoftonline.com/${p.tenant ?? 'common'}`,
      ...cfg, scopes: p.phase === 'identity' ? ['openid', 'profile'] : ['openid', 'profile', 'offline_access', 'https://management.azure.com/user_impersonation'],
      state, nonce: p.nonce, codeChallenge: codeChallengeS256(p.verifier) }));
    // Let Microsoft reuse its session for a verified identity continuation or an explicit directory switch.
    // Microsoft may still require account choice/consent/MFA. Cross-directory oid values are unrelated:
    // only same-tenant discovery pins expectedOid; every return still verifies actor/session and target tenant.
    // A new Microsoft account connection keeps select_account so the user can deliberately choose it.
    if (p.identityContinuation || p.expectedOid || (p.fromConnection && p.tenant)) url.searchParams.delete('prompt');
    return url.toString();
  }

  private async soleKnownDirectory(p: Pending): Promise<string | undefined> {
    // A callback already proved the identity; these are only routing hints. Never use a truncated inventory,
    // another app actor's connections, the operator's tenant, or workload credentials to grant Azure access.
    if (p.fromConnection) return undefined;
    let rows: Awaited<ReturnType<MongoAccountsRepo['azureDirectoryMetadata']>>;
    try { rows = this.accounts ? await this.accounts.azureDirectoryMetadata(p.actor.orgId) : []; }
    catch { return undefined; } // Recovery stays available when optional directory discovery fails.
    if (!rows) return undefined;
    const remembered = this.history ? await this.directoryHistory(p.actor) : { available: true, directories: [] };
    if (!remembered.available) return undefined;
    this.prune();
    const ids = new Set<string>();
    const add = (value: unknown) => {
      if (typeof value !== 'string') return;
      const id = value.trim().toLowerCase();
      if (AZURE_GUID.test(id) && !isPersonalAccountTenant(id)) ids.add(id);
    };
    for (const directory of remembered.directories) add(directory.id);
    for (const row of rows) if (row.provider === undefined || row.provider === 'azure') add(row.azureTenantId);
    // Read after the asynchronous repository call so disconnected/expired entries cannot supply a stale hint.
    for (const c of this.connections.values()) if (actorKey(c.actor) === actorKey(p.actor)) {
      add(c.tenantId);
      for (const tenant of c.tenants) add(tenant.id);
    }
    return ids.size === 1 ? [...ids][0] : undefined;
  }

  async callback(state: string, code: string, actor: InteractiveActor): Promise<InteractiveCallbackResult> {
    const cfg = this.config(); this.prune();
    const p = this.pending.get(state);
    /**
     * A MISSING ENTRY IS NOT A BROWSER MISMATCH (2026-09-25, round-10 review). `prune()` above has just deleted
     * every expired attempt, so the commonest way to arrive here with no entry is taking longer than ten minutes
     * in the SAME browser — and telling that person "this belongs to a different browser session" sends them to
     * fix something that is not wrong. The two answers are now separate; a real mismatch keeps its own words.
     */
    if (!p) throw new ForbiddenException('This Microsoft sign-in expired or was already used; start it again');
    if (actorKey(p.actor) !== actorKey(actor)) throw new ForbiddenException('This Microsoft return does not belong to this browser session, user or workspace');
    if (!p.ready) throw new ForbiddenException('This Microsoft sign-in is not ready');
    if (this.inFlight.size >= 2000) throw new ServiceUnavailableException('Too many authorization exchanges; retry later');
    this.pending.delete(state); // consume before the first await, including concurrent callbacks on this process
    this.inFlight.add(p);
    let provisional: Connection | undefined;
    try {
    if (!code || code.length > 16_384) throw new BadRequestException('Microsoft authorization was cancelled or expired');
    const authority = `https://login.microsoftonline.com/${p.tenant ?? 'common'}`;
    const result = await this.identity.exchangeCode({ code, codeVerifier: p.verifier, authority, ...cfg, retainRefreshToken: p.phase !== 'identity', ...(p.discoveryTenant ? { requestClientInfo: true } : {}) });
    const identity = verifyIdToken({ idToken: result.idToken, jwks: await this.identity.getJwks(authority),
      expectedClientId: cfg.clientId, expectedIssuerTemplate: 'https://login.microsoftonline.com/{tenantid}/v2.0', expectedNonce: p.nonce });
    if (p.cancelled || p.expiresAt <= Date.now()) throw new ForbiddenException('This connection was cancelled or expired');
    if (!AZURE_GUID.test(identity.tid)) throw new ForbiddenException('Microsoft returned an invalid directory');
    if (p.phase === 'identity') {
      // A consumer identity is valid, but its shared pseudo-tenant is not an Azure resource directory.
      // Do not send this token to ARM, invent a directory from email, or publish a connected account.
      if (isPersonalAccountTenant(identity.tid)) {
        // Private/workspace hints are not bound to a Microsoft home account. A newly selected MSA must use
        // configured discovery first, even when another Microsoft account previously remembered one directory.
        const directory = p.discoveryTenant ? undefined : await this.soleKnownDirectory(p);
        if (p.cancelled || p.expiresAt <= Date.now()) throw new ForbiddenException('This connection was cancelled or expired');
        if (p.discoveryTenant && result.homeAccount) {
          if (!isPersonalAccountTenant(result.homeAccount.utid)) throw new ForbiddenException('Microsoft returned a different home account');
          p.homeAccount = { ...result.homeAccount };
        }
        if (p.discoveryTenant && !p.homeAccount) throw new ForbiddenException('Microsoft did not confirm the original personal account');
        if (!directory) {
          if (!p.discoveryTenant) return { outcome: 'directory-required' };
          if (!p.homeAccount) throw new ForbiddenException('Microsoft did not confirm the original personal account');
          p.tenant = p.discoveryTenant; p.phase = 'discovery'; p.discoveryPath = true;
          return this.continueAuthorization(p, cfg);
        }
        p.tenant = directory;
        // Consumer and resource-directory object IDs differ. Microsoft must validate the target tenant;
        // do not compare unrelated oid values or claim the hint proves this person's membership.
      } else {
        p.tenant = identity.tid.toLowerCase(); p.expectedOid = identity.oid;
      }
      p.phase = 'azure';
      return this.continueAuthorization(p, cfg);
    }
    if (isPersonalAccountTenant(identity.tid) || !p.tenant || identity.tid.toLowerCase() !== p.tenant.toLowerCase()) throw new ForbiddenException('Microsoft returned a different directory');
    if (p.expectedOid && identity.oid !== p.expectedOid) throw new ForbiddenException('Microsoft returned a different account; start the connection again');
    if (p.homeAccount && (!result.homeAccount || result.homeAccount.uid !== p.homeAccount.uid || result.homeAccount.utid !== p.homeAccount.utid)) {
      throw new ForbiddenException('Microsoft returned a different home account; start the connection again');
    }
    if (p.discoveryPath && !p.homeAccount) throw new ForbiddenException('Microsoft did not confirm the original personal account');
    if (!result.accessToken || !Number.isFinite(result.expiresIn) || Number(result.expiresIn) <= 0) throw new ForbiddenException('Microsoft did not grant Azure access');
    if (!p.renewing) this.requireCapacity(actor);
    const retainUntil = Date.now() + RETENTION_MS;
    const c: Connection = { metricAttemptId: p.metricAttemptId, actor: p.actor, tenantId: identity.tid, oid: identity.oid, token: result.accessToken,
      ...(result.refreshToken ? { refreshToken: result.refreshToken } : {}), retainUntil, credentialVersion: (p.renewing?.credentialVersion ?? -1) + 1, pending: p,
      directoryHistoryState: {}, expiresAt: Math.min(Date.now() + Math.min(Number(result.expiresIn), 86400) * 1000, retainUntil), subscriptions: [], tenants: [], enrolled: new Set() };
    provisional = c;
    /**
     * THE TWO DISCOVERY CALLS SETTLE INDEPENDENTLY (2026-09-25, finding
     * `interactive-first-discovery-failure-strands-the-customer`).
     *
     * They used to be awaited in sequence, so either one failing meant NO connection was published — and the
     * directory picker is built from `tenants`, which made the failure self-trapping: the customer could not move
     * to a directory that would have worked, because moving requires a published connection.
     *
     * Now whatever answered is kept and which half failed is recorded. Nothing is fabricated: a failed list stays
     * EMPTY and is marked `failed`, so "you can see nothing here" and "we could not ask" are different states on
     * the screen rather than the same empty dropdown.
     */
    const [subsR, tenantsR] = await Promise.allSettled([
      this.listWithToken(c, '/subscriptions?api-version=2022-12-01'),
      this.listWithToken(c, '/tenants?api-version=2022-12-01'),
    ]);
    c.subscriptions = subsR.status === 'fulfilled'
      ? subsR.value.filter(x => typeof x.subscriptionId === 'string' && AZURE_GUID.test(x.subscriptionId) && (!p.discoveryPath || x.state === 'Enabled'))
        .map(x => ({ id: x.subscriptionId as string, name: typeof x.displayName === 'string' ? x.displayName : x.subscriptionId as string }))
      : [];
    c.tenants = tenantsR.status === 'fulfilled'
      ? tenantsR.value.filter(x => typeof x.tenantId === 'string' && AZURE_GUID.test(x.tenantId) && !isPersonalAccountTenant(x.tenantId))
        .map(x => ({ id: x.tenantId as string, name: typeof x.displayName === 'string' ? x.displayName : x.tenantId as string }))
      : [];
    c.discovery = { subscriptions: subsR.status === 'fulfilled' ? 'ok' : 'failed', tenants: tenantsR.status === 'fulfilled' ? 'ok' : 'failed' };
    if (p.discoveryPath && c.subscriptions.length === 0) {
      if (p.cancelled || p.expiresAt <= Date.now() || c.expiresAt <= Date.now()) throw new ForbiddenException('This connection was cancelled or expired');
      if (subsR.status === 'rejected' || tenantsR.status === 'rejected') return { outcome: 'discovery-failed' };
      if (p.phase !== 'discovery') return { outcome: 'discovery-empty' }; // Never loop from an empty selected resource directory.
      const directories = [...new Map(c.tenants.filter(row => row.id.toLowerCase() !== p.discoveryTenant)
        .map(row => [row.id.toLowerCase(), { id: row.id.toLowerCase(), name: row.name.slice(0, 256) }])).values()];
      if (!directories.length) return { outcome: 'discovery-empty' };
      if (directories.length > 100) return { outcome: 'discovery-failed' }; // A bounded complete set, never truncated automatic routing.
      if (directories.length === 1) {
        p.tenant = directories[0].id; p.phase = 'azure';
        return this.continueAuthorization(p, cfg);
      }
      const discoveryId = randomBytes(24).toString('hex'); p.discoveryId = discoveryId;
      this.discoveries.set(discoveryId, { pending: p, directories });
      return { outcome: 'directory-selection-required', discoveryId };
    }
    // BOTH failing is not a connection worth publishing — it proves only that the token cannot reach ARM at all,
    // and an empty shell would leave the customer clicking a picker that can never fill.
    if (subsR.status === 'rejected' && tenantsR.status === 'rejected') {
      // WHICHEVER REASON MEANS "RECONNECT" WINS. Throwing `subsR.reason` unconditionally made the outcome depend on
      // which call happened to fail first: subs=403 + tenants=401 reported "refused", the reverse reported
      // "expired", for the same situation (round-10 review). Expiry is the actionable one, so it is preferred.
      const reason = (r: PromiseSettledResult<unknown>) => (r as PromiseRejectedResult).reason as Error;
      const isReauth = (e: unknown) => {
        const body = (e as { getResponse?: () => unknown })?.getResponse?.();
        return (body as { code?: string } | undefined)?.code === 'azure-reauth-required';
      };
      throw isReauth(reason(tenantsR)) && !isReauth(reason(subsR)) ? reason(tenantsR) : reason(subsR);
    }
    this.prune();
    if (p.cancelled || p.expiresAt <= Date.now() || c.expiresAt <= Date.now()) throw new ForbiddenException('This connection was cancelled or expired');
    if (p.renewing && p.fromConnection) {
      this.assertCurrent(actor, p.fromConnection, p.renewing);
      const scope = p.renewing.scope;
      if (scope) {
        if (!c.subscriptions.some(s => s.id.toLowerCase() === scope.subscriptionId.toLowerCase())) throw new ForbiddenException('The saved subscription is no longer available; existing connection was not changed');
        if (scope.resourceGroup) {
          const groups = await this.listWithToken(c, `/subscriptions/${scope.subscriptionId}/resourcegroups?api-version=2022-09-01`);
          if (!groups.some(g => typeof g.name === 'string' && g.name.toLowerCase() === scope.resourceGroup!.toLowerCase())) throw new ForbiddenException('The saved resource group is no longer available; existing connection was not changed');
        }
        c.scope = { ...scope };
      }
      this.assertCurrent(actor, p.fromConnection, p.renewing);
      if (p.cancelled || p.expiresAt <= Date.now() || c.expiresAt <= Date.now()) throw new ForbiddenException('This connection was cancelled or expired');
      c.name = p.renewing.name;
      c.credentialVersion = p.renewing.credentialVersion + 1;
      this.removeConnection(p.fromConnection);
      c.pending = undefined;
      this.connections.set(p.fromConnection, c);
      this.persist(p.fromConnection);
      p.publishedConnection = { id: p.fromConnection, historyState: c.directoryHistoryState! };
      provisional = undefined;
      await this.rememberDirectory(c, p);
      if (p.cancelled) throw new ForbiddenException('This connection was cancelled or expired');
      this.connection(actor, p.fromConnection); // configure may replace the object; a disconnected ID must still fail
      return { connectionId: p.fromConnection };
    }
    // Each authorization is an independent connection, including two accounts in the same tenant.
    this.requireCapacity(actor);
    const connectionId = randomBytes(24).toString('hex');
    c.pending = undefined;
    this.connections.set(connectionId, c);
    this.persist(connectionId);
    p.publishedConnection = { id: connectionId, historyState: c.directoryHistoryState! };
    provisional = undefined;
    await this.rememberDirectory(c, p);
    if (p.cancelled) throw new ForbiddenException('This connection was cancelled or expired');
    this.connection(actor, connectionId); // require the owned ID, not the pre-configure object
    return { connectionId };
    } finally { if (provisional) { provisional.invalidated = true; this.clearCredential(provisional); } p.publishedConnection = undefined; this.inFlight.delete(p); }
  }

  async directoryHistory(actor: InteractiveActor): Promise<AzureDirectoryHistoryV1> {
    this.requireEnabled();
    if (!this.history) return { available: false, directories: [] };
    try { return await this.history.list(actor); }
    catch { this.log.warn('azure_directory_history_read_failed'); return { available: false, directories: [] }; }
  }
  async forgetDirectory(actor: InteractiveActor, tenantId: string): Promise<{ forgotten: true }> {
    this.requireEnabled();
    if (!validHistoryTenant(tenantId)) throw new BadRequestException('Enter a valid Azure directory ID');
    if (!this.history) throw new ServiceUnavailableException('Directory history is unavailable');
    await this.history.forget(actor, tenantId);
    return { forgotten: true };
  }
  private async rememberDirectory(c: Connection, p: Pending): Promise<void> {
    if (!this.history) return;
    const state = c.directoryHistoryState ??= {}; // shared by configure copies, replaced by a new authorization
    try {
      state.saved = await this.history.remember(c.actor, c.tenantId,
        c.tenants.find(t => t.id.toLowerCase() === c.tenantId.toLowerCase())?.name ?? c.tenantId,
        new Date(p.expiresAt - CONNECT_LIMITS.interactivePendingMs));
    } catch { state.saved = false; this.log.warn('azure_directory_history_write_failed'); }
  }

  list(actor: InteractiveActor): AzureInteractiveConnectionV1[] {
    this.requireEnabled(); this.prune();
    return [...this.connections].reverse().filter(([, c]) => actorKey(c.actor) === actorKey(actor)).map(([id, c]) => this.publicConnection(id, c));
  }
  private requireCapacity(actor: InteractiveActor): void {
    if (this.connections.size >= 2000) throw new ServiceUnavailableException('Connection capacity reached; try later');
    if ([...this.connections.values()].filter(c => actorKey(c.actor) === actorKey(actor)).length >= 20) {
      throw new BadRequestException('This session already has 20 Azure connections; disconnect one before adding another');
    }
  }
  private publicConnection(id: string, c: Connection): AzureInteractiveConnectionV1 {
    return { id, metricAttemptId: c.metricAttemptId, tenantId: c.tenantId, expiresAt: new Date(c.expiresAt).toISOString(),
      canRenew: !!c.refreshToken, authorizationStatus: c.expiresAt > Date.now() && !!c.token ? 'active' : 'reauth-required', sessionExpiresAt: new Date(c.retainUntil).toISOString(),
      credentialVersion: c.credentialVersion, ...(c.directoryHistoryState?.saved !== undefined ? { directoryHistorySaved: c.directoryHistoryState.saved } : {}),
      subscriptions: c.subscriptions.map(s => ({ ...s })), tenants: c.tenants.map(t => ({ ...t })),
      ...(c.discovery ? { discovery: { ...c.discovery } } : {}), ...(c.name ? { name: c.name } : {}), ...(c.scope ? { scope: { ...c.scope } } : {}) };
  }
  reauthorize(actor: InteractiveActor, id: string): Promise<{ authorizeUrl: string; metricAttemptId: string }> {
    const c = this.connection(actor, id);
    return this.start(actor, id, c.tenantId, c.metricAttemptId, true);
  }
  /**
   * Server-only routing proof for a fresh Express setup. Credentials leave this store ONLY through
   * `handOverAzureAccess` below (owner decision TOKEN=REUSE, 2026-10-04), never through this method.
   */
  async automationContext(actor: InteractiveActor, id: string): Promise<{ tenantId: string; oid: string; name: string; scope: AzureInteractiveScopeV1 }> {
    const c = this.connection(actor, id);
    await this.ensureFresh(c);
    this.assertCurrent(actor, id, c);
    if (!c.name || !c.scope) throw new BadRequestException('Choose and save the connection name and Azure resource scope first');
    return { tenantId: c.tenantId, oid: c.oid, name: c.name, scope: { ...c.scope } };
  }
  /**
   * TOKEN=REUSE (owner, 2026-10-04): hand this connection's delegated Azure access to an Express setup for the SAME
   * application, directory and person, so the setup needs no second Microsoft sign-in. Returns null on any mismatch
   * (the caller then signs in as before) and never widens anything: the token is the ARM `user_impersonation` access
   * this person already granted to this same application. The connection keeps its own copy.
   */
  async handOverAzureAccess(actor: InteractiveActor, id: string, expected: { clientId: string; tenantId: string; oid: string })
    : Promise<{ accessToken: string; refreshToken?: string; expiresAt: Date } | null> {
    const c = this.connection(actor, id);
    if (this.config().clientId.toLowerCase() !== expected.clientId.toLowerCase()) return null;
    if (c.tenantId.toLowerCase() !== expected.tenantId.toLowerCase() || c.oid !== expected.oid) return null;
    await this.ensureFresh(c);
    this.assertCurrent(actor, id, c);
    // Without a refresh token the access must last long enough for approval, discovery and the grant (review N5);
    // otherwise the approval would be spent on a setup that cannot finish, so the caller signs in instead.
    if (!c.token || c.expiresAt <= Date.now() || (!c.refreshToken && c.expiresAt - Date.now() < HANDOVER_MIN_LIFETIME_MS)) return null;
    return { accessToken: c.token, ...(c.refreshToken ? { refreshToken: c.refreshToken } : {}), expiresAt: new Date(c.expiresAt) };
  }
  async renew(actor: InteractiveActor, id: string): Promise<AzureInteractiveConnectionV1> {
    const c = this.connection(actor, id);
    await this.ensureFresh(c, true);
    this.assertCurrent(actor, id, c);
    return this.publicConnection(id, c);
  }
  private clearCredential(c: Connection): void { c.token = ''; c.refreshToken = undefined; c.expiresAt = 0; c.credentialVersion++; }
  private reauth(): ForbiddenException { return new ForbiddenException({ code: 'azure-reauth-required', message: 'Microsoft authorization expired or was revoked; reconnect this account' }); }
  private async ensureFresh(c: Connection, force = false): Promise<void> {
    if (c.invalidated || c.retainUntil <= Date.now() || c.pending?.cancelled || (c.pending && c.pending.expiresAt <= Date.now())) throw this.reauth();
    const pending = this.renewals.get(c);
    if (pending) return pending;
    if (!force && c.expiresAt > Date.now() + RENEW_HEADROOM_MS) return;
    if (!c.refreshToken) {
      if (!force && c.expiresAt > Date.now() && c.token) return;
      throw this.reauth();
    }
    const version = c.credentialVersion;
    const task = (async () => {
      try {
        const next = await this.identity.refreshAzureToken({ tenantId: c.tenantId, clientId: this.config().clientId, refreshToken: c.refreshToken! });
        if (c.invalidated || c.retainUntil <= Date.now() || c.credentialVersion !== version || c.pending?.cancelled || (c.pending && c.pending.expiresAt <= Date.now())) throw this.reauth();
        c.token = next.accessToken;
        c.expiresAt = Math.min(Date.now() + next.expiresIn * 1000, c.retainUntil);
        if (next.refreshToken) c.refreshToken = next.refreshToken;
        c.credentialVersion++;
        this.persistObject(c);
      } catch (error) {
        if (error instanceof OidcError && error.code === 'oidc-provider-unavailable') {
          if (!force && c.expiresAt > Date.now() && c.token && !c.invalidated) return;
          throw new ServiceUnavailableException('Microsoft could not renew access right now; retry');
        }
        this.clearCredential(c);
        this.persistObject(c, 3); // the refusal must survive a restart too, so this save retries (review F1/N1)
        throw this.reauth();
      }
    })();
    this.renewals.set(c, task);
    try { await task; } finally { this.renewals.delete(c); }
  }
  /**
   * An explicit disconnect is not done until the stored copy is gone (review F2, 2026-10-04): otherwise the
   * connection would come back after the next restart. If the store cannot delete it, nothing changes and the caller
   * is told to try again.
   */
  async disconnectDurably(actor: InteractiveActor, id?: string): Promise<void> {
    const ids = id !== undefined ? [id] : [...this.connections].filter(([, c]) => actorKey(c.actor) === actorKey(actor)).map(([key]) => key);
    if (id !== undefined) this.connection(actor, id);
    if (this.store && ids.length) {
      try { await this.store.remove(ids); }
      catch { throw new ServiceUnavailableException('Could not disconnect right now; nothing was changed. Try again.'); }
    }
    this.disconnect(actor, id);
  }
  /** Memory-side disconnect: immediate and synchronous, so in-flight operations are cancelled in the same tick. */
  disconnect(actor: InteractiveActor, id?: string): void {
    if (id !== undefined) {
      this.connection(actor, id); this.removeConnection(id);
      for (const [state, p] of this.pending) if (p.fromConnection === id && actorKey(p.actor) === actorKey(actor)) { p.cancelled = true; this.pending.delete(state); }
      for (const p of this.inFlight) if (p.fromConnection === id && actorKey(p.actor) === actorKey(actor)) p.cancelled = true;
      return;
    }
    for (const [id, c] of this.connections) if (actorKey(c.actor) === actorKey(actor)) this.removeConnection(id);
    for (const [id, p] of this.pending) if (actorKey(p.actor) === actorKey(actor)) { p.cancelled = true; this.pending.delete(id); }
    for (const p of this.inFlight) if (actorKey(p.actor) === actorKey(actor)) p.cancelled = true;
    for (const [id, d] of this.discoveries) if (actorKey(d.pending.actor) === actorKey(actor)) { d.pending.cancelled = true; this.discoveries.delete(id); }
  }
  disconnectSession(actor: InteractiveActor): void { this.evictSession(actor.session); }
  private connection(actor: InteractiveActor, id: string): Connection {
    this.requireEnabled(); this.prune();
    const c = this.connections.get(id);
    if (!c || actorKey(c.actor) !== actorKey(actor)) throw new ForbiddenException({ code: 'azure-connection-unavailable', message: 'Reconnect Microsoft for this session and workspace' });
    return c;
  }
  private discovered(actor: InteractiveActor, id: string, subscription: string): Connection {
    const c = this.connection(actor, id);
    if (typeof subscription !== 'string' || !AZURE_GUID.test(subscription) || !c.subscriptions.some(s => s.id.toLowerCase() === subscription.toLowerCase())) throw new ForbiddenException('Subscription is outside this connection');
    return c;
  }
  private scoped(actor: InteractiveActor, id: string, subscription: string, resourceGroup?: string): Connection {
    const c = this.discovered(actor, id, subscription);
    if (c.scope && (c.scope.subscriptionId.toLowerCase() !== subscription.toLowerCase() ||
      (c.scope.resourceGroup && resourceGroup !== undefined && c.scope.resourceGroup.toLowerCase() !== resourceGroup.toLowerCase()))) {
      throw new ForbiddenException('Resource is outside the saved connection scope');
    }
    return c;
  }
  private assertCurrent(actor: InteractiveActor, id: string, c: Connection): void {
    if (this.connection(actor, id) !== c) throw new ConflictException('This connection changed; refresh before retrying');
  }
  async configure(actor: InteractiveActor, input: AzureInteractiveConfigureV1): Promise<AzureInteractiveConnectionV1> {
    if (typeof input.name !== 'string' || [...input.name].some(char => char.charCodeAt(0) < 32 || (char.charCodeAt(0) >= 127 && char.charCodeAt(0) <= 159)) || !input.name.trim() || input.name.trim().length > 80) {
      throw new BadRequestException('Enter a connection name of 1 to 80 characters without control characters');
    }
    const c = this.discovered(actor, input.connection, input.subscriptionId);
    await this.ensureFresh(c);
    if (input.resourceGroup !== undefined && (typeof input.resourceGroup !== 'string' || !RESOURCE_GROUP.test(input.resourceGroup))) throw new BadRequestException('Invalid resource group');
    let resourceGroup: string | undefined;
    if (input.resourceGroup !== undefined) {
      const groups = await this.listWithToken(c, `/subscriptions/${input.subscriptionId}/resourcegroups?api-version=2022-09-01`);
      resourceGroup = groups.find(g => typeof g.name === 'string' && g.name.toLowerCase() === input.resourceGroup!.toLowerCase())?.name as string | undefined;
      if (!resourceGroup) throw new ForbiddenException('Select a resource group returned by Azure');
    }
    // Renewal can begin while resource discovery awaits Azure. Drain the exact pending credential
    // operation, then check synchronously again; do not yield between the last check and replacement.
    while (this.renewals.has(c)) await this.renewals.get(c);
    this.assertCurrent(actor, input.connection, c);
    const scope = { subscriptionId: input.subscriptionId.toLowerCase(), ...(resourceGroup ? { resourceGroup } : {}) };
    const sameScope = c.scope?.subscriptionId.toLowerCase() === scope.subscriptionId &&
      c.scope?.resourceGroup?.toLowerCase() === resourceGroup?.toLowerCase();
    // Immutable replacement fences configure/configure, stale inventories and operations waiting on audit.
    const replacement: Connection = { ...c, name: input.name.trim(), scope, enrolled: sameScope ? c.enrolled : new Set() };
    this.connections.set(input.connection, replacement);
    this.persist(input.connection);
    c.invalidated = true; this.clearCredential(c);
    return this.publicConnection(input.connection, replacement);
  }
  /** Capture before external awaits; invoke immediately before enrollment or an Azure power write. */
  operationGuard(actor: InteractiveActor, id: string, resourceId: string): () => void {
    const m = VM_ID.exec(resourceId);
    if (!m) throw new BadRequestException('Invalid Azure VM identifier');
    const c = this.scoped(actor, id, m[1], m[2]);
    return () => this.assertCurrent(actor, id, c);
  }
  async listResources(actor: InteractiveActor, id: string, subscription: string, resourceGroup?: string): Promise<Record<string, unknown>[]> {
    if (resourceGroup !== undefined && !RESOURCE_GROUP.test(resourceGroup)) throw new BadRequestException('Invalid resource group');
    const c = this.scoped(actor, id, subscription, resourceGroup);
    resourceGroup ??= c.scope?.resourceGroup;
    const scope = `/subscriptions/${subscription}${resourceGroup ? `/resourceGroups/${resourceGroup}` : ''}`;
    const values = await this.listWithToken(c, `${scope}/providers/Microsoft.Compute/virtualMachines?api-version=2024-07-01`);
    if (values.some(vm => {
      const match = typeof vm.id === 'string' ? VM_ID.exec(vm.id) : null;
      return !match || match[1].toLowerCase() !== subscription.toLowerCase() || (resourceGroup && match[2].toLowerCase() !== resourceGroup.toLowerCase());
    })) throw new ServiceUnavailableException('Azure returned an invalid VM inventory');
    // The last page may arrive after logout, expiry, reconnect or directory replacement. It must not create proof.
    this.assertCurrent(actor, id, c);
    const completedAt = new Date();
    if (!this.metrics) throw new ServiceUnavailableException('Connection measurement is unavailable');
    await this.metrics.recordInteractiveInventory(actor, c.metricAttemptId, completedAt);
    this.assertCurrent(actor, id, c);
    return values;
  }
  async resourceGroups(actor: InteractiveActor, id: string, subscription: string): Promise<Array<{ name: string }>> {
    // Editing may choose any discovered subscription, even when the current saved scope is narrower.
    const c = this.discovered(actor, id, subscription);
    const groups = (await this.listWithToken(c, `/subscriptions/${subscription}/resourcegroups?api-version=2022-09-01`))
      .filter(x => typeof x.name === 'string').map(x => ({ name: x.name as string }));
    this.assertCurrent(actor, id, c);
    return groups;
  }
  enroll(actor: InteractiveActor, id: string, resourceId: string): void {
    this.operationGuard(actor, id, resourceId)();
    const c = this.connection(actor, id);
    if (c.enrolled.size >= 10000 && !c.enrolled.has(resourceId.toLowerCase())) throw new BadRequestException('Too many enrolled VMs; reconnect to clear this session');
    c.enrolled.add(resourceId.toLowerCase());
    this.persist(id);
  }
  enrolled(actor: InteractiveActor, id: string, resourceId: string): boolean {
    this.operationGuard(actor, id, resourceId)();
    return this.connection(actor, id).enrolled.has(resourceId.toLowerCase());
  }
  async vmRequest(actor: InteractiveActor, id: string, resourceId: string, action?: 'start' | 'deallocate'): Promise<ArmResponse> {
    const m = VM_ID.exec(resourceId);
    if (!m) throw new BadRequestException('Invalid Azure VM identifier');
    const c = this.scoped(actor, id, m[1], m[2]);
    const response = await this.request(c, `${resourceId}${action ? `/${action}` : ''}?api-version=2024-07-01${action ? '' : '&$expand=instanceView'}`, action ? 'POST' : 'GET');
    // Authorization was checked before dispatch. Once Azure confirms a write, retain its receipt even if
    // the connection was subsequently changed/disconnected; dropping it would encourage duplicate retries
    // and prevent the VM service from recording the accepted operation. Read results still require ownership.
    if (!action) this.assertCurrent(actor, id, c);
    return response;
  }
  private async listWithToken(c: Connection, path: string): Promise<Record<string, unknown>[]> {
    const values: Record<string, unknown>[] = [];
    const allowedPath = new URL(path, ARM_ORIGIN).pathname.toLowerCase();
    for (let page = 0; page < 100; page++) {
      const r = await this.request(c, path, 'GET');
      if (!Array.isArray(r.body.value)) throw new ServiceUnavailableException('Azure returned an invalid resource list');
      for (const v of r.body.value) {
        if (!v || typeof v !== 'object' || Array.isArray(v)) throw new ServiceUnavailableException('Azure returned an invalid resource list');
        values.push(v as Record<string, unknown>);
      }
      if (values.length > 10000) throw new BadRequestException('Too many resources; choose a narrower scope');
      if (r.body.nextLink === undefined || r.body.nextLink === null || r.body.nextLink === '') return values;
      if (typeof r.body.nextLink !== 'string') throw new ServiceUnavailableException('Azure returned an invalid page link');
      const next = new URL(r.body.nextLink, ARM_ORIGIN);
      if (next.origin !== ARM_ORIGIN || next.pathname.toLowerCase() !== allowedPath || next.username || next.password || next.hash) throw new ServiceUnavailableException('Azure returned an unsafe page link');
      path = next.pathname + next.search;
    }
    throw new ServiceUnavailableException('Azure pagination limit reached');
  }
  private async request(c: Connection, path: string, method: 'GET' | 'POST'): Promise<ArmResponse> {
    if (!this.enabled()) throw this.reauth();
    const u = new URL(path, ARM_ORIGIN);
    if (u.origin !== ARM_ORIGIN || u.username || u.password || u.hash) throw new BadRequestException('Invalid Azure request target');
    await this.ensureFresh(c);
    if (c.invalidated || c.retainUntil <= Date.now() || c.expiresAt <= Date.now() || !c.token || c.pending?.cancelled || (c.pending && c.pending.expiresAt <= Date.now())) throw this.reauth();
    const version = c.credentialVersion;
    let response: Response;
    try { response = await armFetch(u.href, c.token, { method, signal: AbortSignal.timeout(30_000) }); }
    catch { throw new ServiceUnavailableException(method === 'POST' ? 'Azure did not confirm the operation; refresh the VM before retrying' : 'Azure did not respond; try again'); }
    if (response.status === 401) {
      if (c.credentialVersion !== version) throw new ConflictException('Azure authorization changed while this request was pending; refresh before retrying');
      this.clearCredential(c); this.persistObject(c, 3); throw this.reauth(); // never replay a power POST; the refusal survives a restart (F1/N1)
    }
    if (response.status === 403) throw new ForbiddenException({ code: 'azure-forbidden', message: 'Your Microsoft account does not have permission for this Azure operation' });
    if (response.status === 404) throw new NotFoundException('Azure resource no longer exists or is not visible');
    if (!response.ok) throw new ServiceUnavailableException('Azure could not complete the request; refresh before retrying');
    if (method === 'POST') {
      // A power receipt exposes only status, never provider-controlled or resource data after disconnection.
      // Its optional response body cannot turn an already-confirmed Azure write into an apparent failure.
      void response.body?.cancel().catch(() => undefined);
      return { status: response.status, body: {} };
    }
    try {
      const raw = await response.text();
      if (raw.length > 5_000_000) throw new Error();
      const body: unknown = raw ? JSON.parse(raw) : {};
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error();
      return { status: response.status, body: body as Record<string, unknown> };
    } catch { throw new ServiceUnavailableException('Azure returned an invalid response; refresh before retrying'); }
  }
}
