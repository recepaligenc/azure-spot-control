// VALUE import stays RELATIVE (repo convention — see secrets/vault-secrets.ts).
import { mongoAuthOptions, type MongoAuthOptions } from '../../../vault-boot/src/index';

/**
 * The API's database login name. It is part of the PROGRAM, not of the configuration (OSS-P2-005 wave 4 step 2): the
 * name changed so that builds from before the second name generation cannot open the database, and a name in a Compose
 * file would be handed to an older image as well. `infra/mongo/db-init.js` creates it; a kept test compares the two.
 */
export const API_DB_USER = 'idlezero_api2';

/**
 * The API's login as driver options, for both of its database clients. The password comes from Vault at boot. Without
 * one no login is attempted (tests, CI, a bare local database); a server that requires a login refuses that client.
 * A `MONGO_USER` left over in the environment is not used.
 */
export function apiMongoAuth(env: NodeJS.ProcessEnv = process.env): MongoAuthOptions {
  return env.MONGO_PASSWORD ? mongoAuthOptions({ ...env, MONGO_USER: API_DB_USER }) : {};
}
