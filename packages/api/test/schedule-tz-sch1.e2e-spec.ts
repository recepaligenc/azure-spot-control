import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { DateTime } from 'luxon';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { seedUser } from './seed-user';
import { assertMongoIfRequired } from './mongo-guard';
import { MongoService } from '../src/mongo/mongo.service';
import { AuthService } from '../src/auth/auth.service';
import { MtVmsService } from '../src/org/mt-vms/mt-vms.service';
import { VMOPS_SEAMS } from '../src/org/mt-vms/mt-vmops.service';
import { MongoVmsRepo } from '../src/org/repos/vms.repo';
import { AzureComputeService } from '../src/azure/azure-compute.service';
import { AzureNetworkService } from '../src/azure/azure-network.service';
import { AzureDiskService } from '../src/azure/azure-disk.service';
import { AzureDeleteOps } from '../src/azure/azure-delete-ops.service';
import { MtActivatorService } from '../src/mt-activator/mt-activator.service';
import { VM_SKU_INVENTORY } from '../src/pricing/vm-sku-inventory';
import { AZURE_REGIONS } from '../src/pricing/azure-regions';
import { nextScheduleClose } from '../src/reconcile-shared/schedule-time';
import { deploymentScheduleTz } from '../src/reconcile-shared/schedule-tz';
import { parseSchedule, TAG } from '../src/azure/vm-tags';
import type { OrgContext } from '../src/org/org.service';

/**
 * SCH-1 (PLAN.md): the per-box schedule time zone through the REAL HTTP entry point and a REAL Mongo — create/edit
 * with `scheduleTz`, the org default, the cross-org boundary, manual-override precedence and the DST transition.
 *
 * WHAT IS REAL: the Nest app (guards, DTO pipe, services, repos), Mongo, the provisioner's tag building and the
 * schedule/plan read paths. WHAT IS FAKED, and why it is safe: EVERY provider that can reach Azure on the create path
 * is overridden with an in-memory fake or stub, so no call can leave this machine BY CONSTRUCTION, not by accident:
 *   - AzureComputeService, AzureNetworkService, AzureDiskService, AzureDeleteOps  (the SDK-facing services; recording fakes)
 *   - VMOPS_SEAMS                                                                  (the provider seam factory; recording fake)
 *   - VM_SKU_INVENTORY  (the live Resource SKUs read behind the size catalog; stub returns [] so the catalog falls back
 *                        to its static list, which holds Standard_D2as_v5 — no ComputeManagementClient is ever built)
 *   - AZURE_REGIONS     (the live `locations` read behind the region catalog; stub returns [])
 * `beforeAll` asserts every one of those overrides is the object the app actually resolves, and that the two live-create
 * env flags are UNSET before the suite starts, and it fails loudly otherwise. The create flow needs the "live" branch of
 * the provisioner to build the Azure TAGS at all (the mock branch writes none), so IDLEZERO_ALLOW_LIVE_CREATE /
 * ALLOW_LIVE_VM_CREATE are set ONLY around the create request, against the fake compute service — never against Azure —
 * and the prior (unset) values are restored in `afterAll`.
 *
 * TIME: the harness cannot inject a clock, so the few requests whose answer depends on "now" run inside
 * `atFrozen(...)`, which fakes ONLY `Date` (every timer / microtask / hrtime stays real, so Mongo and HTTP keep
 * working). The instants are chosen so a wrong zone gives a visibly different answer.
 *
 * WHAT STAYS UNASSERTED: the live ARM tag write (ALLOW_LIVE_TAG_WRITES gate — the fake seam stands in for it) and
 * the reconcile worker's own tick (the plan endpoint is its dry-run, not the worker).
 */
