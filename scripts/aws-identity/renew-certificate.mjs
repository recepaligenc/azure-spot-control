#!/usr/bin/env node
/**
 * Issues a new client certificate for an EXISTING AWS IAM Roles Anywhere identity (PLAT-P2-026).
 *
 *   node scripts/aws-identity/renew-certificate.mjs --identity-dir <dir> [--days 90] [--if-ending-within <days>] [--debug]
 *   node scripts/aws-identity/renew-certificate.mjs --identity-dir <dir> --check     (changes nothing; run it before every start)
 *
 * <dir>/issuer/{ca.key,ca.pem} sign it; <dir>/runtime/{client.key,client.pem} are the identity the app uses.
 * The private key and the subject stay the same, so nothing changes in AWS, and replacing the certificate is one atomic
 * rename: there is never a certificate that does not match its key. The AWS signing helper reads the file on every call,
 * so the app needs no restart. Nothing here calls AWS, and no key is printed or copied.
 */
import { execFileSync } from 'node:child_process';
import { createPrivateKey, X509Certificate } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const DAY = 86_400_000;
const MAX_DAYS = 90;
const PLAIN_CN = /^CN=([A-Za-z0-9][A-Za-z0-9._-]{0,63})$/;
const stop = (message) => { throw new Error(message); };

function ownFile(path, secret) {
  if (!existsSync(path)) stop(`missing file: ${path}`);
  const s = lstatSync(path);
  if (!s.isFile()) stop(`not a plain file: ${path}`);
  if (s.uid !== process.getuid()) stop(`belongs to another user: ${path}`);
  if (secret && (s.mode & 0o077) !== 0) stop(`a private key must be readable by its owner only: ${path}`);
  return path;
}

/**
 * Everything that must hold before the `runtime` folder may be mounted in a container: real folders (no links), own files,
 * matching key pairs, and no copy of the signing key inside `runtime`. Changes nothing.
 */
export function checkIdentity(identityDir) {
  const dir = resolve(identityDir), runtime = join(dir, 'runtime'), target = join(runtime, 'client.pem');
  for (const folder of [dir, join(dir, 'issuer'), runtime]) if (!lstatSync(folder).isDirectory()) stop(`not a plain folder: ${folder}`);
  // `runtime` is what the app's container sees: only plain files, and none of them the signing key.
  const signing = readFileSync(ownFile(join(dir, 'issuer', 'ca.key'), true));
  for (const name of readdirSync(runtime)) if (readFileSync(ownFile(join(runtime, name), false)).equals(signing)) stop(`the signing key is inside the runtime folder: ${name}`);
  const caKey = ownFile(join(dir, 'issuer', 'ca.key'), true), caPem = ownFile(join(dir, 'issuer', 'ca.pem'), false);
  const clientKey = ownFile(join(runtime, 'client.key'), true);
  const ca = new X509Certificate(readFileSync(caPem)), old = new X509Certificate(readFileSync(ownFile(target, false)));
  const key = createPrivateKey(readFileSync(clientKey));
  if (!ca.ca || !ca.checkPrivateKey(createPrivateKey(readFileSync(caKey)))) stop('the signing key does not match the signing certificate');
  if (!old.checkPrivateKey(key)) stop('the client key does not match the current client certificate');
  if (!old.verify(ca.publicKey)) stop('the current client certificate was not signed by this signing certificate');
  const cn = PLAIN_CN.exec(old.subject)?.[1] ?? stop('the current certificate subject is not one plain CN');
  return { runtime, target, caKey, caPem, clientKey, ca, old, key, cn, oldEnd: Date.parse(old.validTo), caEnd: Date.parse(ca.validTo) };
}

export function renewCertificate({ identityDir, days = MAX_DAYS, ifEndingWithin = null, now = Date.now(), log = () => {} }) {
  if (!Number.isInteger(days) || days < 1 || days > MAX_DAYS) stop(`--days must be a whole number from 1 to ${MAX_DAYS}`);
  if (ifEndingWithin !== null && (!Number.isInteger(ifEndingWithin) || ifEndingWithin < 0)) stop('--if-ending-within must be a whole number of days');
  const { runtime, target, caKey, caPem, clientKey, ca, old, key, cn, oldEnd, caEnd } = checkIdentity(identityDir);
  log(`current certificate: CN=${cn}, ends ${new Date(oldEnd).toISOString()}; signing certificate ends ${new Date(caEnd).toISOString()}`);
  if (ifEndingWithin !== null && oldEnd - now > ifEndingWithin * DAY) return { renewed: false, subject: cn, expiresAt: new Date(oldEnd).toISOString() };
  const lifetime = Math.min(days, Math.floor((caEnd - now) / DAY));
  if (lifetime < 1) stop('the signing certificate has ended or ends within a day; the trust in AWS must be renewed first');

  const work = mkdtempSync(join(runtime, '.renew-')); // mode 0700, same file system as the target
  try {
    const openssl = (...args) => { log(`openssl ${args[0]} start`); execFileSync('openssl', args, { stdio: ['ignore', 'pipe', 'pipe'] }); log(`openssl ${args[0]} done`); };
    const request = join(work, 'client.csr'), extensions = join(work, 'extensions'), fresh = join(work, 'client.pem');
    writeFileSync(extensions, 'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nsubjectKeyIdentifier=none\nauthorityKeyIdentifier=none\n', { mode: 0o600 });
    openssl('req', '-new', '-sha256', '-key', clientKey, '-subj', `/CN=${cn}`, '-out', request);
    openssl('x509', '-req', '-sha256', '-in', request, '-CA', caPem, '-CAkey', caKey, '-set_serial', `0x${newSerial()}`, '-days', String(lifetime), '-extfile', extensions, '-out', fresh);
    chmodSync(fresh, 0o600);
    const next = new X509Certificate(readFileSync(fresh)), end = Date.parse(next.validTo);
    if (next.ca || next.subject !== old.subject || !next.checkPrivateKey(key) || !next.checkIssued(ca) || !next.verify(ca.publicKey) || end > caEnd || end <= now) stop('the new certificate failed its own check; nothing was replaced');
    const backup = `${target}.${new Date(oldEnd).toISOString().replace(/[:.]/g, '-')}`;
    if (!existsSync(backup)) copyFileSync(target, backup);
    renameSync(fresh, target);
    log('certificate replaced');
    return { renewed: true, subject: cn, expiresAt: new Date(end).toISOString() };
  } finally { rmSync(work, { recursive: true, force: true }); }
}

/** 126 random bits, positive and never zero. */
function newSerial() { return `4${globalThis.crypto.randomUUID().replaceAll('-', '').slice(1)}`; }

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const { values } = parseArgs({ options: { 'identity-dir': { type: 'string' }, days: { type: 'string' }, 'if-ending-within': { type: 'string' }, debug: { type: 'boolean' }, check: { type: 'boolean' } } });
    if (!values['identity-dir']) stop('--identity-dir is required');
    const checked = () => { const c = checkIdentity(values['identity-dir']); return { checked: true, subject: c.cn, expiresAt: new Date(c.oldEnd).toISOString() }; };
    const result = values.check ? checked() : renewCertificate({ identityDir: values['identity-dir'], ...(values.days ? { days: Number(values.days) } : {}),
      ...(values['if-ending-within'] ? { ifEndingWithin: Number(values['if-ending-within']) } : {}),
      log: values.debug ? (m) => console.error(`${new Date().toISOString()} ${m}`) : undefined });
    console.log(JSON.stringify(result));
  } catch (error) { console.error(`REFUSED: ${error.message}`); process.exitCode = 1; }
}
