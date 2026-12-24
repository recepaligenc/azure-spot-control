import type { INestApplication } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { AuthService } from '../src/auth/auth.service';
import { MongoService } from '../src/mongo/mongo.service';
import { UserStore } from '../src/users/user-store.service';
import { OrgStore } from '../src/org/org-store';
import type { OrgContext } from '../src/org/org.service';
import { AzureComputeService } from '../src/azure/azure-compute.service';
import { AzureDiskService, DiskTagPollPendingError } from '../src/azure/azure-disk.service';
import { AzureNetworkService } from '../src/azure/azure-network.service';
import { ClaimRefusedBeforeWriteError, SafeAzureError } from '../src/azure/azure-error';
import { OwnershipWriteAnswerError, assertLedgerToken, touchesOwnershipKey } from '../src/azure/ownership-write-token';
import { LedgerSendRefusedError, tagIntent, type IntentTicket, type LedgerToken, type WriteAnswer } from '../src/org/ownership/ownership-ledger';
import { MANAGED_BY_VALUE, TAG } from '../src/azure/vm-tags';
import { claimedByOrg, isBlankTagValue, tagValues } from '../src/azure/spot-org-gate';
import { RecoveryRefusedBeforeWriteError, recheckBeforeWrite, type RecoveryExpect } from '../src/org/ownership/recovery-proof';
import { assertMongoIfRequired } from './mongo-guard';
import { seedUser } from './seed-user';

/**
 * Shared bootstrap for the ownership-operation e2e suites (design/MULTI-TENANT-DESIGN.md §13, build step 4).
 *
 * REAL: the whole Nest app, Mongo (a replica set, transactions), the registry, the ledger, the fenced steps, billing
 * admissions, the audit log, HTTP + sessions + CSRF + RBAC. FAKE: the three Azure services (`FakeAzure`), which keep a
 * map of VMs and their tags and speak the SAME ledger protocol the real ones do (intent → deadline check → hand-off →
 * classified answer → verify), with the answer of each write scripted per test. Nothing here reaches Azure.
 */
export const PW = 'Sup3r-Secret-Pw!';
export const SUB = '11111111-2222-3333-4444-555555555555';
export const RG = 'rg';
export const armId = (name: string, sub = SUB) => `/subscriptions/${sub}/resourceGroups/${RG}/providers/Microsoft.Compute/virtualMachines/${name}`;

/** A process that died: an error no ledger step knows about (a crash is not an answer). */
export class CrashError extends Error { constructor(m = 'process died') { super(m); this.name = 'CrashError'; } }

export type WriteStep = 'landed' | 'landed-crash' | 'rejected' | 'throttled' | 'unknown' | 'silent-landed' | 'pending-poller';

export interface FakeVm { id: string; name: string; tags: Record<string, string>; priority: 'spot' | 'regular'; instanceId: string; exists: boolean }

/** Scriptable Azure. One queue per write kind; an empty queue means `landed`. */
export class FakeAzure {
  vms = new Map<string, FakeVm>();
  queue: Record<'claim' | 'remove' | 'disk' | 'ip', WriteStep[]> = { claim: [], remove: [], disk: [], ip: [] };
  sends = { claim: 0, remove: 0, disk: 0, ip: 0 };
  diskIds: string[] = [];
  /** Disks whose claim tags have landed: the real service skips a disk that already carries the claim (a fresh read), so a re-run does not re-send. */
  diskTagged = new Set<string>();
  /** Account state: reads and writes fail with this status while set (a revoked or deleted credential). */
  revokedStatus: number | null = null;
  /** Called inside a write between the recorded intent and the deadline check — a test stalls an attempt here. */
  afterIntent: ((t: IntentTicket) => Promise<void>) | null = null;
  /** Called at the very start of a claim, BEFORE its intent — a slow bearer fetch. */
  beforeClaim: (() => Promise<void>) | null = null;
  beforeDisk: (() => Promise<void>) | null = null;
  /** Called inside a write right BEFORE its intent is recorded (after the fresh read): a test holds an attempt here. */
  beforeIntent: (() => Promise<void>) | null = null;
  resumeAnswer: WriteAnswer | 'pending' = { state: 'landed' };
  resumed: Array<{ rg: string; name: string; poller: string }> = [];

