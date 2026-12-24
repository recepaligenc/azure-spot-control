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
import { BoxStorageReader, KeptDiskReader, type KeptDiskFacts } from '../src/org/mt-box-templates/box-storage.reader';
import type { StorageRead } from '../src/org/mt-box-templates/build-settings';
import { MtBoxTemplatesModule } from '../src/org/mt-box-templates/mt-box-templates.module';
import { assertMongoIfRequired } from './mongo-guard';
import { seedUser } from './seed-user';

/**
 * Shared bootstrap for the box-template e2e suites. `MtBoxTemplatesModule` is NOT imported by `AppModule` yet (T4 wires
 * it), so the suites mount it beside the real app. The two Azure ports are replaced by scriptable fakes: nothing here
 * touches Azure.
 */
export const PW = 'Sup3r-Secret-Pw!';

/** A scriptable storage reader: what the "Azure reads" of a box return, or throw. */
export class FakeStorage extends BoxStorageReader {
  next: StorageRead | Error = { kind: 'mock' };
  reads = 0;
  async read(): Promise<StorageRead> {
    this.reads += 1;
    if (this.next instanceof Error) throw this.next;
    return this.next;
  }
}

export class FakeKept extends KeptDiskReader {
  next: KeptDiskFacts = { state: 'gone' };
  async read(): Promise<KeptDiskFacts> {
    return this.next;
  }
}

export interface Booted {
  app: INestApplication;
  moduleRef: TestingModule;
  mongo: MongoService;
  mongoOn: boolean;
  storage: FakeStorage;
  kept: FakeKept;
  store: OrgStore;
}

export async function boot(): Promise<Booted> {
  const storage = new FakeStorage();
  const kept = new FakeKept();
  const moduleRef = await Test.createTestingModule({ imports: [AppModule, MtBoxTemplatesModule] })
    .overrideProvider(BoxStorageReader).useValue(storage)
    .overrideProvider(KeptDiskReader).useValue(kept)
    .compile();
  const app = moduleRef.createNestApplication();
  configureApp(app);
  await app.init();
  const mongo = app.get(MongoService);
  const mongoOn = mongo.isConnected();
  assertMongoIfRequired(mongoOn); // required-but-disconnected ⇒ fail LOUDLY, never silent-skip to a false green
  if (mongoOn) {
    await mongo.tenantDbForOrgStore().dropDatabase();
    await mongo.reconcileRegistryIndexes();
  }
  return { app, moduleRef, mongo, mongoOn, storage, kept, store: app.get(OrgStore) };
}

export async function shutdown(b: Booted): Promise<void> {
  if (b.mongoOn) await b.mongo.tenantDbForOrgStore().dropDatabase();
  await b.app?.close();
}

export async function seedUsers(app: INestApplication, names: string[]): Promise<void> {
  const hash = await AuthService.hash(PW);
  for (const n of names) await seedUser(app, n, hash, 'operator');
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
}

/** Log in and create a fresh org the user administers. */
export async function adminOfNewOrg(app: INestApplication, username: string, orgName: string): Promise<Actor> {
  const { agent, csrf } = await login(app, username);
  const orgId = (await agent.post('/api/orgs').set('x-csrf-token', csrf).send({ name: orgName }).expect(201)).body.orgId as string;
  const userId = (await app.get(UserStore).findByUsername(username))!._id;
  return { agent, csrf, userId, orgId, username, ctx: { userId, orgId, role: 'org-admin', subtreeIds: [orgId] } };
}

/** Add an existing user to an org with a role, and log them in with that org active. */
export async function memberOf(app: INestApplication, orgId: string, username: string, role: string): Promise<Actor> {
  const user = (await app.get(UserStore).findByUsername(username))!;
  await app.get(MongoService).registryCollection('memberships').insertOne({ _id: `m-${username}-${orgId}`, userId: user._id, orgId, role, createdAt: new Date() } as never);
  const { agent, csrf } = await login(app, username);
  await agent.post('/api/orgs/active').set('x-csrf-token', csrf).send({ orgId }).expect((r) => { if (r.status >= 300) throw new Error(`select org: ${r.status}`); });
  return { agent, csrf, userId: user._id, orgId, username, ctx: { userId: user._id, orgId, role, subtreeIds: [orgId] } };
}

export const MOCK_ARM = (name: string) => `/subscriptions/mock/resourceGroups/spot-rg/providers/Microsoft.Compute/virtualMachines/${name}`;
export const REAL_ARM = (name: string) => `/subscriptions/11111111-1111-1111-1111-111111111111/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/${name}`;

/** Insert a box row straight into the org's `vms` collection (the mirror), as the create saga / worker would have. */
export async function seedBox(b: Booted, orgId: string, over: Record<string, unknown> = {}): Promise<Record<string, unknown> & { _id: string; azureId: string }> {
  await b.store.ensureProvisioned(orgId);
  const id = (over._id as string | undefined) ?? 'v' + Math.random().toString(16).slice(2, 14);
  const name = (over.name as string | undefined) ?? `box-${id}`;
  const doc = {
    _id: id, orgId, accountId: 'acc1', azureId: MOCK_ARM(name), name, resourceGroup: 'spot-rg', region: 'eastus', size: 'Standard_D2as_v5',
    priority: 'spot', maxPrice: -1, powerState: 'running', desiredState: 'running', project: null, tagsJson: {}, lastSeenAt: new Date(),
    osDiskGiB: 64, hasStaticIp: true, dataDiskGiB: 0, dataDiskSku: null, vmId: null, ...over,
  };
  await b.store.for(orgId).collection('vms').insertOne(doc as never);
  return doc as never;
}

export const count = (b: Booted, orgId: string, coll: 'box_templates' | 'kept_disk_holds' | 'create_tombstones' | 'audit' | 'vms') =>
  b.store.for(orgId).collection(coll).countDocuments({});
export const rows = (b: Booted, orgId: string, coll: 'box_templates' | 'kept_disk_holds' | 'create_tombstones' | 'audit' | 'vms', filter: Record<string, unknown> = {}) =>
  b.store.for(orgId).collection(coll).find(filter as never).toArray();
