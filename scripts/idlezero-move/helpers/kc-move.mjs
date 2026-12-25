// kc-move.mjs — the sign-in server part of scripts/idlezero-move (OSS-P2-005, wave 3, plan section 5 step 5).
//
// Runs inside a stock node container on the private network the move tool creates. The sign-in server answers at
// http://keycloak:8080/auth and runs on the COPY of its database, started WITHOUT its first-start import and without
// the settings job. The administrator's password is read from a file the tool rendered from the secret store; it
// is never printed, and neither is any user's name or e-mail: users appear as ids. The last line is `RESULT <json>`.
//
// Commands (env CMD): wait · manifest · rename · check
import { readFileSync } from 'node:fs';

const BASE = 'http://keycloak:8080/auth';
const BEFORE = { realm: 'spot', client: 'spot-gateway', theme: 'spot' }; // rename-keep
const AFTER = { realm: 'idlezero', client: 'idlezero-gateway', theme: 'idlezero' };
// OLD is the side that is read, NEW the side that is written. `reverse` (REVERSE=1) goes from the new names back.
const [OLD, NEW] = process.env.REVERSE === '1' ? [AFTER, BEFORE] : [BEFORE, AFTER];

/** JSON with every object's keys in a fixed order: the manifest file is stored with sorted keys, so a comparison
 *  must never depend on the order in which a server happened to list them. */
const stable = (value) => {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${stable(value[k])}`).join(',')}}`;
  return JSON.stringify(value === undefined ? null : value);
};

class Refusal extends Error {}
const refuse = (why) => { throw new Refusal(why); };
const say = (line) => console.log(`  ${line}`);