  addVm(name: string, over: Partial<FakeVm> = {}, sub = SUB): FakeVm {
    const id = armId(name, sub);
    const vm: FakeVm = { id, name, tags: {}, priority: 'spot', instanceId: `inst-${name}`, exists: true, ...over };
    this.vms.set(id.toLowerCase(), vm);
    return vm;
  }
  vm(name: string, sub = SUB): FakeVm { return this.vms.get(armId(name, sub).toLowerCase())!; }
  private find(rg: string, name: string, sub?: string): FakeVm | undefined {
    for (const v of this.vms.values()) if (v.name === name && (!sub || v.id.toLowerCase().includes(`/subscriptions/${sub.toLowerCase()}/`)) && v.exists) return v;
    return undefined;
  }
  private guardAccount(): void {
    if (this.revokedStatus !== null) throw Object.assign(new Error('AuthorizationFailed'), { statusCode: this.revokedStatus });
  }
  private next(kind: keyof FakeAzure['queue']): WriteStep { return this.queue[kind].shift() ?? 'landed'; }

  /** One ledgered write, exactly the protocol of the real services' writers. */
  private async write(token: LedgerToken, kind: 'vm-tags-merge' | 'vm-tags-delete' | 'disk-tags' | 'ip-tags', resourceId: string, intentTags: Record<string, string>,
    counter: keyof FakeAzure['sends'], step: WriteStep, apply: () => void, verifyEvidence: Record<string, unknown>): Promise<void> {
    if (this.beforeIntent) await this.beforeIntent();
    const ticket = await token.recordIntent({ kind, resourceId: resourceId.toLowerCase(), intent: tagIntent(kind === 'vm-tags-delete' ? 'Delete' : 'Merge', intentTags) });
    if (this.afterIntent) await this.afterIntent(ticket);
    if (!ticket.mayIssue()) { await ticket.recordUnsent(); throw new LedgerSendRefusedError(ticket); }
    ticket.handOff();
    this.sends[counter]++;
    const refuse = async (answer: WriteAnswer, msg: string): Promise<never> => {
      await ticket.recordAnswer(answer);
      await ticket.issuedAtRecorded();
      throw new OwnershipWriteAnswerError(msg, answer, ticket.seq);
    };
    switch (step) {
      case 'landed':
      case 'landed-crash':
        apply();
        await ticket.recordAnswer({ state: 'landed', status: 200 });
        await ticket.issuedAtRecorded();
        if (step === 'landed-crash') throw new CrashError(); // died after the answer, before the verification
        await ticket.recordVerified(verifyEvidence);
        return;
      case 'rejected': return refuse({ state: 'rejected', status: 403 }, 'forbidden');
      case 'throttled': return refuse({ state: 'rejected', status: 429, throttled: true }, 'throttled');
      case 'unknown': return refuse({ state: 'unknown', reason: 'timeout' }, 'no answer');
      case 'silent-landed': apply(); return refuse({ state: 'unknown', reason: 'timeout' }, 'no answer');
      case 'pending-poller':
        await ticket.recordAccepted(`poller:${ticket.seq}`);
        apply(); // the request is running at Azure and WILL land
        throw new DiskTagPollPendingError(resourceId.split('/').pop() ?? 'disk');
    }
  }

