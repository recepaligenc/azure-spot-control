/* db-init (one-shot, every start — SEC-P1-006, ARCHITECTURE.md §8 "Database access").
 *
 * Run by the `db-init` Compose service with mongosh, inside the database container's network namespace, so its
 * connection to 127.0.0.1 is a LOCALHOST connection to mongod. mongod runs with a keyfile, so access control is on.
 *
 *  1. Log in as the administrator `idlezero_admin2` with the password from Vault, or, once, as the earlier one.
 *  2. If that fails because NO user exists yet (a first start, or a data volume from before authentication),
 *     MongoDB's localhost exception allows exactly two things: initiating the replica set and creating the first
 *     user. Both are done here; stored documents are not touched.
 *     If users DO exist and the password does not open the database, the job stops and changes nothing.
 *  3. Create or update the two service users with the roles below (least privilege).
 *  4. Check, on every start: a connection without a login is refused, and each service login works.
 *
 * THE LOGIN NAMES ARE A FENCE (OSS-P2-005 wave 4 step 2). A build from before the second name generation must not write
 * to a database that holds second-generation connections, and an old process cannot be found by looking for it. So its
 * login is taken away: `idlezero_root` -> `idlezero_admin2` and `idlezero_api` -> `idlezero_api2`, same passwords. An
 * older API is refused on its next read or write, also on a connection it already has; an older db-init cannot log in
 * and stops. The order below can be interrupted anywhere and repeated: the earlier administrator goes only after the new
 * one works, and `loginGeneration: 2` is written LAST, after both earlier logins were refused. Until it is there, the API
 * refuses to create second-generation connections (packages/api/src/org/new-names). Way back: infra/mongo/logins-back.js.
 *
 * WHICH installation (OSS-P2-005 wave 3). The credentials from Vault carry an installation id, and the database
 * carries its own mark (collection `installation`). Before anything is written:
 *  - a database WITHOUT an administrator is initialised only during a first start (ticket stage `store-done`, see
 *    infra/install/ticket.sh). At any later stage an empty database means a lost volume, and it is refused;
 *  - a database whose mark names another installation, or that holds data but no mark, is refused;
 *  - a database or a user named as before the rename is refused: it must be moved by the tool, not adopted.
 *
 * No password is ever printed: failures report MongoDB's error NAME only.
 */
