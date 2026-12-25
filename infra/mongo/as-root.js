/* Logs a mongosh session in as the database administrator (SEC-P1-006).
 * Works only inside the `db-init` Compose service — the one place that mounts the administrator password:
 *
 *   docker compose run --rm --entrypoint mongosh db-init \
 *     "mongodb://127.0.0.1:27017/admin?directConnection=true" --shell --eval 'load("/init/as-root.js")'
 *
 * The password is read from the mounted file and never printed or typed.
 */
/* global db, require */
(function asRoot() {
  const fs = require('node:fs');
  db.getSiblingDB('admin').auth(
    'idlezero_admin2',
    fs.readFileSync('/mongo-init-secrets/root-password', 'utf8').replace(/\r?\n$/, ''),
  );
})();
