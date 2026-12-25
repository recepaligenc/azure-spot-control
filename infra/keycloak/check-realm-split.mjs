// Kept parity guard (Wave V3, plan §6 r6): the native-import skeleton MUST equal the config-cli realm file
// minus its `clients` array — so the split can never drift (a realm-setting edit landing in only one file
// fails verify loudly). Run by scripts/verify.sh.
import { readFileSync } from 'node:fs';
const dir = new URL('.', import.meta.url).pathname;
const full = JSON.parse(readFileSync(`${dir}/realm-idlezero.json`, 'utf8'));
const skel = JSON.parse(readFileSync(`${dir}/realm-idlezero.import.json`, 'utf8'));
const { clients, ...rest } = full;
if (!Array.isArray(clients) || clients.length === 0) {
  console.error('realm-split: realm-idlezero.json must keep the client definitions (config-cli owns them)');
  process.exit(1);
}
if ('clients' in skel) {
  console.error('realm-split: realm-idlezero.import.json must NOT contain clients (native import bootstraps the skeleton only — no client may exist with a placeholder secret)');
  process.exit(1);
}
const a = JSON.stringify(rest);
const b = JSON.stringify(skel);
if (a !== b) {
  console.error('realm-split: realm-idlezero.import.json has drifted from realm-idlezero.json (minus clients) — regenerate it');
  process.exit(1);
}
console.log('realm-split parity ok');

// Semantic client contract (codex V3-NB3): a parity-consistent but security-broken edit must still fail.
const gw = clients.filter((c) => c.clientId === 'idlezero-gateway');
const fail = (m) => { console.error(`realm-split: ${m}`); process.exit(1); };
if (gw.length !== 1) fail('exactly ONE idlezero-gateway client must exist in realm-idlezero.json');
const c = gw[0];
if (c.publicClient !== false) fail('idlezero-gateway must stay a CONFIDENTIAL client (publicClient:false)');
if (c.secret !== '$(env:GATEWAY_OIDC_CLIENT_SECRET)') fail('idlezero-gateway.secret must be the config-cli env placeholder (the real value lives in Vault)');
if (!Array.isArray(c.redirectUris) || c.redirectUris.length === 0) fail('idlezero-gateway must declare at least one redirectUri');
for (const u of c.redirectUris) {
  let ok = false;
  try { const parsed = new URL(u.replace(/\$\(env:[A-Z_]+\)/g, 'placeholder.example')); ok = parsed.protocol === 'https:' && parsed.hostname.length > 0; } catch { ok = false; }
  if (!ok) fail(`idlezero-gateway redirectUri is not a valid https URL: ${u}`);
}
if (!Array.isArray(c.protocolMappers) || !c.protocolMappers.some((m) => m.protocolMapper === 'oidc-amr-mapper' || (m.name === 'amr' && m.protocol === 'openid-connect'))) fail('idlezero-gateway must keep its amr protocol mapper (moved with the client in the split)');
console.log('realm-split client contract ok');