  compute = {
    checkSession: async () => ({ ok: this.revokedStatus === null }),
    listUnmanagedVms: async () => {
      this.guardAccount();
      return [...this.vms.values()].filter((v) => v.exists && tagValues(v.tags, TAG.managedBy).every(isBlankTagValue) && tagValues(v.tags, TAG.spotOrg).every(isBlankTagValue))
        .map((v) => ({ azureId: v.id, name: v.name, resourceGroup: RG, region: 'eastus', size: 'Standard_F4s_v2', priority: v.priority === 'spot' ? 'Spot' : 'Regular', isSpot: v.priority === 'spot', powerState: 'running' }));
    },
    getManagedVm: async (_a: unknown, rg: string, name: string) => {
      this.guardAccount();
      const v = this.find(rg, name);
      if (!v || tagValues(v.tags, TAG.managedBy).every(isBlankTagValue)) return null;
      return { azureId: v.id, name: v.name, tags: { ...v.tags }, priority: v.priority, powerState: 'running' };
    },
    getVmIdentityTags: async (_a: unknown, rg: string, name: string) => {
      this.guardAccount();
      const v = this.find(rg, name);
      return v ? { azureId: v.id, name: v.name, tags: { ...v.tags }, instanceId: v.instanceId, priority: v.priority === 'spot' ? 'spot' as const : 'ondemand' as const } : null;
    },
    getPrimaryNicId: async () => '/subscriptions/x/resourceGroups/rg/providers/Microsoft.Network/networkInterfaces/nic-1',
    claimUnmanagedVm: async (_a: unknown, rg: string, name: string, claimTags: Record<string, string>, token: LedgerToken) => {
      assertLedgerToken(token, 'claimUnmanagedVm');
      if (this.beforeClaim) await this.beforeClaim();
      this.guardAccount();
      const vm = this.find(rg, name);
      if (!vm) throw new SafeAzureError('VM not found');
      if (tagValues(vm.tags, TAG.managedBy).length) throw new ClaimRefusedBeforeWriteError('VM is already managed — adoption refused (it was claimed concurrently)');
      if (vm.priority !== 'spot') throw new ClaimRefusedBeforeWriteError('spot-only — a non-spot VM cannot be adopted');
      await this.write(token, 'vm-tags-merge', vm.id, claimTags, 'claim', this.next('claim'), () => Object.assign(vm.tags, claimTags), { rule: 'claimedByOrg', claimedByUs: true, tagNames: Object.keys(claimTags) });
      if (!claimedByOrg(vm.tags, claimTags[TAG.spotOrg])) throw new SafeAzureError('VM changed during adoption (concurrent claim) — adoption refused');
    },
    /**
     * Tag-drift recovery (design §14): the SECOND check of the proof runs on the read taken here (the REAL pure
     * `recheckBeforeWrite`, so the fake cannot be more lenient than the production service), then the same ledgered
     * Merge as a claim — through the `claim` queue and counter, because it is a VM tag merge. `beforeClaim` runs first.
     */
    recoverOwnershipTags: async (_a: unknown, rg: string, name: string, patch: Record<string, string>, token: LedgerToken, expect: RecoveryExpect) => {
      assertLedgerToken(token, 'recoverOwnershipTags');
      if (this.beforeClaim) await this.beforeClaim();
      this.guardAccount();
      const vm = this.find(rg, name);
      if (!vm) throw new SafeAzureError('VM not found');
      const refusal = recheckBeforeWrite({ azureId: vm.id, name: vm.name, instanceId: vm.instanceId, priority: vm.priority === 'spot' ? 'spot' : 'ondemand', tags: { ...vm.tags } }, expect);
      if (refusal) throw new RecoveryRefusedBeforeWriteError(refusal);
      await this.write(token, 'vm-tags-merge', vm.id, patch, 'claim', this.next('claim'), () => Object.assign(vm.tags, patch), { rule: 'claimedByOrg', claimedByUs: true, tagNames: Object.keys(patch) });
      if (!claimedByOrg(vm.tags, expect.nonce)) throw new SafeAzureError('VM changed during recovery (the ownership tags do not read back as ours) — recovery not confirmed');
    },
    removeTags: async (_a: unknown, rg: string, name: string, keys: string[], token?: LedgerToken) => {
      if (touchesOwnershipKey(keys)) assertLedgerToken(token, 'removeTags');
      this.guardAccount();
      const vm = this.find(rg, name);
      if (!vm) throw new SafeAzureError('VM not found');
      const wanted = new Set(keys.map((k) => k.toLowerCase()));
      const toDelete = Object.fromEntries(Object.entries(vm.tags).filter(([k]) => wanted.has(k.toLowerCase())));
      if (Object.keys(toDelete).length === 0) return;
      await this.write(token!, 'vm-tags-delete', vm.id, toDelete, 'remove', this.next('remove'), () => { for (const k of Object.keys(toDelete)) delete vm.tags[k]; }, { rule: 'removed', removedTagNames: Object.keys(toDelete) });
    },
  };

