// Normal use only (§1.22): a throwaway identity in a temporary folder, no AWS.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { renewCertificate } from './renew-certificate.mjs';

function identity(t) {
  const dir = mkdtempSync(join(tmpdir(), 'aws-identity-')), at = (...p) => join(dir, ...p);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(at('issuer')); mkdirSync(at('runtime'));
  const ssl = (...a) => execFileSync('openssl', a, { stdio: 'pipe' });
  for (const k of [at('issuer', 'ca.key'), at('runtime', 'client.key')]) { ssl('genpkey', '-algorithm', 'EC', '-pkeyopt', 'ec_paramgen_curve:P-256', '-out', k); chmodSync(k, 0o400); }
  ssl('req', '-x509', '-new', '-key', at('issuer', 'ca.key'), '-subj', '/CN=test-ca', '-days', '365', '-out', at('issuer', 'ca.pem'));
  ssl('req', '-new', '-key', at('runtime', 'client.key'), '-subj', '/CN=test-client', '-out', at('csr'));
  writeFileSync(at('ext'), 'basicConstraints=critical,CA:FALSE\n');
  ssl('x509', '-req', '-in', at('csr'), '-CA', at('issuer', 'ca.pem'), '-CAkey', at('issuer', 'ca.key'), '-set_serial', '7', '-days', '5', '-extfile', at('ext'), '-out', at('runtime', 'client.pem'));
  return { dir, cert: () => new X509Certificate(readFileSync(at('runtime', 'client.pem'))), key: () => readFileSync(at('runtime', 'client.key'), 'utf8'), files: () => readdirSync(at('runtime')).sort(), mode: () => statSync(at('runtime', 'client.pem')).mode & 0o777 };
}

test('a renewal keeps the key and the subject, moves the end date and keeps the old certificate', (t) => {
  const id = identity(t), before = id.cert(), key = id.key();
  const result = renewCertificate({ identityDir: id.dir, days: 90 });
  const after = id.cert();
  assert.equal(result.renewed, true);
  assert.equal(after.subject, 'CN=test-client');
  assert.equal(id.key(), key);
  assert.notEqual(after.serialNumber, before.serialNumber);
  assert.equal(new Date(after.validTo).toISOString(), result.expiresAt);
  assert.equal(Math.round((Date.parse(after.validTo) - Date.now()) / 86_400_000), 90);
  assert.equal(id.mode(), 0o600);
  assert.equal(id.files().length, 3); // key, certificate, the kept old certificate; no working folder left
});

test('--if-ending-within leaves a certificate that still has time, and renews one that does not', (t) => {
  const id = identity(t), serial = id.cert().serialNumber;
  assert.equal(renewCertificate({ identityDir: id.dir, ifEndingWithin: 2 }).renewed, false);
  assert.equal(id.cert().serialNumber, serial);
  assert.equal(renewCertificate({ identityDir: id.dir, ifEndingWithin: 30 }).renewed, true);
});
