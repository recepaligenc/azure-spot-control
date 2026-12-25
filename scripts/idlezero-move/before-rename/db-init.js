/* db-init (one-shot, every start — SEC-P1-006, ARCHITECTURE.md §8 "Database access").
 *
 * Run by the `db-init` Compose service with mongosh, inside the database container's network namespace, so its
 * connection to 127.0.0.1 is a LOCALHOST connection to mongod. mongod runs with a keyfile, so access control is on.
 *
 *  1. Log in as the administrator `spot_root` with the password from Vault.
 *  2. If that fails because NO user exists yet (a first start, or a data volume from before authentication),
 *     MongoDB's localhost exception allows exactly two things: initiating the replica set and creating the first
 *     user. Both are done here; stored documents are not touched.
 *     If users DO exist and the password does not open the database, the job stops and changes nothing.
 *  3. Create or update the two service users with the roles below (least privilege).
 *  4. Check, on every start: a connection without a login is refused, and each service login works.
 *
 * No password is ever printed: failures report MongoDB's error NAME only.
 */
/* global db, rs, sleep, print, quit, process, require, Mongo */
(function main() {
  const fs = require('node:fs');
  const DB_NAME = process.env.MONGO_DB || 'spotctl';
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
  const rootPw = secret('root-password');
  const apiPw = secret('api-password');
  const gatewayPw = secret('gateway-password');

  const admin = db.getSiblingDB('admin');
  const loginAsRoot = () => {
    try {
      return admin.auth('spot_root', rootPw).ok === 1;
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
    'the database already has users and the administrator password stored in Vault (secret/spot-mongo) does not ' +
    'open it — nothing was changed';

  if (loginAsRoot()) {
    print('db-init: administrator login ok');
  } else {
    try {
      rs.initiate({ _id: 'rs0', members: [{ _id: 0, host: 'db:27017' }] });
      print('db-init: replica set initiated');
    } catch (e) {
      if (e.codeName === 'Unauthorized') fail(LOCKED_OUT);
      if (e.codeName !== 'AlreadyInitialized') fail(`could not initiate the replica set (${e.codeName})`);
    }
    waitForPrimary();
    try {
      admin.createUser({ user: 'spot_root', pwd: rootPw, roles: ['root'] });
      print('db-init: no user existed — created the administrator through the localhost exception');
    } catch (e) {
      fail(e.codeName === 'Unauthorized' ? LOCKED_OUT : `could not create the administrator (${e.codeName})`);
    }
    if (!loginAsRoot()) fail('the administrator login failed right after it was created');
  }
  waitForPrimary();

  // ── Service users. Both live in the platform database, so `authSource` is that database. ──────────────────────
  const target = db.getSiblingDB(DB_NAME);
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
  if (target.getRole('spotGatewayRole')) target.updateRole('spotGatewayRole', { privileges: gatewayPrivileges, roles: [] });
  else target.createRole({ role: 'spotGatewayRole', privileges: gatewayPrivileges, roles: [] });

  const ensureUser = (user, pwd, roles) => {
    if (target.getUser(user)) target.updateUser(user, { pwd, roles });
    else target.createUser({ user, pwd, roles });
  };
  // The api owns the per-organisation tenant collections, whose names cannot be listed in a grant, so it gets
  // read-write on the platform database — and nothing on `admin` or on any other database.
  ensureUser('spot_api', apiPw, [{ role: 'readWrite', db: DB_NAME }]);
  ensureUser('spot_gateway', gatewayPw, [{ role: 'spotGatewayRole', db: DB_NAME }]);
  print(`db-init: users spot_api and spot_gateway are in place (database ${DB_NAME})`);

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
  api.auth('spot_api', apiPw);
  api.getCollectionNames();
  const gateway = new Mongo(LOCAL).getDB(DB_NAME);
  gateway.auth('spot_gateway', gatewayPw);
  gateway.getCollection('orgs').findOne({}, { _id: 1 });
  if (!refused(() => gateway.getCollection('sessions').findOne({}, { _id: 1 }))) {
    fail('the gateway login could read a collection outside its own list');
  }
  print(
    'db-init: ok — a connection without a login is refused; spot_api and spot_gateway log in; ' +
      'the gateway is limited to its own collections',
  );
})();