  disk = {
    stampOrgOnVmDisks: async (_a: unknown, _rg: string, vmName: string, nonce: string, _scope: unknown, token: LedgerToken) => {
      assertLedgerToken(token, 'stampOrgOnVmDisks');
      if (this.beforeDisk) await this.beforeDisk();
      for (const diskId of this.diskIds) {
        if (this.diskTagged.has(diskId)) continue;
        const tags = { [TAG.managedBy]: MANAGED_BY_VALUE, [TAG.spotOrg]: nonce };
        await this.write(token, 'disk-tags', diskId, tags, 'disk', this.next('disk'), () => { this.diskTagged.add(diskId); }, { rule: 'carriesOrgClaim', claimedByUs: true, tagNames: Object.keys(tags) });
      }
      void vmName;
    },
    resumeDiskTagPoller: async (_a: unknown, rg: string, name: string, poller: string): Promise<WriteAnswer> => {
      this.resumed.push({ rg, name, poller });
      if (this.resumeAnswer === 'pending') throw new DiskTagPollPendingError(name);
      return this.resumeAnswer;
    },
  };

  network = {
    stampOrgOnPublicIp: async () => { this.sends.ip += 0; },
  };
}

export interface Booted {
  app: INestApplication;
  moduleRef: TestingModule;
  mongo: MongoService;
  mongoOn: boolean;
  azure: FakeAzure;
  store: OrgStore;
}

/** A peer/restarted app may reuse durable data and a controlled cloud, without resetting either. */
export async function boot(options: { azure?: FakeAzure; resetDatabase?: boolean } = {}): Promise<Booted> {
  const azure = options.azure ?? new FakeAzure();
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(AzureComputeService).useValue(azure.compute)
    .overrideProvider(AzureDiskService).useValue(azure.disk)
    .overrideProvider(AzureNetworkService).useValue(azure.network)
    .compile();
  const app = moduleRef.createNestApplication();
  configureApp(app);
  await app.init();
  const mongo = app.get(MongoService);
  const mongoOn = mongo.isConnected();
  assertMongoIfRequired(mongoOn); // required-but-disconnected ⇒ fail LOUDLY, never silent-skip to a false green
  if (mongoOn && options.resetDatabase !== false) {
    await mongo.tenantDbForOrgStore().dropDatabase();
    await mongo.reconcileRegistryIndexes();
  }
  return { app, moduleRef, mongo, mongoOn, azure, store: app.get(OrgStore) };
}

export async function shutdown(b: Booted): Promise<void> {
  if (b.mongoOn) await b.mongo.tenantDbForOrgStore().dropDatabase();
  await b.app?.close();
}

export async function seedUsers(app: INestApplication, names: string[], role = 'operator'): Promise<void> {
  const hash = await AuthService.hash(PW);
  for (const n of names) await seedUser(app, n, hash, role);
}

export async function login(app: INestApplication, username: string) {
  const agent = request.agent(app.getHttpServer());
  const csrf = (await agent.get('/api/auth/csrf').expect(200)).body.csrfToken as string;
  await agent.post('/api/auth/login').set('x-csrf-token', csrf).send({ username, password: PW }).expect(200);
  return { agent, csrf };
}

