import { API_DB_USER } from '../../mongo/api-login';
import { NewNamesGuard } from './new-names.guard';

/**
 * TEST ONLY. The real guard, with the evidence a correctly updated installation gives (current database login, current
 * login generation, an AWS service holding both name tables). A service built by hand WITHOUT a guard refuses IdleZero
 * names on purpose; `new-names-paths.spec.ts` covers that refusal.
 */
export const updatedInstallationGuard = (): NewNamesGuard => new NewNamesGuard({
  database: async () => ({ login: API_DB_USER, loginGeneration: 2 }),
  awsNamesTables: async () => [1, 2],
});
