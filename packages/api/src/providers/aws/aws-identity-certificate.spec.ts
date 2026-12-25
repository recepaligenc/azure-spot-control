import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { awsRuntimeCredentials } from './aws-identity-certificate';

describe('the app AWS identity (PLAT-P2-026)', () => {
  const before = { ...process.env };
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'aws-id-')); });
  afterEach(() => { process.env = { ...before }; rmSync(dir, { recursive: true, force: true }); });

  it('comes from the named profile even when other AWS keys are in the environment', async () => {
    const answer = { Version: 1, AccessKeyId: 'FROM-PROFILE', SecretAccessKey: 'test', SessionToken: 'test', Expiration: new Date(Date.now() + 900_000).toISOString() };
    writeFileSync(join(dir, 'answer.json'), JSON.stringify(answer));
    writeFileSync(join(dir, 'config'), `[profile app]\ncredential_process = cat ${join(dir, 'answer.json')}\n`);
    Object.assign(process.env, { AWS_IDENTITY_CERTIFICATE_FILE: join(dir, 'client.pem'), AWS_PROFILE: 'app', AWS_CONFIG_FILE: join(dir, 'config'), AWS_ACCESS_KEY_ID: 'FROM-ENVIRONMENT', AWS_SECRET_ACCESS_KEY: 'test' });
    const provider = awsRuntimeCredentials() as () => Promise<{ accessKeyId: string }>;
    expect((await provider()).accessKeyId).toBe('FROM-PROFILE');
  });
  it('is named by every STS client in the providers', () => {
    const clients = readdirSync(__dirname).filter((f) => f.endsWith('.ts') && !f.endsWith('.spec.ts'))
      .flatMap((f) => readFileSync(join(__dirname, f), 'utf8').match(/new STSClient\([^\n]*/g) ?? []);
    expect(clients.length).toBeGreaterThan(0);
    expect(clients.filter((c) => !/\bcredentials\b/.test(c))).toEqual([]);
  });
});