const PW = 'Sup3r-Secret-Pw!';
const USERS = { ada: { username: 'sch1-ada', password: PW }, bo: { username: 'sch1-bo', password: PW } };
const SUB = '11111111-2222-3333-4444-555555555555';
const RG = 'rg-sch1';
const ACCOUNT = { name: 'azure-1', subscriptionId: SUB, azureTenantId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', clientId: '99999999-8888-7777-6666-555555555555', clientSecret: 'sek', secretExpiresAt: '2030-01-01T00:00:00.000Z', scopeRg: RG };
const ED_KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIB3BJ2mZ4pYQZ7f8Q2n9X1o5T6u7v8w9x0y1z2A3b4C5 dev@laptop';
const WEEKDAYS = [1, 2, 3, 4, 5];
const ALL_DAYS = [1, 2, 3, 4, 5, 6, 7];

type Tags = Record<string, string>;
interface Sess { agent: ReturnType<typeof request.agent>; csrf: string; orgId: string; accountId: string; user: string; password: string }
type Client = Pick<Sess, 'agent' | 'csrf'>;

describe('SCH-1 schedule time zone (e2e, real Mongo, faked Azure seams)', () => {
  let app: INestApplication;
  let mongoOn = false;

  // ---- the fakes (recorded, never networked) ----
  const liveTags = new Map<string, Tags>(); // azureId -> the tags the fake "Azure" holds for that box
  const createdTags: Tags[] = [];
  const compute = {
    vmExists: jest.fn(async () => false),
    createSpotVm: jest.fn(async (_ref: unknown, p: { name: string; tags: Tags }) => {
      const id = `/subscriptions/${SUB}/resourceGroups/${RG}/providers/Microsoft.Compute/virtualMachines/${p.name}`;
      liveTags.set(id, { ...p.tags });
      createdTags.push({ ...p.tags });
      return { id, vmId: `guid-${p.name}`, osDiskId: `${id}-osdisk` };
    }),
    deleteVm: jest.fn(),
  };
  const network = {
    ensureVnetSubnet: jest.fn(async () => 'subnet-id'),
    createNsgWithSshRule: jest.fn(async () => 'nsg-id'),
    createNic: jest.fn(async () => undefined),
    attachPublicIp: jest.fn(async () => ({ created: true })),
  };
  const disks = { attachDisk: jest.fn(), attachExistingDisk: jest.fn() };
  const identityReads = {
    readVm: jest.fn(async (_ref: unknown, id: string) => ({ vmId: `guid-${id.split('/').pop()}`, osDisk: { id: `${id}-osdisk` } })),
    readResource: jest.fn(async (_ref: unknown, _kind: string, id: string) => ({ instanceId: 'disk-guid', attachedTo: id.replace(/-osdisk$/, '') })),
  };
  const power = {
    getManagedBox: jest.fn(async (_ref: unknown, loc: { resourceId: string }) => ({
      resourceId: loc.resourceId, powerState: 'deallocated', priority: 'spot', rootDeviceType: 'managed-disk', tags: liveTags.get(loc.resourceId) ?? {},
    })),
    setScheduleTag: jest.fn(async () => undefined),
    casOverrideTag: jest.fn(async () => ({ written: true })),
    start: jest.fn(async () => undefined),
    stop: jest.fn(async () => undefined),
  };
  const seams = { forContext: () => ({ power }) };
  // inert catalog ports: an empty live list makes each catalog fall back to its STATIC list (no Azure client is built)
  const skuInventory = { listVmSizes: jest.fn(async () => []) };
  const regions = { listRegions: jest.fn(async () => []) };
  const LIVE_CREATE_FLAGS = ['IDLEZERO_ALLOW_LIVE_CREATE', 'ALLOW_LIVE_VM_CREATE'] as const;
  const priorFlags: Record<string, string | undefined> = {};

  beforeAll(async () => {
    // The create path flips these two flags on for one request each. They must start UNSET, or "set only around the
    // create" is not true and a shell that exports them would change what the suite does.
    for (const k of LIVE_CREATE_FLAGS) {
      priorFlags[k] = process.env[k];
      if (priorFlags[k] !== undefined) throw new Error(`${k} is exported in this shell (${JSON.stringify(priorFlags[k])}); unset it before running this suite — it must be set only around the faked create request`);
    }
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(AzureComputeService).useValue(compute)
      .overrideProvider(AzureNetworkService).useValue(network)
      .overrideProvider(AzureDiskService).useValue(disks)
      .overrideProvider(AzureDeleteOps).useValue(identityReads)
      .overrideProvider(VMOPS_SEAMS).useValue(seams)
      .overrideProvider(VM_SKU_INVENTORY).useValue(skuInventory)
      .overrideProvider(AZURE_REGIONS).useValue(regions)
      .compile();
    app = moduleRef.createNestApplication();
    // Every Azure-reaching provider must resolve to the fake/stub BEFORE the app starts or any flag is set; an override
    // that silently stopped applying (a provider token changed, a second registration) would otherwise reach Azure.
    const mustBe = (what: string, actual: unknown, expected: unknown) => {
      if (actual !== expected) throw new Error(`${what} does not resolve to the test fake — refusing to run: a real Azure client could be built`);
    };
    mustBe('AzureComputeService', app.get(AzureComputeService), compute);
    mustBe('AzureNetworkService', app.get(AzureNetworkService), network);
    mustBe('AzureDiskService', app.get(AzureDiskService), disks);
    mustBe('AzureDeleteOps', app.get(AzureDeleteOps), identityReads);
    mustBe('VMOPS_SEAMS', app.get(VMOPS_SEAMS), seams);
    mustBe('VM_SKU_INVENTORY', app.get(VM_SKU_INVENTORY), skuInventory);
    mustBe('AZURE_REGIONS', app.get(AZURE_REGIONS), regions);
    configureApp(app);
    await app.init();
    const mongo = app.get(MongoService);
    mongoOn = mongo.isConnected();
    assertMongoIfRequired(mongoOn); // required-but-disconnected => fail LOUDLY, never silent-skip to a false green
    if (mongoOn) { await mongo.tenantDbForOrgStore().dropDatabase(); await mongo.reconcileRegistryIndexes(); }
    const passwordHash = await AuthService.hash(PW);
    for (const u of Object.values(USERS)) await seedUser(app, u.username, passwordHash, 'operator');
  });
  afterAll(async () => {
    for (const k of LIVE_CREATE_FLAGS) {
      if (priorFlags[k] === undefined) delete process.env[k]; else process.env[k] = priorFlags[k];
    }
    if (mongoOn) await app.get(MongoService).tenantDbForOrgStore().dropDatabase();
    await app?.close();
  });
  afterEach(() => {
    jest.useRealTimers();
    delete process.env.IDLEZERO_ALLOW_LIVE_CREATE;
    delete process.env.ALLOW_LIVE_VM_CREATE;
  });

  // ---- helpers ----
  const server = () => app.getHttpServer();

  /**
   * Run `fn` with ONLY Date frozen at `iso` (timers/microtasks/hrtime stay real so Mongo + HTTP keep working).
   *
   * The session is created INSIDE the frozen window: the app's session guard rejects a session whose `createdAt` is in
   * the future (frozen date earlier than the real login) and the 2h idle store drops one that is older than the frozen
   * "now" (frozen date later than the real login), so a session made at real time answers 401 under a frozen clock.
   * A fresh login of the same user, switched to the same org, is the honest way to ask "what does this user see then".
   */
  async function atFrozen<T>(s: Sess, iso: string, fn: (c: Client) => Promise<T>): Promise<T> {
    jest.useFakeTimers({
      now: new Date(iso),
      doNotFake: ['hrtime', 'nextTick', 'performance', 'queueMicrotask', 'requestAnimationFrame', 'cancelAnimationFrame',
        'requestIdleCallback', 'cancelIdleCallback', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'],
    });
    try {
      const agent = request.agent(server());
      const { body } = await agent.get('/api/auth/csrf').expect(200);
      const csrf = body.csrfToken as string;
      await agent.post('/api/auth/login').set('x-csrf-token', csrf).send({ username: s.user, password: s.password }).expect(200);
      await agent.post('/api/orgs/active').set('x-csrf-token', csrf).send({ orgId: s.orgId }).expect(200);
      return await fn({ agent, csrf });
    } finally { jest.useRealTimers(); }
  }

  /** A logged-in org-admin with a fresh org and one RG-scoped account. */
  async function session(who: keyof typeof USERS, orgName: string): Promise<Sess> {
    const agent = request.agent(server());
    const { body } = await agent.get('/api/auth/csrf').expect(200);
    const csrf = body.csrfToken as string;
    await agent.post('/api/auth/login').set('x-csrf-token', csrf).send(USERS[who]).expect(200);
    const orgId = (await agent.post('/api/orgs').set('x-csrf-token', csrf).send({ name: orgName }).expect(201)).body.orgId as string;
    const accountId = (await agent.post('/api/mt/accounts').set('x-csrf-token', csrf).send(ACCOUNT).expect(201)).body.id as string;
    return { agent, csrf, orgId, accountId, user: USERS[who].username, password: USERS[who].password };
  }
  const ctxOf = (s: Sess): OrgContext => ({ userId: s.user, orgId: s.orgId, role: 'org-admin', subtreeIds: [s.orgId] });

  const boxBody = (name: string, accountId: string, extra: Record<string, unknown> = {}) => ({
    name, accountId, region: 'eastus', size: 'Standard_D2as_v5', maxPrice: -1, sshPublicKey: ED_KEY, osDiskGb: 64, dataDiskGb: 0, publicIp: false, ...extra,
  });
  const window = (extra: Record<string, unknown> = {}) => ({ enabled: true, openUk: '09:00', closeUk: '18:00', days: WEEKDAYS, ...extra });

  /** POST /api/mt/vms through the "live" provisioner branch (against the FAKE compute service only). Returns the HTTP
   *  response and the tags the provisioner handed to createSpotVm for THIS request. */
  async function createBox(s: Sess, name: string, schedule: Record<string, unknown> | undefined, opts: { frozenIso?: string } = {}) {
    process.env.IDLEZERO_ALLOW_LIVE_CREATE = '1';
    process.env.ALLOW_LIVE_VM_CREATE = 'true';
    const before = createdTags.length;
    try {
      const send = async (c: Client) => c.agent.post('/api/mt/vms').set('x-csrf-token', c.csrf).send(boxBody(name, s.accountId, schedule ? { schedule } : {}));
      const res = opts.frozenIso ? await atFrozen(s, opts.frozenIso, send) : await send(s);
      return { res, tags: createdTags.length > before ? createdTags[createdTags.length - 1] : null };
    } finally {
      delete process.env.IDLEZERO_ALLOW_LIVE_CREATE;
      delete process.env.ALLOW_LIVE_VM_CREATE;
    }
  }

  /** What the reconcile worker would do after the create: mirror the box's live tags onto the org's VM row (the same
   *  per-org write path the existing isolation specs use). `drop` removes tag keys (e.g. an expired birth override). */
  async function mirrorTags(s: Sess, boxId: string, tags: Tags, drop: string[] = [], powerState = 'deallocated') {
    const repo = app.get(MongoVmsRepo);
    const row = await repo.get(ctxOf(s), boxId);
    if (!row) throw new Error(`box ${boxId} not found in org ${s.orgId}`);
    const { orgId: _orgId, ...doc } = row as unknown as { orgId: string } & Record<string, unknown>;
    void _orgId;
    const kept: Tags = { ...tags };
    for (const k of drop) delete kept[k];
    liveTags.set(row.azureId, kept);
    await app.get(MtVmsService).syncFromAzure(ctxOf(s), row.azureId, { ...(doc as Record<string, unknown>), tagsJson: kept, powerState, lastSeenAt: new Date() } as never);
  }

  const setOrgDefaultTz = (s: Sess, tz: string) => s.agent.put('/api/mt/settings').set('x-csrf-token', s.csrf).send({
    idleDev: true, idleServing: false, defaultSchedule: 'Mon-Fri', defaultAccess: 'public', resourceCap: 50, retentionDays: 90, theme: 'light', scheduleTzDefault: tz,
  });
  const auditActions = async (s: Sess, boxId: string) =>
    ((await s.agent.get(`/api/mt/vms/${boxId}/audit`).expect(200)).body as { action: string }[]).map((r) => r.action);

  it('composition root: the activator resolves its settings repo (an @Optional dependency that would otherwise silently be absent and drop the org default zone)', () => {
    const activator = app.get(MtActivatorService, { strict: false }) as unknown as { settingsRepo?: unknown };
    expect(activator.settingsRepo).toBeDefined();
  });

  it('create with a schedule and tz Europe/Istanbul writes the scheduleTz tag and bounds the birth override at the next Istanbul close', async () => {
    if (!mongoOn) return;
    expect(deploymentScheduleTz()).not.toBe('Europe/Istanbul'); // else this case could not tell the zones apart
    const s = await session('ada', 'SCH1 create-tz');
    // Wed 2026-10-28 10:00Z = 13:00 Istanbul (window 09:00-18:00 is open) => next close = 18:00 Istanbul = 15:00Z, NOT 18:00Z (London)
    const { res, tags } = await createBox(s, 'sch1-ist', window({ tz: 'Europe/Istanbul' }), { frozenIso: '2026-10-28T10:00:00Z' });
    expect(res.status).toBe(201);
    expect(tags).not.toBeNull();
    expect(tags![TAG.scheduleEnabled]).toBe('true');
    expect(tags![TAG.scheduleTz]).toBe('Europe/Istanbul');
    expect(tags![TAG.openUk]).toBe('09:00');
    expect(tags![TAG.closeUk]).toBe('18:00');
    expect(tags![TAG.days]).toBe('1,2,3,4,5');
    expect(tags![TAG.manualOverride]).toBe('run');
    expect(Date.parse(tags![TAG.manualOverrideUntil])).toBe(Date.parse('2026-10-28T15:00:00Z')); // compared as instants
    expect(Date.parse(tags![TAG.manualOverrideUntil])).not.toBe(Date.parse('2026-10-28T18:00:00Z'));
    // once the worker mirrors the tags, the read API reports the box's own zone
    await mirrorTags(s, res.body.id as string, tags!);
    const sched = (await s.agent.get(`/api/mt/vms/${res.body.id}/schedule`).expect(200)).body;
    expect(sched).toMatchObject({ enabled: true, openUk: '09:00', closeUk: '18:00', tz: 'Europe/Istanbul', days: WEEKDAYS });
  });

  it('create without tz in an org whose scheduleTzDefault is Europe/Istanbul reads and previews in Istanbul time', async () => {
    if (!mongoOn) return;
    const s = await session('ada', 'SCH1 org-default');
    await setOrgDefaultTz(s, 'Europe/Istanbul').expect(200);
    const { res, tags } = await createBox(s, 'sch1-orgdef', window(), { frozenIso: '2026-10-28T10:00:00Z' });
    expect(res.status).toBe(201);
    // the org default is resolved LIVE by the worker, so it is NOT frozen into a box tag...
    expect(tags![TAG.scheduleTz]).toBeUndefined();
    // ...but the birth override is still bounded at the Istanbul close the worker will enforce (15:00Z, not London's 18:00Z)
    expect(Date.parse(tags![TAG.manualOverrideUntil])).toBe(Date.parse('2026-10-28T15:00:00Z'));
    await mirrorTags(s, res.body.id as string, tags!);

    const at = (iso: string) => atFrozen(s, iso, async (c) => (await c.agent.get(`/api/mt/vms/${res.body.id}/schedule`).expect(200)).body);
    const sched = await at('2026-10-28T10:00:00Z');
    expect(sched.tz).toBe('Europe/Istanbul');
    expect(sched.nextTransition).toEqual({ kind: 'close', atIso: '2026-10-28T15:00:00.000Z' }); // the preview is in the org zone
    // the plan evaluates the window in the org zone too: with the birth override expired, 15:30Z is 18:30 Istanbul
    // (closed => stopped) whereas the same instant is 15:30 London (open => running) — only the right zone answers 'stopped'
    await mirrorTags(s, res.body.id as string, tags!, [TAG.manualOverride, TAG.manualOverrideUntil], 'running');
    const plan = await atFrozen(s, '2026-10-28T15:30:00Z', async (c) => (await c.agent.get(`/api/mt/vms/${res.body.id}/plan`).expect(200)).body);
    expect(plan.desired).toBe('stopped');
    const planOpen = await atFrozen(s, '2026-10-28T14:30:00Z', async (c) => (await c.agent.get(`/api/mt/vms/${res.body.id}/plan`).expect(200)).body);
    expect(planOpen.desired).toBe('running'); // 17:30 Istanbul, still inside the window
  });

  it('editing the schedule answers in the box zone, else the org zone (never SCHEDULE_TZ), and writes exactly the window through the seam', async () => {
    if (!mongoOn) return;
    const s = await session('ada', 'SCH1 edit');
    await setOrgDefaultTz(s, 'Europe/Istanbul').expect(200);
    // ONE box per org: the default plan caps the org at a single server (a second create is 402 PLAN_LIMIT)
    const orgBox = await createBox(s, 'sch1-edit', window(), { frozenIso: '2026-10-28T10:00:00Z' });
    expect(orgBox.res.status).toBe(201);
    const id = orgBox.res.body.id as string;
    await mirrorTags(s, id, orgBox.tags!);

    power.setScheduleTag.mockClear();
    const edit = { enabled: true, openUk: '10:00', closeUk: '19:00', days: ALL_DAYS };
    const orgRes = await s.agent.put(`/api/mt/vms/${id}/schedule`).set('x-csrf-token', s.csrf).send(edit).expect(200);
    expect(orgRes.body).toMatchObject({ enabled: true, openUk: '10:00', closeUk: '19:00', tz: 'Europe/Istanbul' }); // org zone, not SCHEDULE_TZ
    // the same box once it carries its OWN zone tag (the worker mirrors what Azure holds): the box tag beats the org default
    await mirrorTags(s, id, { ...orgBox.tags!, [TAG.scheduleTz]: 'America/New_York' });
    const nyRes = await s.agent.put(`/api/mt/vms/${id}/schedule`).set('x-csrf-token', s.csrf).send(edit).expect(200);
    expect(nyRes.body).toMatchObject({ enabled: true, openUk: '10:00', closeUk: '19:00', tz: 'America/New_York' });
    expect(power.setScheduleTag).toHaveBeenCalledTimes(2);
    expect((power.setScheduleTag.mock.calls[0] as unknown[])[2]).toEqual({ enabled: true, openUk: '10:00', closeUk: '19:00', days: ALL_DAYS });
    expect((await auditActions(s, id)).filter((a) => a === 'schedule-change')).toHaveLength(2);
  });

  it('editing with a tz field in the body (DTO whitelist) or an invalid window is a 400 with ZERO tag write and no audit row; creating with an invalid tz leaves no box', async () => {
    if (!mongoOn) return;
    const s = await session('ada', 'SCH1 edit-bad');
    await setOrgDefaultTz(s, 'Europe/Istanbul').expect(200);
    const { res, tags } = await createBox(s, 'sch1-bad', window());
    expect(res.status).toBe(201);
    await mirrorTags(s, res.body.id as string, tags!);
    const id = res.body.id as string;
    const before = await auditActions(s, id);

    power.setScheduleTag.mockClear();
    power.casOverrideTag.mockClear();
    // This proves the DTO WHITELIST, not zone validation: the PUT body has no tz field, so ANY tz (the invalid 'Mars/Phobos'
    // and the perfectly valid 'Europe/London' alike) is refused by the whitelist pipe before any service runs. Zone validation
    // itself is proven on the create path below, where an invalid tz is a 400.
    await s.agent.put(`/api/mt/vms/${id}/schedule`).set('x-csrf-token', s.csrf).send({ enabled: true, openUk: '09:00', closeUk: '18:00', days: WEEKDAYS, tz: 'Mars/Phobos' }).expect(400);
    await s.agent.put(`/api/mt/vms/${id}/schedule`).set('x-csrf-token', s.csrf).send({ enabled: true, openUk: '09:00', closeUk: '18:00', days: WEEKDAYS, tz: 'Europe/London' }).expect(400);
    // a window the service refuses (close before open) is also a 400 before the seam
    await s.agent.put(`/api/mt/vms/${id}/schedule`).set('x-csrf-token', s.csrf).send({ enabled: true, openUk: '18:00', closeUk: '09:00', days: WEEKDAYS }).expect(400);
    expect(power.setScheduleTag).not.toHaveBeenCalled();
    expect(power.casOverrideTag).not.toHaveBeenCalled();
    expect(await auditActions(s, id)).toEqual(before);

    // the create path: an explicit invalid tz is a 400, creates no VM and leaves no row (and never falls back silently)
    compute.createSpotVm.mockClear();
    const bad = await createBox(s, 'sch1-badtz', window({ tz: 'Mars/Phobos' }));
    expect(bad.res.status).toBe(400);
    expect(compute.createSpotVm).not.toHaveBeenCalled();
    const names = ((await s.agent.get('/api/mt/vms').expect(200)).body as { name: string }[]).map((v) => v.name);
    expect(names).not.toContain('sch1-badtz');
  });

  it('another organization gets 404 on GET and PUT schedule of this org\'s box, writes nothing and leaves no audit row in the owner org', async () => {
    if (!mongoOn) return;
    const a = await session('ada', 'SCH1 org-A');
    const made = await createBox(a, 'sch1-iso', window({ tz: 'Europe/Istanbul' }));
    expect(made.res.status).toBe(201);
    await mirrorTags(a, made.res.body.id as string, made.tags!);
    const id = made.res.body.id as string;
    const auditBefore = await auditActions(a, id);
    await a.agent.get(`/api/mt/vms/${id}/schedule`).expect(200); // the owner can read it (control)

    const b = await session('bo', 'SCH1 org-B');
    power.setScheduleTag.mockClear();
    await b.agent.get(`/api/mt/vms/${id}/schedule`).expect(404);
    await b.agent.put(`/api/mt/vms/${id}/schedule`).set('x-csrf-token', b.csrf).send({ enabled: true, openUk: '08:00', closeUk: '17:00', days: WEEKDAYS }).expect(404);
    expect(power.setScheduleTag).not.toHaveBeenCalled();
    expect(await auditActions(a, id)).toEqual(auditBefore);
    expect(await auditActions(a, id)).not.toContain('schedule-change');
    // the owner's schedule is untouched
    expect((await a.agent.get(`/api/mt/vms/${id}/schedule`).expect(200)).body).toMatchObject({ openUk: '09:00', closeUk: '18:00', tz: 'Europe/Istanbul' });
  });

  it('a manual stop override wins over an open window in the plan, and clearing it hands power back to the schedule', async () => {
    if (!mongoOn) return;
    const s = await session('ada', 'SCH1 override');
    // window 09:00-18:00 every day in Istanbul; 2026-10-28T10:00Z = 13:00 Istanbul => OPEN
    const made = await createBox(s, 'sch1-ovr', window({ tz: 'Europe/Istanbul', days: ALL_DAYS }));
    expect(made.res.status).toBe(201);
    const id = made.res.body.id as string;
    await mirrorTags(s, id, made.tags!, [TAG.manualOverride, TAG.manualOverrideUntil], 'running'); // birth override already gone
    const planAt = () => atFrozen(s, '2026-10-28T10:00:00Z', async (c) => (await c.agent.get(`/api/mt/vms/${id}/plan`).expect(200)).body);

    const baseline = await planAt();
    expect(baseline.desired).toBe('running');
    expect(baseline.reason).not.toContain('manual override');

    power.casOverrideTag.mockClear();
    await s.agent.post(`/api/mt/vms/${id}/stop`).set('x-csrf-token', s.csrf).expect(200);
    expect((power.casOverrideTag.mock.calls[0] as unknown[])[3]).toMatchObject({ [TAG.manualOverride]: 'stop', [TAG.manualOverrideUntil]: '' });
    const stopped = await planAt();
    expect(stopped.desired).toBe('stopped'); // despite the open window
    expect(stopped.reason).toContain('manual override: stop');

    await s.agent.post(`/api/mt/vms/${id}/clear-override`).set('x-csrf-token', s.csrf).expect(200);
    const cleared = await planAt();
    expect(cleared.desired).toBe('running'); // the schedule governs again
    expect(cleared.reason).not.toContain('manual override');
    expect(await auditActions(s, id)).toEqual(expect.arrayContaining(['deallocate', 'override-clear']));
  });

  it('the plan and the preview resolve London wall-clock times across the 2026-03-29 spring-forward (08:00-18:00 close = 17:00Z)', async () => {
    if (!mongoOn) return;
    const s = await session('ada', 'SCH1 dst');
    // create ON the spring-forward day, 11:00 BST (10:00Z): the window is open, so the birth override ends at 18:00 BST = 17:00Z
    const made = await createBox(s, 'sch1-dst', { enabled: true, openUk: '08:00', closeUk: '18:00', days: ALL_DAYS, tz: 'Europe/London' }, { frozenIso: '2026-03-29T10:00:00Z' });
    expect(made.res.status).toBe(201);
    const id = made.res.body.id as string;
    expect(made.tags![TAG.scheduleTz]).toBe('Europe/London');
    expect(Date.parse(made.tags![TAG.manualOverrideUntil])).toBe(Date.parse('2026-03-29T17:00:00Z'));
    expect(Date.parse(made.tags![TAG.manualOverrideUntil])).not.toBe(Date.parse('2026-03-29T18:00:00Z')); // not the GMT-arithmetic answer
    await mirrorTags(s, id, made.tags!, [TAG.manualOverride, TAG.manualOverrideUntil], 'running');

    const get = (path: string, iso: string) => atFrozen(s, iso, async (c) => (await c.agent.get(`/api/mt/vms/${id}/${path}`).expect(200)).body);
    // 11:00 BST: next transition is the 18:00 BST close = 17:00Z
    expect((await get('schedule', '2026-03-29T10:00:00Z')).nextTransition).toEqual({ kind: 'close', atIso: '2026-03-29T17:00:00.000Z' });
    // 00:30 GMT (before the 01:00 jump): the next open is 08:00 BST = 07:00Z, not 08:00Z
    expect((await get('schedule', '2026-03-29T00:30:00Z')).nextTransition).toEqual({ kind: 'open', atIso: '2026-03-29T07:00:00.000Z' });
    // 08:30 BST (07:30Z) is inside the window; read as plain UTC it would be 07:30 and wrongly closed
    expect((await get('plan', '2026-03-29T07:30:00Z')).desired).toBe('running');
    // 18:30 BST (17:30Z) is past the close; read as plain UTC it would be 17:30 and wrongly open
    expect((await get('plan', '2026-03-29T17:30:00Z')).desired).toBe('stopped');

    // the pure function agrees with the HTTP path (the same instant, computed by the pure function)
    const parsed = parseSchedule({ [TAG.scheduleEnabled]: 'true', [TAG.openUk]: '08:00', [TAG.closeUk]: '18:00', [TAG.days]: ALL_DAYS.join(',') });
    const close = nextScheduleClose(parsed, DateTime.fromISO('2026-03-29T10:00:00Z', { zone: 'Europe/London' }));
    expect(close?.toUTC().toISO()).toBe('2026-03-29T17:00:00.000Z');
  });
});
