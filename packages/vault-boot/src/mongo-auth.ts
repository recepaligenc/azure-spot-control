/**
 * The database login, as DRIVER OPTIONS (SEC-P1-006, ARCHITECTURE.md §8 "Database access").
 *
 * MongoDB requires a login in the Compose stack. The user NAME comes from plain configuration (`MONGO_USER`); the
 * PASSWORD (`MONGO_PASSWORD`) is loaded from Vault at boot by the consumer's secret spec. Both are handed to the
 * driver as options — never written into `MONGO_URI` — so the address stays printable and the password cannot end up
 * in a log line, a Compose value or an error message that quotes the address.
 *
 * No `MONGO_USER` = no login is attempted. That is how unit tests, CI and a bare local MongoDB keep working; it is
 * not a way around the rule, because the SERVER enforces authentication: a client that sends no login to a database
 * that requires one is refused on its first command.
 *
 * The return type is structural on purpose (this package stays free of a `mongodb` dependency); it is assignable to
 * the driver's `MongoClientOptions`.
 */
export interface MongoAuthOptions {
  auth?: { username: string; password: string };
  authSource?: string;
}

export function mongoAuthOptions(env: NodeJS.ProcessEnv = process.env): MongoAuthOptions {
  const username = env.MONGO_USER;
  if (!username) return {};
  const password = env.MONGO_PASSWORD;
  if (!password) {
    throw new Error(
      'MONGO_USER is set but MONGO_PASSWORD is not — the database password comes from Vault (field MONGO_PASSWORD in the service\'s own path) or from the environment',
    );
  }
  // The service users are created in the platform database (infra/mongo/db-init.js), so that is where they log in.
  return { auth: { username, password }, authSource: env.MONGO_AUTH_DB || env.MONGO_DB || 'idlezero' };
}
