/* logins-back — gives a database its earlier login names back, so that a build from before the login change can start
 * (OSS-P2-005 wave 4 step 2, ARCHITECTURE.md §8 "Database access"). Run by hand, with every service that uses the
 * database stopped, from the version that is running now:
 *
 *   docker compose stop api gateway
 *   docker compose run --rm --no-deps --entrypoint mongosh db-init \
 *     --quiet --norc "mongodb://127.0.0.1:27017/admin?directConnection=true" /init/logins-back.js
 *
 * It REFUSES when one connection, setup or domain with the second name generation exists: an older build cannot read
 * those, so this version is then the oldest one allowed.
 *
 * Order: check → take the mark off → drop the new API login (nothing can write any more) → check again → create the
 * earlier administrator and API login → drop the new administrator. It can be repeated after an interruption at any
 * step; a normal start of the CURRENT version also repairs every step, forwards.
 */
/* global db, print, quit, process, require, Mongo, load, secondGenerationRecords */
(function main() {
  const fs = require('node:fs');
  const DB_NAME = process.env.MONGO_DB || 'idlezero';
  const LOCAL = 'mongodb://127.0.0.1:27017/?directConnection=true';
  const NOW = { admin: 'idlezero_admin2', api: 'idlezero_api2' };
  const EARLIER = { admin: 'idlezero_root', api: 'idlezero_api' };
  const fail = (why) => {
    print(`logins-back: FAILED — ${why}`);
    quit(1);
  };
  const secret = (name) => fs.readFileSync(`/mongo-init-secrets/${name}`, 'utf8').replace(/\r?\n$/, '');
  const [installationId, adminPw, apiPw] = ['installation-id', 'root-password', 'api-password'].map(secret);
  load('/init/second-generation.js');

  const admin = db.getSiblingDB('admin');
  const target = db.getSiblingDB(DB_NAME);
  const login = (user) => {
    try {
      return admin.auth(user, adminPw).ok === 1;
    } catch (e) {
      return false;
    }
  };
  if (!login(NOW.admin) && !login(EARLIER.admin)) fail('no administrator login works with the password in Vault — nothing was changed');

  const marks = target.getCollection('installation');
  const mark = marks.findOne({ _id: 'installation' });
  if (!mark || mark.installationId !== installationId) fail('the database does not carry the mark of this installation — nothing was changed');
  const describe = (records) => records.map((r) => `${r.collection} (${r.count})`).join(', ');
  const before = secondGenerationRecords(target);
  if (before.length > 0) {
    fail(`records with IdleZero names exist, which an older build cannot read: ${describe(before)}. Keep this version — nothing was changed`);
  }

  marks.updateOne({ _id: 'installation' }, { $unset: { loginGeneration: '' } });
  if (target.getUser(NOW.api)) target.dropUser(NOW.api);
  const after = secondGenerationRecords(target);
  if (after.length > 0) {
    fail(`a service was still running and wrote a record with IdleZero names: ${describe(after)}. Start the current version again: it puts its logins back`);
  }

  const ensure = (database, user, pwd, roles) => {
    if (database.getUser(user)) database.updateUser(user, { pwd, roles });
    else database.createUser({ user, pwd, roles });
  };
  ensure(admin, EARLIER.admin, adminPw, ['root']);
  ensure(target, EARLIER.api, apiPw, [{ role: 'readWrite', db: DB_NAME }]);
  if (!login(EARLIER.admin)) fail('the earlier administrator login does not work after it was created; run this again');
  if (admin.getUser(NOW.admin)) admin.dropUser(NOW.admin);

  const api = new Mongo(LOCAL).getDB(DB_NAME);
  api.auth(EARLIER.api, apiPw);
  api.getCollectionNames();
  print(`logins-back: ok — ${EARLIER.admin} and ${EARLIER.api} work again, ${NOW.admin} and ${NOW.api} are gone. Start the older build now; starting the current version moves the logins forward again`);
})();
