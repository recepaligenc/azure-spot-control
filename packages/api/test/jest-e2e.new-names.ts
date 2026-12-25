/**
 * THE TEST DATABASE HAS NO LOGINS, SO THE GUARD WOULD REFUSE EVERY NEW CONNECTION AND DOMAIN (OSS-P2-005 step 2).
 *
 * New connections and domains get the IdleZero names only after `NewNamesGuard` has seen the current database login and
 * the installation mark. The suite's MongoDB runs without logins, so that evidence cannot exist there. This file gives the
 * application graph the evidence a correctly updated installation would give. The guard itself stays the real one, and the
 * product has no switch for this: it is test code only. `new-names-login.e2e-spec.ts` reads the real evidence from a real
 * database login, and `new-names-paths.spec.ts` covers the refusals.
 *
 * The factory runs only when a suite loads the module, so suites without the application graph pay nothing.
 */
jest.mock('../src/org/new-names/new-names.module', () => {
  const actual = jest.requireActual('../src/org/new-names/new-names.module');
  const { NEW_NAMES_EVIDENCE } = jest.requireActual('../src/org/new-names/new-names.guard');
  const { API_DB_USER } = jest.requireActual('../src/mongo/api-login');
  const providers: Array<{ provide?: unknown }> = Reflect.getMetadata('providers', actual.NewNamesModule);
  if (!providers.some((p) => p.provide === NEW_NAMES_EVIDENCE)) throw new Error('NewNamesModule no longer provides NEW_NAMES_EVIDENCE — update test/jest-e2e.new-names.ts');
  const updated = { database: async () => ({ login: API_DB_USER, loginGeneration: 2 }), awsNamesTables: async () => [1, 2] };
  Reflect.defineMetadata('providers', providers.map((p) => (p.provide === NEW_NAMES_EVIDENCE ? { provide: NEW_NAMES_EVIDENCE, useValue: updated } : p)), actual.NewNamesModule);
  return actual;
});
