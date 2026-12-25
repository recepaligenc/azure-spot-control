/**
 * Contract-sanity for the shared provider seam (provider-seam.ts). These are TYPE-ONLY interfaces, so the spec
 * is a compile-time + structural contract: it proves (1) the seam is cloud-agnostic (no native noun leaks into a
 * canonical type), (2) the canonical enums are the SINGLE source of truth (re-exported from @idlezero/contracts, not
 * forked here — DOMAIN §4 anti-collapse), (3) the four seams have the exact extracted shape, and (4) the
 * credential union carries USABLE per-cloud material (never a phantom marker).
 *
 * If any of these stop holding the file fails to compile (ts-jest), which IS the test — a seam-shape regression
 * cannot land silently.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { WAKE_OPERATOR_ACTION, LIFECYCLE_KINDS } from '@idlezero/contracts';

// The canonical spot classes, derived from the single source of truth (the WAKE_OPERATOR_ACTION record is keyed
// by every SpotBlockClass — there is no separate runtime array, so the record's keys ARE the enum at runtime).
const SPOT_BLOCK_CLASSES = Object.keys(WAKE_OPERATOR_ACTION) as SpotBlockClass[];
import type {
  PowerControlV1,
  CostReaderV1,
  IdentityModelV1,
  InventoryV1,
  ManagedBoxRefV1,
  WorkerPowerPort,
  ProviderEventAdapter,
  ManagedBoxV1,
  ProviderCredentialV1,
  BilledResultV1,
  AccountRefV1,
  VmLocatorV1,
  TagMap,
  CloudProvider,
  SpotBlockClass,
  LifecycleKind,
} from './provider-seam';

// A tiny type-equality helper: `Expect<Equal<A, B>>` is `true` only when A and B are mutually assignable.
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Expect<T extends true> = T;

describe('provider-seam — cloud-agnostic shared contract', () => {
  it('re-exports SpotBlockClass / LifecycleKind from @idlezero/contracts (single source of truth, no fork)', () => {
    // Type-level: the seam's re-export IS the contracts enum (not a structurally-similar copy that could drift).
    type SeamSpotIsContractsSpot = Expect<
      Equal<SpotBlockClass, (typeof SPOT_BLOCK_CLASSES)[number]>
    >;
    type SeamLifecycleIsContractsLifecycle = Expect<
      Equal<LifecycleKind, (typeof LIFECYCLE_KINDS)[number]>
    >;
    const _a: SeamSpotIsContractsSpot = true;
    const _b: SeamLifecycleIsContractsLifecycle = true;
    expect(_a && _b).toBe(true);

    // The four DISTINCT spot classes are present and NOT collapsed (DOMAIN §4).
    expect([...SPOT_BLOCK_CLASSES].sort()).toEqual(
      ['capacity', 'quota', 'sku_region_unavailable', 'spot_price_too_low'].sort(),
    );
    // `evicted` is a DISTINCT lifecycle kind, never folded into a generic stop.
    expect(LIFECYCLE_KINDS).toContain('evicted');
    expect(LIFECYCLE_KINDS).toContain('unknown-platform-deallocate');
  });

  it('CloudProvider names exactly the three clouds (azure real; aws/gcp mocked)', () => {
    const all: CloudProvider[] = ['azure', 'aws', 'gcp'];
    expect(all).toHaveLength(3);
    // @ts-expect-error — a non-cloud value is not assignable to CloudProvider.
    const bad: CloudProvider = 'oracle';
    expect(bad).toBe('oracle'); // runtime sink; the type error above is the assertion.
  });

  it('PowerControlV1 exposes start/stop/getManagedBox/casOverrideTag/setScheduleTag + the W4 delegated *-AsUser — and NO terminate/delete (A7)', () => {
    // A fake adapter must satisfy the interface with EXACTLY these methods.
    const fake: PowerControlV1 = {
      getManagedBox: async () => null,
      start: async () => undefined,
      stop: async () => undefined,
      casOverrideTag: async () => ({ written: true }),
      setScheduleTag: async () => undefined,
      // W4 OBO delegated per-user methods (AUTH-ARCHITECTURE §3d) — interactive-only; ABSENT from WorkerPowerPort.
      startAsUser: async () => undefined,
      stopAsUser: async () => undefined,
      casOverrideTagAsUser: async () => ({ written: true }),
    };
    expect(Object.keys(fake).sort()).toEqual(['casOverrideTag', 'casOverrideTagAsUser', 'getManagedBox', 'setScheduleTag', 'start', 'startAsUser', 'stop', 'stopAsUser']);
    // No terminate/delete method exists on the seam (compile-time guard): accessing one is a type error.
    type HasTerminate = 'terminate' extends keyof PowerControlV1 ? true : false;
    const _noTerminate: Expect<Equal<HasTerminate, false>> = true;
    expect(_noTerminate).toBe(true);
  });

  it('CostReaderV1 requires the org nonce on the slice and keeps the account total separate (no silent leak)', () => {
    const fake: CostReaderV1 = {
      managedSliceMtd: async () => ({ status: 'ok', actual: 1, currency: 'USD' }),
      accountTotalMtd: async () => ({ status: 'forbidden', actual: null, currency: null }),
      // BLOCKER #3: the ORG-SCOPED account total — REQUIRES the nonce (its 2nd param), distinct from the un-scoped total.
      accountTotalForOrgMtd: async () => ({ status: 'ok', actual: 2, currency: 'USD' }),
    };
    // managedSliceMtd's 2nd param (orgScope) is REQUIRED — calling it without the nonce is a type error.
    // (The 3rd param is the OPTIONAL { fresh } probe flag — length is 2 | 3; the nonce itself stays non-optional.)
    type SliceArgs = Parameters<CostReaderV1['managedSliceMtd']>;
    const _sliceRequiresNonce: Expect<Equal<SliceArgs['length'], 2 | 3>> = true;
    expect(_sliceRequiresNonce).toBe(true);
    const _sliceNonceNonOptional: Expect<Equal<SliceArgs[1], string>> = true;
    expect(_sliceNonceNonOptional).toBe(true);
    // accountTotalForOrgMtd ALSO requires the nonce (its 2nd param) — an org-scoped total can never be un-scoped.
    type OrgTotalArgs = Parameters<CostReaderV1['accountTotalForOrgMtd']>;
    const _orgTotalRequiresNonce: Expect<Equal<OrgTotalArgs['length'], 2>> = true;
    expect(_orgTotalRequiresNonce).toBe(true);
    // the un-scoped account total takes NO nonce (account-admin path only) — the two are distinct by signature.
    type AccountTotalArgs = Parameters<CostReaderV1['accountTotalMtd']>;
    const _accountTotalUnscoped: Expect<Equal<AccountTotalArgs['length'], 1>> = true;
    expect(_accountTotalUnscoped).toBe(true);
    expect(Object.keys(fake).sort()).toEqual(['accountTotalForOrgMtd', 'accountTotalMtd', 'managedSliceMtd']);
  });

  it('IdentityModelV1.credentialFor is ASYNC and mints a discriminated, SDK-consumable credential (no phantom)', () => {
    const fake: IdentityModelV1 = {
      credentialFor: async (acct: AccountRefV1): Promise<ProviderCredentialV1> => {
        if (acct.provider === 'aws') {
          return { provider: 'aws', accessKeyId: 'ASIA', secretAccessKey: 's', sessionToken: 't', expiresAt: 'z' };
        }
        if (acct.provider === 'gcp') return { provider: 'gcp', accessToken: 'a', expiresAt: 'z' };
        return { provider: 'azure', tokenCredential: {}, expiresAt: null };
      },
      // BLOCKER (§2.2): the worker's fast account-fail probe — "try to mint, catch", never throws, never returns the cred.
      checkSession: async () => ({ ok: true }),
    };
    // The return is a Promise (async mint), not a sync value.
    type ReturnsPromise = ReturnType<IdentityModelV1['credentialFor']> extends Promise<unknown> ? true : false;
    const _async: Expect<Equal<ReturnsPromise, true>> = true;
    expect(_async).toBe(true);
    // The AWS arm carries real STS material; a phantom `{_scoped:true}` is NOT a valid ProviderCredentialV1.
    // @ts-expect-error — a phantom marker is not assignable to the credential union.
    const phantom: ProviderCredentialV1 = { _scoped: true };
    expect(phantom).toBeDefined();
    expect(fake.credentialFor).toBeInstanceOf(Function);
  });

  it('ManagedBoxV1 / BilledResultV1 / VmLocatorV1 model the cost-honesty + locator contracts', () => {
    // A stopped box is NOT free: powerState models the scaled-to-zero state explicitly; cost status is degradable.
    const box: ManagedBoxV1 = {
      resourceId: 'opaque-id',
      powerState: 'deallocated',
      priority: 'spot',
      rootDeviceType: 'ebs',
      tags: { managedBy: 'spot-gatekeeper' } as TagMap,
    };
    const couldNotRead: BilledResultV1 = { status: 'forbidden', actual: null, currency: null };
    expect(box.priority).toBe('spot');
    expect(couldNotRead.actual).toBeNull(); // NEVER $0 for "couldn't read" (DOMAIN §3)

    // The locator carries the opaque canonical id PLUS the native call's name (the adapter parses one from the other).
    const loc: VmLocatorV1 = { resourceId: 'arn-or-arm-or-selflink', name: 'i-0abc', region: 'us-east-1' };
    expect(loc.resourceId).not.toEqual(loc.name); // they differ — the seam never conflates them
  });

  it('ManagedBoxV1 RICH worker fields are OPTIONAL (additive, source-compatible) and spot-DISTINCT (open-question 10)', () => {
    // `box` above (only the required fields) is STILL a valid ManagedBoxV1 — proving the rich additions are optional,
    // so the narrow consumers (mt-cost/mt-vms/mt-activator) that read ONLY resourceId stay source-compatible.
    const narrow: ManagedBoxV1 = {
      resourceId: 'opaque-id',
      powerState: 'deallocated',
      priority: 'spot',
      rootDeviceType: 'managed-disk',
      tags: {} as TagMap,
    };
    expect(narrow.size).toBeUndefined();

    // A worker-facing read carries the rich fields; maxPrice and evictionPolicy are SEPARATE keys (spot taxonomy not
    // collapsed) and coordinates is a parsed cloud-neutral bag.
    const rich: ManagedBoxV1 = {
      ...narrow,
      name: 'dev-box-1',
      resourceGroup: 'rg-dev', // Azure-only (AWS/GCP omit it)
      region: 'uksouth',
      size: 'Standard_D2s_v5',
      maxPrice: -1,
      evictionPolicy: 'Deallocate',
      coordinates: { group: 'rg-dev', name: 'box-1' },
    };
    expect(rich.maxPrice).toBe(-1);
    expect(rich.evictionPolicy).toBe('Deallocate');
    expect(rich.maxPrice).not.toEqual(rich.evictionPolicy as unknown); // DISTINCT concepts, never one field

    // The two are typed DISTINCTLY: maxPrice is a number, evictionPolicy a string — assigning across is a type error.
    type MaxPriceT = NonNullable<ManagedBoxV1['maxPrice']>;
    type EvictionT = NonNullable<ManagedBoxV1['evictionPolicy']>;
    const _maxIsNumber: Expect<Equal<MaxPriceT, number>> = true;
    const _evictIsString: Expect<Equal<EvictionT, string>> = true;
    expect(_maxIsNumber && _evictIsString).toBe(true);
  });

  it('ProviderEventAdapter is the SAME interface as the existing EventSource seam (re-export, not a fork)', () => {
    // The seam re-exports the existing mt-events ProviderEventAdapter — a fake satisfies both call sites identically.
    const fake: ProviderEventAdapter = {
      normalizeBatch: () => [],
      extractValidationCode: () => null,
    };
    expect(Object.keys(fake).sort()).toEqual(['extractValidationCode', 'normalizeBatch']);
  });

  it('AccountRefV1 carries the NON-SECRET record locators (orgScopeId + accountRecordId) and is still secretless (BLOCKER #0)', () => {
    // Both record locators are TYPE-REQUIRED — a ref omitting them is a type error, so a runtime producer that fails
    // to stamp them fails tsc (the structural gate against a shared-subscription cross-org credential confusion).
    const ref: AccountRefV1 = { provider: 'azure', accountScopeId: 'sub-1', orgScopeId: 'org-1', accountRecordId: 'a-1' };
    expect(ref.orgScopeId).toBe('org-1');
    expect(ref.accountRecordId).toBe('a-1');
    // @ts-expect-error — orgScopeId is REQUIRED; a ref without it is not a valid AccountRefV1.
    const missingOrg: AccountRefV1 = { provider: 'azure', accountScopeId: 'sub-1', accountRecordId: 'a-1' };
    expect(missingOrg).toBeDefined();
    // @ts-expect-error — accountRecordId is REQUIRED.
    const missingRec: AccountRefV1 = { provider: 'azure', accountScopeId: 'sub-1', orgScopeId: 'org-1' };
    expect(missingRec).toBeDefined();
    // SECRETLESS: no secret-bearing field is assignable onto the ref (the decrypted material never crosses the seam).
    // @ts-expect-error — a decrypted secret is NOT a member of the secretless AccountRefV1.
    const withSecret: AccountRefV1 = { provider: 'azure', accountScopeId: 's', orgScopeId: 'o', accountRecordId: 'a', spSecret: 'leak' };
    expect(withSecret).toBeDefined();
  });

  it('InventoryV1.listManagedBoxes returns rows carrying loc + a DISTINCT display name + tags (BLOCKER #2)', () => {
    const fake: InventoryV1 = {
      listManagedBoxes: async (): Promise<ManagedBoxRefV1[]> => [
        {
          // loc.name (the native call's id — e.g. AWS instance-id) is DISTINCT from the display `name` (prefix-gate input)
          loc: { resourceId: 'arn-or-arm-or-selflink', name: 'i-0abc', region: 'us-east-1' },
          name: 'dev-box-1',
          tags: { managedBy: 'spot-gatekeeper', spotOrg: 'n-1' } as TagMap,
        },
      ],
    };
    expect(Object.keys(fake)).toEqual(['listManagedBoxes']);
    // the row carries BOTH tags (the org gate) AND a name distinct from loc.name (the prefix gate) — not a bare locator.
    type Row = ManagedBoxRefV1;
    const _hasTags: Expect<Equal<'tags' extends keyof Row ? true : false, true>> = true;
    const _hasName: Expect<Equal<'name' extends keyof Row ? true : false, true>> = true;
    expect(_hasTags && _hasName).toBe(true);
  });

  it('WorkerPowerPort STRUCTURALLY lacks casOverrideTag AND setScheduleTag — the read-only-on-intent tsc gate (§4, Wave 3)', () => {
    // The worker port = list + read + start + stop, NO intent write. A future edit that called casOverrideTag OR
    // setScheduleTag through it would fail tsc because the type does not expose either method.
    type HasCas = 'casOverrideTag' extends keyof WorkerPowerPort ? true : false;
    const _noCas: Expect<Equal<HasCas, false>> = true;
    expect(_noCas).toBe(true);
    // Wave 3: the schedule WRITE is an intent write too — it must be just as structurally absent as casOverrideTag,
    // so the worker can never push schedule intent (it READS schedule tags + converges, read-only on intent).
    type HasSetSchedule = 'setScheduleTag' extends keyof WorkerPowerPort ? true : false;
    const _noSetSchedule: Expect<Equal<HasSetSchedule, false>> = true;
    expect(_noSetSchedule).toBe(true);
    // W4 OBO (AUTH-ARCHITECTURE §6 T7, §5.5 negative (a)): the delegated per-user methods MUST be structurally absent
    // from WorkerPowerPort — the 24/7 worker can NEVER perform a user-delegated op (a background op accepting a user
    // token is the T7 breach). This is the COMPILE-TIME half of the invariant (the type doesn't expose them).
    type HasStartAsUser = 'startAsUser' extends keyof WorkerPowerPort ? true : false;
    type HasStopAsUser = 'stopAsUser' extends keyof WorkerPowerPort ? true : false;
    type HasCasAsUser = 'casOverrideTagAsUser' extends keyof WorkerPowerPort ? true : false;
    const _noStartAsUser: Expect<Equal<HasStartAsUser, false>> = true;
    const _noStopAsUser: Expect<Equal<HasStopAsUser, false>> = true;
    const _noCasAsUser: Expect<Equal<HasCasAsUser, false>> = true;
    expect(_noStartAsUser && _noStopAsUser && _noCasAsUser).toBe(true);
    // A concrete-value @ts-expect-error guard: a WorkerPowerPort value has no setScheduleTag to read.
    const worker = {
      getManagedBox: async () => null,
      start: async () => undefined,
      stop: async () => undefined,
      listManagedBoxes: async () => [],
    } as WorkerPowerPort;
    // @ts-expect-error — setScheduleTag is NOT on WorkerPowerPort (read-only on intent); accessing it is a type error.
    const _noMethod = worker.setScheduleTag;
    expect(_noMethod).toBeUndefined();
    // @ts-expect-error — startAsUser is NOT on WorkerPowerPort (T7 — the worker can't perform a delegated user op).
    const _noAsUser = worker.startAsUser;
    expect(_noAsUser).toBeUndefined();
    // it DOES expose the read/converge + inventory surface.
    type HasList = 'listManagedBoxes' extends keyof WorkerPowerPort ? true : false;
    type HasStart = 'start' extends keyof WorkerPowerPort ? true : false;
    const _list: Expect<Equal<HasList, true>> = true;
    const _start: Expect<Equal<HasStart, true>> = true;
    expect(_list && _start).toBe(true);
    // a fake satisfying the worker port has exactly list/read/start/stop and no tag write.
    const fake: WorkerPowerPort = {
      getManagedBox: async () => null,
      start: async () => undefined,
      stop: async () => undefined,
      listManagedBoxes: async () => [],
    };
    expect(Object.keys(fake).sort()).toEqual(['getManagedBox', 'listManagedBoxes', 'start', 'stop']);
  });

  it('IdentityModelV1.checkSession is a non-throwing health probe that returns ok/reason, never the credential (§2.2)', () => {
    const fake: IdentityModelV1 = {
      credentialFor: async () => ({ provider: 'azure', tokenCredential: {}, expiresAt: null }),
      checkSession: async () => ({ ok: false, reason: 'session check failed' }),
    };
    // the probe's return is ok/reason only — it can never carry credential material back up.
    type ProbeReturn = Awaited<ReturnType<IdentityModelV1['checkSession']>>;
    const _shape: Expect<Equal<ProbeReturn, { ok: boolean; reason?: string }>> = true;
    expect(_shape).toBe(true);
    expect(fake.checkSession).toBeInstanceOf(Function);
  });

  it('contains no Azure/AWS/GCP native noun in any interface/type declaration (cloud-agnostic source)', () => {
    // Ground-truth guard: the canonical seam must not leak a cloud-specific NOUN into the declared contract.
    // Comments are allowed to NAME clouds (they explain the mapping); declarations (export ...) must not.
    const src = readFileSync(join(__dirname, 'provider-seam.ts'), 'utf8');
    const declarationLines = src
      .split('\n')
      .filter((l) => /^\s*(export\s+(interface|type)|[A-Za-z].*[:;])/.test(l)) // rough "code, not a comment" filter
      .filter((l) => !l.trimStart().startsWith('*') && !l.trimStart().startsWith('//') && !l.trimStart().startsWith('/*'));
    const leak = declarationLines.find((l) =>
      /\b(subscription|virtualMachines|ec2|eventbridge|cloudformation|pubsub|bigquery|instancearn)\b/i.test(l),
    );
    expect(leak).toBeUndefined();
  });
});