/* global db, rs, sleep, print, quit, process, require, Mongo */
(function main() {
  const fs = require('node:fs');
  const DB_NAME = process.env.MONGO_DB || 'idlezero';
  const SECRETS = '/mongo-init-secrets';
  const LOCAL = 'mongodb://127.0.0.1:27017/?directConnection=true';
  const fail = (why) => {
    print(`db-init: FAILED — ${why}`);
    quit(1);
  };
  const secret = (name) => {
    const value = fs.readFileSync(`${SECRETS}/${name}`, 'utf8').replace(/\r?\n$/, '');
    if (!value) fail(`${SECRETS}/${name} is empty — the mongo-env job did not complete`);
    return value;
  };
  const OLD_DATABASE = 'spotctl'; // rename-keep
  const OLD_USER = /^spot_/; // rename-keep
  const ADMIN = 'idlezero_admin2';
  const API = 'idlezero_api2';
  const EARLIER_ADMIN = 'idlezero_root';
  const EARLIER_API = 'idlezero_api';
  const LOGIN_GENERATION = 2;
  const MOVE_HINT = 'an installation from before the rename is updated with scripts/idlezero-move (README, "Updating")';
  const TICKET = '/install-state/ticket';
  const installationId = secret('installation-id');
  if (!/^[0-9a-f]{32}$/.test(installationId)) fail(`${SECRETS}/installation-id is not an installation id`);
  if (DB_NAME === OLD_DATABASE) fail(`MONGO_DB is "${OLD_DATABASE}", the database name from before the rename — ${MOVE_HINT}; nothing was changed`);
  /** The ticket is data: two KEY=value lines. Anything else stops the job; a guessed stage could initialise an
   *  empty volume beside lost data. */
  const readTicket = () => {
    let text;
    try {
      text = fs.readFileSync(TICKET, 'utf8');
    } catch (e) {
      fail(`no installation ticket at ${TICKET} — the secret-store start script writes or restores it; nothing was changed`);
    }
    const id = (/^INSTALLATION_ID=([0-9a-f]{32})$/m.exec(text) || [])[1];
    const stage = (/^STAGE=(authorised|store-done|complete)$/m.exec(text) || [])[1];
    if (!id || !stage) fail(`the installation ticket at ${TICKET} cannot be read — nothing was changed`);
    return { id, stage };
  };
  const ticket = readTicket();
  if (ticket.id !== installationId) {
    fail(`the installation ticket (${ticket.id}) and the database credentials (${installationId}) belong to different installations — nothing was changed`);
  }
  if (ticket.stage === 'authorised') fail('the secret store has not finished its first start (ticket stage: authorised) — nothing was changed');
  const firstStart = ticket.stage === 'store-done';
  const rootPw = secret('root-password');
  const apiPw = secret('api-password');
  const gatewayPw = secret('gateway-password');

  const admin = db.getSiblingDB('admin');
  const loginAs = (user) => {
    try {
      return admin.auth(user, rootPw).ok === 1;
    } catch (e) {
      return false;
    }
  };
  /** Bounded: a single node elects itself within seconds; two minutes covers a slow host. Writes need PRIMARY. */
  const waitForPrimary = () => {
    for (let i = 0; i < 600; i += 1) {
      if (db.hello().isWritablePrimary) return;
      sleep(200);
    }
    fail('the database did not become PRIMARY within two minutes (see: docker compose logs db)');
  };
  const LOCKED_OUT =
    'the database already has users and the administrator password stored in Vault (secret/idlezero-mongo) does not ' +
    'open it — nothing was changed';

  let asEarlier = false;
  if (loginAs(ADMIN)) {
    print('db-init: administrator login ok');
  } else if (loginAs(EARLIER_ADMIN)) {
    asEarlier = true;
    print('db-init: administrator login ok (earlier name; the logins are renamed after the checks)');
  } else {
    // Nothing below this line runs for an installation that was already complete: creating the first user in an
    // empty database is exactly how a lost volume would turn into a silent, empty installation.
    if (!firstStart) {
      fail(
        `the administrator login was refused and this is not a first start (installation ${installationId}, ticket ` +
          'stage: complete). Either the database volume of this installation is missing or empty — restore db-data ' +
          'from a backup — or it holds users that the password stored in Vault (secret/idlezero-mongo) does not open. ' +
          'Nothing was changed',
      );
    }
    try {
      rs.initiate({ _id: 'rs0', members: [{ _id: 0, host: 'db:27017' }] });
      print('db-init: replica set initiated');
    } catch (e) {
      if (e.codeName === 'Unauthorized') fail(LOCKED_OUT);
      if (e.codeName !== 'AlreadyInitialized') fail(`could not initiate the replica set (${e.codeName})`);
    }
    waitForPrimary();
    try {
      admin.createUser({ user: ADMIN, pwd: rootPw, roles: ['root'] });
      print('db-init: no user existed — created the administrator through the localhost exception');
    } catch (e) {
      fail(e.codeName === 'Unauthorized' ? LOCKED_OUT : `could not create the administrator (${e.codeName})`);
    }
    if (!loginAs(ADMIN)) fail('the administrator login failed right after it was created');
  }
  waitForPrimary();

  // ── Which installation is this database? Checked as the administrator, before any further write. ──────────────
  const target = db.getSiblingDB(DB_NAME);
  const databases = db.adminCommand({ listDatabases: 1, nameOnly: true }).databases.map((d) => d.name);
  if (databases.includes(OLD_DATABASE)) {
    fail(`this server holds a database named "${OLD_DATABASE}", from before the rename — ${MOVE_HINT}; nothing was changed`);
  }
  const oldUsers = db.adminCommand({ usersInfo: { forAllDBs: true } }).users.filter((u) => OLD_USER.test(u.user));
  if (oldUsers.length > 0) {
    fail(`this server holds ${oldUsers.length} database user(s) named as before the rename — ${MOVE_HINT}; nothing was changed`);
  }
  const MARK = { collection: 'installation', id: 'installation' };
  const mark = target.getCollection(MARK.collection).findOne({ _id: MARK.id });
  if (mark) {
    if (mark.installationId !== installationId) {
      fail(`this database belongs to another installation (${mark.installationId}) than the credentials in Vault (${installationId}) — nothing was changed`);
    }
  } else {
    const holds = target.getCollectionNames().filter((name) => !name.startsWith('system.'));
    if (!firstStart) {
      fail(
        `the database "${DB_NAME}" carries no installation mark and this is not a first start: an interrupted move, ` +
          `or a database this version did not create — ${MOVE_HINT}; nothing was changed`,
      );
    }
    if (holds.length > 0) {
      fail(
        `the database "${DB_NAME}" already holds ${holds.length} collection(s) but no installation mark — a first ` +
          'start only initialises an empty database; nothing was changed',
      );
    }
    target.getCollection(MARK.collection).insertOne({ _id: MARK.id, installationId, origin: 'fresh', markedAt: new Date() });
    print(`db-init: first start — database marked for installation ${installationId}`);
  }

  // ── The new administrator. Every check above has passed; from here on the database is changed. ─────────────────
  if (asEarlier) {
    if (admin.getUser(ADMIN)) admin.updateUser(ADMIN, { pwd: rootPw, roles: ['root'] });
    else admin.createUser({ user: ADMIN, pwd: rootPw, roles: ['root'] });
    if (!loginAs(ADMIN)) fail('the new administrator login failed right after it was created; the earlier one still works');
    print(`db-init: administrator ${ADMIN} created`);
  }

  // ── Service users. Both live in the platform database, so `authSource` is that database. ──────────────────────
  /** The gateway owns the org directory and its own session stores, and NOTHING else: it can never read or write
   *  a tenant collection (o_<org>_*) at the database layer. */
  const GATEWAY_COLLECTIONS = ['orgs', 'org_closure', 'memberships', 'idp_identities', 'gw_sessions', 'gw_kc_sessions'];
  const gatewayPrivileges = [
    ...GATEWAY_COLLECTIONS.map((collection) => ({
      resource: { db: DB_NAME, collection },
      actions: ['find', 'insert', 'update', 'remove', 'createIndex', 'listIndexes'],
    })),
    // Sign-in may insert a NEW least-privileged platform user; it cannot change or remove an existing one.
    { resource: { db: DB_NAME, collection: 'users' }, actions: ['find', 'insert', 'createIndex', 'listIndexes'] },
  ];
  if (target.getRole('idlezeroGatewayRole')) target.updateRole('idlezeroGatewayRole', { privileges: gatewayPrivileges, roles: [] });
  else target.createRole({ role: 'idlezeroGatewayRole', privileges: gatewayPrivileges, roles: [] });

  const ensureUser = (user, pwd, roles) => {
    if (target.getUser(user)) target.updateUser(user, { pwd, roles });
    else target.createUser({ user, pwd, roles });
  };
  // The api owns the per-organisation tenant collections, whose names cannot be listed in a grant, so it gets
  // read-write on the platform database — and nothing on `admin` or on any other database.
  ensureUser(API, apiPw, [{ role: 'readWrite', db: DB_NAME }]);
  ensureUser('idlezero_gateway', gatewayPw, [{ role: 'idlezeroGatewayRole', db: DB_NAME }]);
  print(`db-init: users ${API} and idlezero_gateway are in place (database ${DB_NAME})`);

  // ── The fence: the earlier logins go, the API's first, the administrator's last. ──────────────────────────────
  if (target.getUser(EARLIER_API)) {
    target.dropUser(EARLIER_API);
    print(`db-init: earlier login ${EARLIER_API} removed`);
  }
  if (admin.getUser(EARLIER_ADMIN)) {
    admin.dropUser(EARLIER_ADMIN);
    print(`db-init: earlier login ${EARLIER_ADMIN} removed`);
  }

  // ── The check, on every start ─────────────────────────────────────────────────────────────────────────────────
  const refused = (fn) => {
    try {
      fn();
      return false;
    } catch (e) {
      return e.codeName === 'Unauthorized';
    }
  };
  const anonymous = new Mongo(LOCAL).getDB(DB_NAME);
  if (!refused(() => anonymous.getCollectionNames())) {
    fail('a connection WITHOUT a login could list collections — authentication is not on');
  }
  const api = new Mongo(LOCAL).getDB(DB_NAME);
  api.auth(API, apiPw);
  api.getCollectionNames();
  const gateway = new Mongo(LOCAL).getDB(DB_NAME);
  gateway.auth('idlezero_gateway', gatewayPw);
  gateway.getCollection('orgs').findOne({}, { _id: 1 });
  if (!refused(() => gateway.getCollection('sessions').findOne({}, { _id: 1 }))) {
    fail('the gateway login could read a collection outside its own list');
  }
  print(
    `db-init: ok — a connection without a login is refused; ${API} and idlezero_gateway log in; ` +
      'the gateway is limited to its own collections',
  );
  const loginRefused = (database, user, pwd) => {
    try {
      new Mongo(LOCAL).getDB(database).auth(user, pwd);
      return false;
    } catch (e) {
      if (e.codeName === 'AuthenticationFailed') return true;
      throw e;
    }
  };
  if (!loginRefused(DB_NAME, EARLIER_API, apiPw) || !loginRefused('admin', EARLIER_ADMIN, rootPw)) {
    fail('an earlier login still opens the database');
  }
  const marks = target.getCollection(MARK.collection);
  if (marks.findOne({ _id: MARK.id }).loginGeneration !== LOGIN_GENERATION) {
    marks.updateOne({ _id: MARK.id }, { $set: { loginGeneration: LOGIN_GENERATION, loginsChangedAt: new Date() } });
    print(`db-init: login generation ${LOGIN_GENERATION} recorded — builds from before it cannot open this database`);
  }
  // The last stage of a first start. From here on an empty store or database is a lost volume, never a new one.
  if (firstStart) {
    const tmp = `${TICKET}.db-init.tmp`;
    fs.writeFileSync(tmp, `INSTALLATION_ID=${installationId}\nSTAGE=complete\n`, { mode: 0o660 });
    fs.renameSync(tmp, TICKET);
    print('db-init: installation ticket: complete');
  }
})();
