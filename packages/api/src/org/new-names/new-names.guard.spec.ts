import { Logger } from '@nestjs/common';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AllowedNames, NAME_GENERATIONS, NEW_CONNECTION_GENERATION } from '../../azure/ownership-names';
import { API_DB_USER } from '../../mongo/api-login';
import { NEW_DOMAIN_GENERATION } from '../mt-domains/challenge';
import { allowNames, NewNamesGuard, NewNamesNotReady, type NewNamesEvidence } from './new-names.guard';

const good = { login: API_DB_USER, loginGeneration: 2 as unknown };
const make = (over: Partial<Record<'database' | 'awsNamesTables', () => Promise<unknown>>> = {}) => {
  const evidence = { database: jest.fn(async () => good), awsNamesTables: jest.fn(async () => [1, 2]), ...over };
  return { evidence, guard: new NewNamesGuard(evidence as unknown as NewNamesEvidence) };
};
const refusal = async (run: Promise<unknown>) => {
  const err = await run.then(() => null, (e: unknown) => e);
  expect(err).toBeInstanceOf(NewNamesNotReady);
  expect((err as NewNamesNotReady).getStatus()).toBe(409);
  return (err as NewNamesNotReady).getResponse() as { code: string; message: string };
};

describe('NewNamesGuard', () => {
  let warn: jest.SpyInstance;
  beforeEach(() => { warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined); });
  afterEach(() => { warn.mockRestore(); });

  it('generation 1 passes without asking anything', async () => {
    const h = make();
    await expect(h.guard.allow(1, 'aws')).resolves.toBe(1);
    expect(h.evidence.database).not.toHaveBeenCalled(); expect(h.evidence.awsNamesTables).not.toHaveBeenCalled();
  });

  it('generation 2 passes with the current login and the mark; only AWS asks the AWS service', async () => {
    const h = make();
    const names = await h.guard.allow(2);
    expect(names).toBeInstanceOf(AllowedNames); expect(names).toMatchObject({ generation: 2 });
    expect(h.evidence.awsNamesTables).not.toHaveBeenCalled();
    await expect(h.guard.allow(2, 'aws')).resolves.toBeInstanceOf(AllowedNames);
    expect(h.evidence.awsNamesTables).toHaveBeenCalledTimes(1);
  });

  it('asks again on every call: an answer is never kept', async () => {
    let state: unknown = good;
    const { guard } = make({ database: async () => state });
    await guard.allow(2);
    state = { ...good, loginGeneration: null };
    await expect(guard.allow(2)).rejects.toBeInstanceOf(NewNamesNotReady);
  });

  it.each([
    ['the old login', { login: 'idlezero_api', loginGeneration: 2 }, /database logins are not updated yet/],
    ['the administrator login', { login: 'idlezero_root', loginGeneration: 2 }, /database logins are not updated yet/],
    ['no mark', { login: API_DB_USER, loginGeneration: null }, /database logins are not updated yet/],
    ['the mark after going back', { login: API_DB_USER, loginGeneration: 1 }, /database logins are not updated yet/],
    ['a mark of another type', { login: API_DB_USER, loginGeneration: '2' }, /database logins are not updated yet/],
    ['a database without logins', { login: null, loginGeneration: 2 }, /database has no logins/],
  ])('refuses with %s', async (_name, state, message) => {
    const body = await refusal(make({ database: async () => state }).guard.allow(2));
    expect(body).toMatchObject({ code: 'new-names-not-ready', message: expect.stringMatching(message) });
  });

  it.each([['null (an adapter from before the second table)', null], ['only table 1', [1]], ['an empty list', []]])(
    'refuses AWS when the adapter answers %s, and nothing else', async (_name, tables) => {
      const h = make({ awsNamesTables: async () => tables });
      expect((await refusal(h.guard.allow(2, 'aws'))).message).toMatch(/AWS service needs an update/);
      await expect(h.guard.allow(2)).resolves.toBeInstanceOf(AllowedNames);
    });

  it('a question that fails is a refusal, and neither the answer nor the log repeats the error text', async () => {
    const boom = async () => { throw new Error('mongodb://secret-host:27017 refused'); };
    for (const run of [make({ database: boom }).guard.allow(2), make({ awsNamesTables: boom }).guard.allow(2, 'aws')]) {
      const body = await refusal(run);
      expect(body.message).toMatch(/could not check that every part is up to date/);
      expect(JSON.stringify(body)).not.toContain('secret-host');
    }
    expect(warn).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('secret-host');
  });

  it('a service without the guard may use generation 1 only', async () => {
    await expect(allowNames(undefined, 1)).resolves.toBe(1);
    await expect(allowNames(undefined, 2)).rejects.toBeInstanceOf(NewNamesNotReady);
  });
});

describe('the permission cannot be made anywhere else', () => {
  const src = join(__dirname, '..', '..');
  const files = (readdirSync(src, { recursive: true }) as string[]).filter((f) => f.endsWith('.ts') && !f.endsWith('.spec.ts'));
  const holding = (text: RegExp) => files.filter((f) => text.test(readFileSync(join(src, f), 'utf8'))).sort();

  it('only the guard constructs AllowedNames', () => {
    expect(files.length).toBeGreaterThan(300);
    expect(holding(/new\s+AllowedNames\b/)).toEqual(['org/new-names/new-names.guard.ts']);
    expect(holding(/(extends|as)\s+(unknown\s+as\s+)?(AllowedNames|UsableNames)\b/)).toEqual([]);
  });

  it('every file that reads the setting for new connections or domains asks the guard, or only shows a preview', () => {
    const readers = holding(/\bNEW_(CONNECTION|DOMAIN)_GENERATION\b/).filter((f) => !['azure/ownership-names.ts', 'org/mt-domains/challenge.ts'].includes(f));
    const previewOnly = ['org/mt-onboarding/mt-onboarding.service.ts'];
    expect(readers).toEqual([
      'org/mt-accounts/mt-accounts.service.ts', 'org/mt-cloud-connections/cloud-connections.service.ts', 'org/mt-domains/mt-domains.service.ts',
      'org/mt-onboarding/express-connect.service.ts', ...previewOnly,
    ].sort());
    for (const f of readers.filter((r) => !previewOnly.includes(r))) expect(readFileSync(join(src, f), 'utf8')).toMatch(/allowNames\(this\.newNames, /);
  });

  it('the two settings name a known generation', () => {
    expect(NAME_GENERATIONS).toContain(NEW_CONNECTION_GENERATION); expect(NAME_GENERATIONS).toContain(NEW_DOMAIN_GENERATION);
  });
});
