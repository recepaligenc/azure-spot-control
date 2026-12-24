import { writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { resolveToken } from './vault-token';

// Precedence is a SECURITY property (defense-in-depth): the api must use the SCOPED (non-root) token whenever the
// init job has issued one, so a leaked api token can't touch sys/ / auth/ / other secrets. Only fall back to ROOT
// for an old creds file that predates the scoped-token wiring.
describe('resolveToken (least-privilege precedence)', () => {
  let dir: string;
  let file: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'vault-tok-'));
    file = join(dir, 'creds.txt');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('prefers an explicit VAULT_TOKEN env over anything in the file', () => {
    writeFileSync(file, 'ROOT_TOKEN=rootv\nSCOPED_TOKEN=scopedv\n');
    expect(resolveToken({ VAULT_TOKEN: 'envv', VAULT_CREDENTIALS_FILE: file } as never)).toBe('envv');
  });

  it('prefers the SCOPED (non-root) token over ROOT when BOTH are in the file', () => {
    writeFileSync(file, 'ROOT_TOKEN=rootv\nSCOPED_TOKEN=scopedv\nUNSEAL_KEY_1=k1\n');
    expect(resolveToken({ VAULT_CREDENTIALS_FILE: file } as never)).toBe('scopedv');
  });

  it('falls back to ROOT_TOKEN when no scoped token is present (an old creds file)', () => {
    writeFileSync(file, 'ROOT_TOKEN=rootv\nUNSEAL_KEY_1=k1\n');
    expect(resolveToken({ VAULT_CREDENTIALS_FILE: file } as never)).toBe('rootv');
  });

  it('returns undefined when the creds file is absent (a bare dev run, no vault stack)', () => {
    expect(resolveToken({ VAULT_CREDENTIALS_FILE: join(dir, 'absent.txt') } as never)).toBeUndefined();
  });

  it('trims trailing whitespace on the token value', () => {
    writeFileSync(file, 'SCOPED_TOKEN=scopedv   \n');
    expect(resolveToken({ VAULT_CREDENTIALS_FILE: file } as never)).toBe('scopedv');
  });
});
