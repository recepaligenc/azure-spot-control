/* db-move.js — the database part of scripts/idlezero-move (OSS-P2-005, wave 3, plan section 5 steps 2, 4, 7).
 *
 * Run with mongosh inside a stock database container on the private network the move tool creates. The database
 * server runs on the COPY of the volume, never on the source. Passwords are read from files the tool rendered from
 * the secret store; nothing here prints a password or a document's content: counts, names, hashes and field PATHS
 * only. The last line of output is `RESULT <json>`.
 *
 * Stages (env STAGE): manifest · scan · users · drop-old · references · identities · describe · mark · unmark · verify
 */
/* global db, print, quit, process, require, Mongo, load, secondGenerationRecords */
(function main() {
  const fs = require('node:fs');
  const STAGE = process.env.STAGE;
  const SRC = process.env.SRC_DB;
  const DST = process.env.DST_DB;
  let ROOT = process.env.ROOT_USER;
  const URL = 'mongodb://db:27017/?directConnection=true';
  const OLD = { root: 'spot_root', api: 'spot_api', gateway: 'spot_gateway', role: 'spotGatewayRole' }; // rename-keep
  const NEW = { root: 'idlezero_admin2', api: 'idlezero_api2', gateway: 'idlezero_gateway', role: 'idlezeroGatewayRole' };
  // An installation that has not started since the login change still has the earlier pair (infra/mongo/db-init.js).
  const NEW_EARLIER = { root: 'idlezero_root', api: 'idlezero_api' };
  // FROM is the side that is read, TO the side that is written. `reverse` (REVERSE=1) goes from the new names back.
  const REVERSE = process.env.REVERSE === '1';
  const [FROM, TO] = REVERSE ? [NEW, OLD] : [OLD, NEW];
  // A connected Azure account notes in which secret-store entry its sign-in secret lives (packages/api
  // express-config.ts EXPRESS_CREDENTIAL_REF). The app refuses an account whose note names another entry.
  const OLD_REF = 'vault:spot-api:EXPRESS_CLIENT_SECRET'; // rename-keep
  const NEW_REF = 'vault:idlezero-api:EXPRESS_CLIENT_SECRET';
  const [FROM_REF, TO_REF] = REVERSE ? [NEW_REF, OLD_REF] : [OLD_REF, NEW_REF];
  const REF_FIELD = 'expressCredential.credentialRef';
  const isAccounts = (collection) => /^o_.+_accounts$/.test(collection);
  const secret = (name) => fs.readFileSync(`/secrets/${name}`, 'utf8').replace(/\r?\n$/, '');
  const finish = (result) => { print(`RESULT ${JSON.stringify(result)}`); quit(result.ok ? 0 : result.refused ? 3 : 1); };
  const refuse = (why) => finish({ ok: false, refused: true, why });

  const admin = db.getSiblingDB('admin');
  const login = (user) => { if (admin.auth(user, secret('root-password')).ok !== 1) throw new Error('not ok'); };
  try {
    try {
      login(ROOT);
    } catch (e) {
      if (!REVERSE || ROOT !== NEW.root) throw e;
      login(NEW_EARLIER.root);
      ROOT = NEW_EARLIER.root;
    }
  } catch (e) {
    finish({ ok: false, refused: false, why: `the administrator ${ROOT} could not log in (${e.codeName || 'error'})` });
  }
  for (let i = 0; i < 600 && !db.hello().isWritablePrimary; i += 1) sleep(200); // eslint-disable-line no-undef
  if (!db.hello().isWritablePrimary) finish({ ok: false, refused: false, why: 'the copied database did not become PRIMARY within two minutes' });

  /** JSON with the keys of every object in a fixed order, except an index's `key`, whose field order has meaning. */
  const stable = (value, keepOrder = false) => {
    if (Array.isArray(value)) return `[${value.map((v) => stable(v)).join(',')}]`;
    if (value && typeof value === 'object' && value.constructor && value.constructor.name === 'Object') {
      const keys = keepOrder ? Object.keys(value) : Object.keys(value).sort();
      return `{${keys.map((k) => `${JSON.stringify(k)}:${stable(value[k], k === 'key')}`).join(',')}}`;
    }
    return JSON.stringify(value === undefined ? null : value);
  };
  const describe = (name) => {
    const d = db.getSiblingDB(name);
    const hashes = d.runCommand({ dbHash: 1 }).collections;
    const collections = {};
    for (const c of d.getCollectionNames().sort()) {
      if (c.startsWith('system.')) continue;
      const indexes = d.getCollection(c).getIndexes()
        .map((index) => { const { ns, ...rest } = index; return stable(rest); }) // eslint-disable-line no-unused-vars
        .sort();
      collections[c] = { count: d.getCollection(c).countDocuments({}), indexes, hash: hashes[c] ?? null };
    }
    return collections;
  };
  const refused = (fn) => { try { fn(); return false; } catch (e) { return e.codeName === 'Unauthorized' || e.codeName === 'AuthenticationFailed'; } };
  const loginAs = (user, authDb, pw) => { const c = new Mongo(URL).getDB(authDb); c.auth(user, pw); return c; };

  const stages = {
    manifest() {
      if (REVERSE) {
        // The old code cannot read a record with IdleZero names on the customer's side: going back would lose sight of it.
        load('/infra-mongo/second-generation.js');
        const records = secondGenerationRecords(db.getSiblingDB(SRC));
        if (records.length) refuse(`records with IdleZero names exist, which the old code cannot read: ${records.map((r) => `${r.collection} (${r.count})`).join(', ')}`);
      }
      const databases = db.adminCommand({ listDatabases: 1, nameOnly: true }).databases.map((d) => d.name).filter((n) => !['admin', 'config', 'local'].includes(n)).sort();
      return { databases, source: SRC, administrator: ROOT, collections: describe(SRC) };
    },

    /** Stored text that names the old installation. A hit outside the rows this tool rewrites, drops or keeps as
     *  history is a refusal that names collection and field: such a row would point at something that is gone. */
    scan() {
      const BEFORE_NAME = /realms\/spot\b|spot-gateway|spot\.domain-events|spot\.m6\.|(?:secret\/|vault:)spot-|spot_(?:root|api|gateway)\b|spotGatewayRole|x-spot-internal|azure-spot-control/; // rename-keep
      const AFTER_NAME = /realms\/idlezero\b|idlezero-gateway|idlezero\.domain-events|idlezero\.m6\.|(?:secret\/|vault:)idlezero-|idlezero_(?:root|admin2|api2?|gateway)\b|idlezeroGatewayRole/;
      const OLD_NAME = REVERSE ? AFTER_NAME : BEFORE_NAME;
      const known = (collection, path, value) =>
        (collection === 'idp_identities' && path === 'iss') || // rewritten in step 5
        (isAccounts(collection) && path === REF_FIELD && value === FROM_REF) || // rewritten by `references`
        collection === 'gw_sessions' || collection === 'gw_kc_sessions' || // dropped in step 5
        collection === 'domain_projection_rejections'; // history: kept as it is
      const hits = {}; let scanned = 0; let knownHits = 0; let identityRows = 0;
      const walk = (value, path, collection) => {
        if (typeof value === 'string') {
          if (!OLD_NAME.test(value)) return;
          if (collection === 'idp_identities' && path === 'iss') identityRows += 1;
          if (known(collection, path, value)) knownHits += 1;
          else hits[`${collection}: ${path}`] = (hits[`${collection}: ${path}`] ?? 0) + 1;
        } else if (Array.isArray(value)) {
          for (const item of value) walk(item, `${path}[]`, collection);
        } else if (value && typeof value === 'object' && value.constructor && value.constructor.name === 'Object') {
          for (const key of Object.keys(value)) walk(value[key], path ? `${path}.${key}` : key, collection);
        }
      };
      const d = db.getSiblingDB(SRC);
      for (const c of d.getCollectionNames()) {
        if (c.startsWith('system.')) continue;
        d.getCollection(c).find({}).forEach((doc) => { scanned += 1; walk(doc, '', c); });
      }
      const places = Object.keys(hits).sort();
      // On the way back such rows were written by the new code after the move: they are carried as they are, and named.
      if (places.length && REVERSE) return { scanned, knownHits, identityRows, places: places.map((p) => `${p} (${hits[p]})`) };
      if (places.length) {
        return { ok: false, refused: true, why: `stored rows name the old installation where this tool does not expect it: ${places.slice(0, 20).map((p) => `${p} (${hits[p]})`).join('; ')}`, places: places.length };
      }
      return { scanned, knownHits, identityRows, places: [] };
    },

    /** The new role and the three new users, with the passwords already in the secret store; then what each may do. */
    users() {
      const src = db.getSiblingDB(SRC); const dst = db.getSiblingDB(DST);
      const oldRole = src.getRole(FROM.role, { showPrivileges: true });
      if (!oldRole) refuse(`the database has no role ${FROM.role} — this is not an installation this tool can move`);
      const privileges = oldRole.privileges.map((p) => ({ resource: { ...p.resource, db: p.resource.db === SRC ? DST : p.resource.db }, actions: p.actions }));
      if (privileges.some((p) => p.resource.db !== DST || !p.resource.collection)) refuse(`the role ${FROM.role} holds a privilege outside the product database — this tool does not carry that over`);
      dst.createRole({ role: TO.role, privileges, roles: [] });
      admin.createUser({ user: TO.root, pwd: secret('root-password'), roles: ['root'] });
      dst.createUser({ user: TO.api, pwd: secret('api-password'), roles: [{ role: 'readWrite', db: DST }] });
      dst.createUser({ user: TO.gateway, pwd: secret('gateway-password'), roles: [{ role: TO.role, db: DST }] });

      const checks = {};
      checks.anonymousRefused = refused(() => new Mongo(URL).getDB(DST).getCollectionNames());
      const root = loginAs(TO.root, 'admin', secret('root-password'));
      checks.rootListsDatabases = root.adminCommand({ listDatabases: 1, nameOnly: true }).ok === 1;
      const api = loginAs(TO.api, DST, secret('api-password'));
      checks.apiReadsProduct = Array.isArray(api.getCollectionNames());
      checks.apiRefusedOnAdmin = refused(() => api.getSiblingDB('admin').getCollection('system.users').findOne({}));
      const gateway = loginAs(TO.gateway, DST, secret('gateway-password'));
      gateway.getCollection('orgs').findOne({}, { _id: 1 });
      checks.gatewayReadsOwn = true;
      checks.gatewayRefusedOutside = refused(() => gateway.getCollection('sessions').findOne({}, { _id: 1 }));
      const failed = Object.keys(checks).filter((k) => checks[k] !== true);
      if (failed.length) return { ok: false, refused: false, why: `the new logins do not behave as required: ${failed.join(', ')}`, checks };
      return { checks, gatewayCollections: privileges.map((p) => p.resource.collection).sort(), target: describe(DST) };
    },

    /** Only after the new logins were checked and the copy equals the manifest: the old users, role and database go. */
    'drop-old'() {
      const src = db.getSiblingDB(SRC);
      const apis = REVERSE ? [FROM.api, NEW_EARLIER.api] : [FROM.api];
      const roots = REVERSE ? [FROM.root, NEW_EARLIER.root] : [FROM.root];
      for (const user of [...apis, FROM.gateway]) if (src.getUser(user)) src.dropUser(user);
      src.dropRole(FROM.role);
      for (const user of roots) if (admin.getUser(user)) admin.dropUser(user);
      let dropped = null;
      if (SRC !== DST) {
        if (process.env.CONFIRMED_COPY_EQUAL !== SRC) refuse('the old database is dropped only after the copy was compared with the manifest');
        src.dropDatabase(); dropped = SRC;
      }
      const databases = db.adminCommand({ listDatabases: 1, nameOnly: true }).databases.map((d) => d.name);
      const users = db.adminCommand({ usersInfo: { forAllDBs: true } }).users.map((u) => `${u.db}.${u.user}`).sort();
      const oldLoginRefused = apis.every((user) => refused(() => loginAs(user, SRC, secret('api-password')).getCollectionNames()));
      if ((dropped && databases.includes(SRC)) || users.some((u) => u.includes(`.${FROM.root.split('_')[0]}_`)) || !oldLoginRefused) {
        return { ok: false, refused: false, why: 'old database names remain after the move', users };
      }
      return { dropped, users, oldLoginRefused };
    },

    /** Step 4: the note of each connected account gets the entry's new name. Nothing else in the account changes. */
    references() {
      const crypto = require('node:crypto');
      const d = db.getSiblingDB(DST);
      const names = d.getCollectionNames().filter(isAccounts).sort();
      const digest = (c) => crypto.createHash('sha256').update(EJSON.stringify(d.getCollection(c).aggregate([{ $unset: REF_FIELD }, { $sort: { _id: 1 } }]).toArray())).digest('hex'); // eslint-disable-line no-undef
      const changed = []; let rewritten = 0;
      for (const c of names) {
        const col = d.getCollection(c);
        const rows = col.countDocuments({ [REF_FIELD]: FROM_REF });
        if (!rows) continue;
        const already = col.countDocuments({ [REF_FIELD]: TO_REF });
        const rest = digest(c);
        col.updateMany({ [REF_FIELD]: FROM_REF }, { $set: { [REF_FIELD]: TO_REF } });
        if (col.countDocuments({ [REF_FIELD]: FROM_REF }) !== 0 || col.countDocuments({ [REF_FIELD]: TO_REF }) !== rows + already || digest(c) !== rest) {
          return { ok: false, refused: false, why: `the accounts in ${c} are not as expected after the rewrite of ${REF_FIELD}` };
        }
        changed.push(c); rewritten += rows;
      }
      return { rewritten, changed };
    },

    /** Step 5: the rows that name the sign-in server's old address. A person is found by (address, subject), and
     *  the row's _id is a hash of that pair (packages/gateway/src/org-directory.ts), so each row of THIS
     *  installation's old address is written again under the new address and the old row removed. */
    identities() {
      const crypto = require('node:crypto');
      const OLD_ISS = process.env.OLD_ISSUER; const NEW_ISS = process.env.NEW_ISSUER;
      const d = db.getSiblingDB(DST);
      const col = d.getCollection('idp_identities');
      const idOf = (iss, sub) => `idp${crypto.createHash('sha256').update(`${iss}\u0000${sub}`).digest('hex').slice(0, 24)}`;
      const others = () => crypto.createHash('sha256').update(EJSON.stringify(col.find({ iss: { $nin: [OLD_ISS, NEW_ISS] } }).sort({ _id: 1 }).toArray())).digest('hex'); // eslint-disable-line no-undef
      const rows = col.find({ iss: OLD_ISS }).toArray();
      const othersBefore = others();
      // A hash cannot be found by a name scan: every other document is searched for the exact old ids.
      const oldIds = new Set(rows.map((r) => String(r._id)));
      const hits = {};
      const walk = (value, path, collection) => {
        if (typeof value === 'string') { if (oldIds.has(value)) hits[`${collection}: ${path}`] = true; }
        else if (Array.isArray(value)) for (const item of value) walk(item, `${path}[]`, collection);
        else if (value && typeof value === 'object' && value.constructor && value.constructor.name === 'Object') for (const key of Object.keys(value)) walk(value[key], path ? `${path}.${key}` : key, collection);
      };
      if (oldIds.size) {
        for (const c of d.getCollectionNames()) {
          if (c.startsWith('system.') || c === 'idp_identities') continue;
          d.getCollection(c).find({}).forEach((doc) => walk(doc, '', c));
        }
      }
      const places = Object.keys(hits).sort();
      if (places.length) refuse(`other rows point at an identity row by its id, which the move would change: ${places.slice(0, 20).join('; ')}`);
      let rewritten = 0;
      for (const row of rows) {
        const next = { ...row, _id: idOf(NEW_ISS, row.sub), iss: NEW_ISS };
        col.insertOne(next);
        col.deleteOne({ _id: row._id });
        const now = col.findOne({ iss: NEW_ISS, sub: row.sub });
        if (!now || now.userId !== row.userId) return { ok: false, refused: false, why: 'a rewritten identity row does not point at the same person as before' };
        rewritten += 1;
      }
      const left = col.countDocuments({ iss: OLD_ISS });
      const sessions = d.getCollection('gw_sessions').deleteMany({}).deletedCount + d.getCollection('gw_kc_sessions').deleteMany({}).deletedCount;
      if (left !== 0 || col.countDocuments({ iss: NEW_ISS }) !== rows.length || others() !== othersBefore) {
        return { ok: false, refused: false, why: 'the identity rows are not as expected after the rewrite' };
      }
      return { rewritten, sessionsDropped: sessions, othersUnchanged: true };
    },

    describe() {
      return { collections: describe(DST) };
    },

    /** Step 7: the database says which installation it belongs to (the start script compares it with the secret store). */
    mark() {
      const id = process.env.INSTALLATION_ID;
      if (!/^[0-9a-f]{32}$/.test(id || '')) return { ok: false, refused: false, why: 'INSTALLATION_ID is not an installation id' };
      db.getSiblingDB(DST).getCollection('installation').insertOne({ _id: 'installation', installationId: id, origin: 'moved', markedAt: new Date(), loginGeneration: 2 }); // the `users` stage created the present names
      return { marked: DST };
    },

    /** `reverse`, last step: the copy that goes back to the old code carries no mark of the new names. */
    unmark() {
      db.getSiblingDB(DST).getCollection('installation').drop();
      return { unmarked: DST };
    },
  };

  /** `verify`, on the RUNNING new installation after its first start. Counts and names only. */
  stages.verify = () => {
    const crypto = require('node:crypto');
    const problems = [];
    const d = db.getSiblingDB(DST);
    const databases = db.adminCommand({ listDatabases: 1, nameOnly: true }).databases.map((x) => x.name);
    const users = db.adminCommand({ usersInfo: { forAllDBs: true } }).users.map((u) => `${u.db}.${u.user}`).sort();
    if (!databases.includes(DST)) problems.push(`the database ${DST} is missing`);
    if (SRC !== DST && databases.includes(SRC)) problems.push(`the old database ${SRC} exists`);
    const oldUsers = users.filter((u) => /\.spot_/.test(u)); // rename-keep
    if (oldUsers.length) problems.push(`old database users exist: ${oldUsers.join(', ')}`);
    if (d.getRole(OLD.role)) problems.push(`the old role ${OLD.role} exists`);
    const logins = {};
    try { logins.api = Array.isArray(loginAs(NEW.api, DST, secret('api-password')).getCollectionNames()); } catch (e) { logins.api = false; }
    try { const g = loginAs(NEW.gateway, DST, secret('gateway-password')); g.getCollection('orgs').findOne({}, { _id: 1 }); logins.gateway = true; logins.gatewayLimited = refused(() => g.getCollection('sessions').findOne({}, { _id: 1 })); } catch (e) { logins.gateway = false; }
    logins.oldRootRefused = refused(() => loginAs(OLD.root, 'admin', secret('root-password')).adminCommand({ listDatabases: 1 }));
    logins.oldApiRefused = refused(() => loginAs(OLD.api, SRC, secret('api-password')).getCollectionNames());
    logins.anonymousRefused = refused(() => new Mongo(URL).getDB(DST).getCollectionNames());
    for (const key of Object.keys(logins)) if (logins[key] !== true) problems.push(`database login check failed: ${key}`);
    const mark = d.getCollection('installation').findOne({ _id: 'installation' });
    if (!mark || mark.installationId !== process.env.INSTALLATION_ID) problems.push('the database does not carry the mark of this installation');
    else if (mark.loginGeneration !== 2) problems.push('the database logins are not the present ones; start this version once');
    const idOf = (iss, sub) => `idp${crypto.createHash('sha256').update(`${iss}\u0000${sub}`).digest('hex').slice(0, 24)}`;
    let identities = 0; let unresolved = 0; let oldAddress = 0; let ownAddress = 0;
    d.getCollection('idp_identities').find({}).forEach((row) => {
      identities += 1;
      if (String(row._id) !== idOf(row.iss, row.sub) || !d.getCollection('users').findOne({ _id: row.userId }, { _id: 1 })) unresolved += 1;
      if (process.env.OLD_ISSUER && row.iss === process.env.OLD_ISSUER) oldAddress += 1;
      if (process.env.NEW_ISSUER && row.iss === process.env.NEW_ISSUER) ownAddress += 1;
    });
    if (unresolved) problems.push(`${unresolved} identity row(s) carry an id that does not match their (address, subject) pair, or point at no user`);
    let accountNotes = 0;
    for (const c of d.getCollectionNames().filter(isAccounts)) {
      accountNotes += d.getCollection(c).countDocuments({ [REF_FIELD]: NEW_REF });
      const other = d.getCollection(c).countDocuments({ [REF_FIELD]: { $exists: true, $ne: NEW_REF } });
      if (other) problems.push(`${other} connected account(s) in ${c} name another secret-store entry than the app uses: the app refuses to sign in with them`);
    }
    if (oldAddress) problems.push(`${oldAddress} identity row(s) still name the old sign-in address`);
    return { problems, users, identities, ownAddress, accountNotes, collections: d.getCollectionNames().filter((c) => !c.startsWith('system.')).length };
  };

  const run = stages[STAGE];
  if (!run) finish({ ok: false, refused: false, why: `unknown stage ${STAGE}` });
  let result;
  try {
    result = run();
  } catch (e) {
    finish({ ok: false, refused: false, why: `${STAGE} failed: ${e.codeName || e.message}` });
  }
  finish(result.ok === false ? result : { ok: true, ...result });
})();
