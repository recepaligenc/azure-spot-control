import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** PLAT-P2-026: the optional AWS identity file gives the api one explicit identity and nothing more. */
describe('docker-compose.aws-identity.yml', () => {
  const code = readFileSync(join(__dirname, '../../../../docker-compose.aws-identity.yml'), 'utf8').split('\n').filter((l) => !l.trim().startsWith('#')).join('\n');

  it('mounts only the runtime folder, read-only, on the api service only', () => {
    expect(code.match(/^ {2}[a-z-]+:$/gm)).toEqual(['  api:']);
    expect(code.match(/source:/g)).toHaveLength(1);
    expect(code).toMatch(/source: \$\{AWS_IDENTITY_DIR:\?[^}]*\}\/runtime$/m);
    expect(code).toMatch(/read_only: true/);
    expect(code).not.toMatch(/issuer|ca\.key/);
  });
  it('leaves no other credential source and turns no feature on', () => {
    expect(code).toMatch(/AWS_SHARED_CREDENTIALS_FILE: \/dev\/null/);
    expect(code).toMatch(/AWS_EC2_METADATA_DISABLED: "true"/);
    expect(code).not.toMatch(/_ENABLED|ACCESS_KEY|SESSION_TOKEN/);
  });
  it('holds no account number', () => { expect(code).not.toMatch(/[0-9]{12}/); });
});