export interface Actor {
  agent: ReturnType<typeof request.agent>;
  csrf: string;
  userId: string;
  orgId: string;
  username: string;
  ctx: OrgContext;
  accountId: string;
  nonce: string;
}

const ACCOUNT = (sub: string) => ({ name: 'azure-1', subscriptionId: sub, azureTenantId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', clientId: '99999999-8888-7777-6666-555555555555', clientSecret: 'sek', secretExpiresAt: '2030-01-01T00:00:00.000Z' });

/** Log in, create a fresh org the user administers, and register one account on `sub`. */
export async function adminOfNewOrg(app: INestApplication, username: string, orgName: string, sub = SUB): Promise<Actor> {
  const { agent, csrf } = await login(app, username);
  const orgId = (await agent.post('/api/orgs').set('x-csrf-token', csrf).send({ name: orgName }).expect(201)).body.orgId as string;
  const userId = (await app.get(UserStore).findByUsername(username))!._id;
  const ctx: OrgContext = { userId, orgId, role: 'org-admin', subtreeIds: [orgId] };
  const accountId = (await agent.post('/api/mt/accounts').set('x-csrf-token', csrf).send(ACCOUNT(sub)).expect(201)).body.id as string;
  const acct = await app.get(OrgStore).for(orgId).collection('accounts').findOne({ _id: accountId } as never) as unknown as { spOrgNonce: string };
  return { agent, csrf, userId, orgId, username, ctx, accountId, nonce: acct.spOrgNonce };
}

/** Add an existing user to the organization of `of` with a role, and log them in with that organization active. */
export async function memberOf(app: INestApplication, of: Actor, username: string, role: string): Promise<Actor> {
  const user = (await app.get(UserStore).findByUsername(username))!;
  await app.get(MongoService).registryCollection('memberships').insertOne({ _id: `m-${username}-${of.orgId}`, userId: user._id, orgId: of.orgId, role, createdAt: new Date() } as never);
  const { agent, csrf } = await login(app, username);
  await agent.post('/api/orgs/active').set('x-csrf-token', csrf).send({ orgId: of.orgId }).expect(200);
  return { agent, csrf, userId: user._id, orgId: of.orgId, username, ctx: { userId: user._id, orgId: of.orgId, role, subtreeIds: [of.orgId] }, accountId: of.accountId, nonce: of.nonce };
}

/** Insert a box row into the org's mirror, as the worker would have. */
export async function seedBox(b: Booted, actor: Actor, name: string, over: Record<string, unknown> = {}): Promise<{ _id: string; azureId: string }> {
  await b.store.ensureProvisioned(actor.orgId);
  const _id = (over._id as string | undefined) ?? `v${name}`;
  const doc = {
    _id, orgId: actor.orgId, accountId: actor.accountId, azureId: armId(name), name, resourceGroup: RG, region: 'eastus', size: 'Standard_F4s_v2',
    priority: 'spot', maxPrice: -1, powerState: 'running', desiredState: 'running', project: null, tagsJson: {}, lastSeenAt: new Date(), vmId: `inst-${name}`, ...over,
  };
  await b.store.for(actor.orgId).collection('vms').insertOne(doc as never);
  return { _id, azureId: doc.azureId as string };
}

/** The registry document, raw. */
export const claimDoc = (b: Booted, azureId: string) => b.mongo.registryCollection('vm_claims').findOne({ _id: azureId.toLowerCase() } as never) as Promise<Record<string, any> | null>; // eslint-disable-line @typescript-eslint/no-explicit-any
export const auditRows = (b: Booted, orgId: string, filter: Record<string, unknown> = {}) => b.store.for(orgId).collection('audit').find(filter as never).toArray() as Promise<Array<Record<string, any>>>; // eslint-disable-line @typescript-eslint/no-explicit-any