let TOKEN;
async function login() {
  const body = new URLSearchParams({ grant_type: 'password', client_id: 'admin-cli', username: process.env.KC_ADMIN_USER, password: readFileSync('/kc-admin/password', 'utf8') });
  const res = await fetch(`${BASE}/realms/master/protocol/openid-connect/token`, { method: 'POST', body });
  if (!res.ok) refuse(`the administrator of the sign-in server (${process.env.KC_ADMIN_USER}) could not log in with the password in the secret store (answer ${res.status})`);
  TOKEN = (await res.json()).access_token;
}
async function admin(method, path, body, okStatuses = [200, 201, 204]) {
  const res = await fetch(`${BASE}/admin/realms${path}`, {
    method,
    headers: { authorization: `Bearer ${TOKEN}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!okStatuses.includes(res.status)) throw new Error(`sign-in server answered ${res.status} to ${method} ${path}`);
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}
const exists = async (realm) => (await admin('GET', `/${realm}`, undefined, [200, 404])).status === 200;

/** What must be identical before and after: the realm's internal id, every user (id, state, required actions,
 *  credential types, linked identity providers) and every client's internal id. */
async function describe(realm) {
  const info = (await admin('GET', `/${realm}`)).body;
  const users = [];
  for (let first = 0; ; first += 100) {
    const page = (await admin('GET', `/${realm}/users?first=${first}&max=100&briefRepresentation=false`)).body;
    for (const user of page) {
      const credentials = (await admin('GET', `/${realm}/users/${user.id}/credentials`)).body.map((c) => c.type).sort();
      const linked = (await admin('GET', `/${realm}/users/${user.id}/federated-identity`)).body.map((f) => f.identityProvider).sort();
      users.push({ id: user.id, enabled: user.enabled, requiredActions: [...(user.requiredActions ?? [])].sort(), credentials, linked });
    }
    if (page.length < 100) break;
  }
  users.sort((a, b) => (a.id < b.id ? -1 : 1));
  const clients = (await admin('GET', `/${realm}/clients`)).body.map((c) => ({ id: c.id, clientId: c.clientId })).sort((a, b) => (a.id < b.id ? -1 : 1));
  return { realmId: info.id, loginTheme: info.loginTheme ?? null, users, clientIds: clients.map((c) => c.id), clientNames: clients.map((c) => c.clientId).sort() };
}

const commands = {
  async wait() {
    for (let i = 0; i < 150; i += 1) {
      try {
        if ((await fetch(`${BASE}/realms/master`)).ok) return { ready: true, seconds: i * 2 };
      } catch { /* not listening yet */ }
      await new Promise((r) => setTimeout(r, 2000));
    }
    throw new Error('the sign-in server did not answer within five minutes');
  },

  async manifest() {
    await login();
    if (!(await exists(OLD.realm))) refuse(`the sign-in server has no realm "${OLD.realm}" — this is not an installation this tool can move`);
    if (await exists(NEW.realm)) refuse(`the sign-in server already has a realm "${NEW.realm}"`);
    const before = await describe(OLD.realm);
    if (!before.clientNames.includes(OLD.client)) refuse(`the realm has no client "${OLD.client}"`);
    // Outside sign-in services (Microsoft, Google, …) return people to an address that contains the realm name, and
    // that address is registered at the service itself: nothing on this machine can change it. They are reported,
    // not compared, so that the person who runs the move knows which addresses to add there.
    const identityProviders = (await admin('GET', `/${OLD.realm}/identity-provider/instances`)).body
      .map((i) => ({ alias: i.alias, kind: i.providerId, enabled: i.enabled !== false }))
      .sort((x, y) => (x.alias < y.alias ? -1 : 1));
    return { manifest: before, users: before.users.length, clients: before.clientNames, identityProviders };
  },

  /** The realm and its client get their new names through the admin interface; ids, users and secrets stay. */
  async rename() {
    await login();
    const expected = JSON.parse(process.env.EXPECTED);
    const before = await describe(OLD.realm);
    if (stable(before) !== stable(expected)) refuse('the sign-in server changed since the manifest was taken');
    await admin('PUT', `/${OLD.realm}`, { realm: NEW.realm });
    say(`realm ${OLD.realm} → ${NEW.realm}`);
    const client = (await admin('GET', `/${NEW.realm}/clients?clientId=${OLD.client}`)).body[0];
    await admin('PUT', `/${NEW.realm}/clients/${client.id}`, { ...client, clientId: NEW.client });
    say(`client ${OLD.client} → ${NEW.client}`);
    if (before.loginTheme === OLD.theme) {
      await admin('PUT', `/${NEW.realm}`, { realm: NEW.realm, loginTheme: NEW.theme });
      say(`sign-in theme ${OLD.theme} → ${NEW.theme}`);
    }
    const after = await describe(NEW.realm);
    if (after.realmId !== before.realmId) throw new Error('the realm has another internal id after the rename');
    if (stable(after.users) !== stable(before.users)) throw new Error('the user list differs after the rename');
    if (stable(after.clientIds) !== stable(before.clientIds)) throw new Error('the client list differs after the rename');
    return { realmId: after.realmId, users: after.users.length };
  },

  /** After the settings job of the new code, and once more after a normal restart. */
  async check() {
    await login(); // the administrator of the master realm can still log in
    if (await exists(OLD.realm)) throw new Error(`a realm "${OLD.realm}" exists`);
    const now = await describe(NEW.realm);
    const expected = JSON.parse(process.env.EXPECTED);
    const problems = [];
    if (now.realmId !== expected.realmId) problems.push('the realm has another internal id');
    if (stable(now.users) !== stable(expected.users)) problems.push('the user list differs from the manifest');
    if (!now.clientNames.includes(NEW.client)) problems.push(`client ${NEW.client} is missing`);
    if (now.clientNames.includes(OLD.client)) problems.push(`client ${OLD.client} is still there`);
    const expectedClients = expected.clientNames.map((n) => (n === OLD.client ? NEW.client : n)).sort();
    if (stable(now.clientNames) !== stable(expectedClients)) problems.push(`the clients are ${now.clientNames.join(', ')}, expected ${expectedClients.join(', ')}`);
    if (now.loginTheme !== NEW.theme) problems.push(`the sign-in theme is ${now.loginTheme}`);
    if (problems.length) throw new Error(problems.join('; '));
    return { clients: now.clientNames, theme: now.loginTheme, users: now.users.length, adminLogin: true };
  },
};

try {
  const run = commands[process.env.CMD];
  if (!run) throw new Error(`unknown command ${process.env.CMD}`);
  console.log(`RESULT ${JSON.stringify({ ok: true, ...(await run()) })}`);
} catch (e) {
  console.log(`RESULT ${JSON.stringify({ ok: false, refused: e instanceof Refusal, why: String(e.message ?? e) })}`);
  process.exit(e instanceof Refusal ? 3 : 1);
}
