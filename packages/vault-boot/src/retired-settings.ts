/**
 * Settings that were renamed with the product (OSS-P2-005, wave 3). An old name that is still set must STOP the start:
 * the three live gates decide whether real cloud resources are created, so "the old name is silently ignored" would
 * leave an operator believing a gate is on (or off) when it is not, and the old default database name would make a
 * renamed installation open an empty database beside its data.
 *
 * Two routes reach a service: its own environment (a direct start), and Docker Compose, which forwards only the
 * variables a compose file names. For the second route the compose files pass ONE variable, the tripwire, whose value
 * lists every old gate name that is set on the host (the `${NAME+NAME}` form, true also for an empty value).
 */

/** old name → new name. Presence counts, not the value: an old name set to an empty string still stops the start. */
export const RETIRED_SETTINGS: Readonly<Record<string, string>> = {
  SPOT_ALLOW_LIVE_CREATE: 'IDLEZERO_ALLOW_LIVE_CREATE',
  SPOT_ALLOW_LIVE_NETWORK_MUTATION: 'IDLEZERO_ALLOW_LIVE_NETWORK_MUTATION',
  SPOT_ALLOW_LIVE_ON_DEMAND_CREATE: 'IDLEZERO_ALLOW_LIVE_ON_DEMAND_CREATE',
};

/** The variable the compose files fill with the old gate names found on the host. */
export const RETIRED_SETTINGS_TRIPWIRE = 'IDLEZERO_RETIRED_SETTINGS';

/** The database name every installation had before the rename unless the installer chose another one. */
export const RETIRED_DEFAULT_DATABASE = 'spotctl';

export class RetiredSettingError extends Error {
  constructor(readonly problems: string[]) {
    super(`This installation still uses settings from before the rename to IdleZero. Nothing was started.\n- ${problems.join('\n- ')}`);
    this.name = 'RetiredSettingError';
  }
}

/** The plain sentences for every retired setting found; empty when the environment is clean. Values are never shown. */
export function retiredSettingProblems(env: Record<string, string | undefined>): string[] {
  const found = new Set<string>();
  for (const name of Object.keys(RETIRED_SETTINGS)) if (env[name] !== undefined) found.add(name);
  const unknown: string[] = [];
  for (const word of (env[RETIRED_SETTINGS_TRIPWIRE] ?? '').split(/\s+/).filter(Boolean)) {
    if (word in RETIRED_SETTINGS) found.add(word);
    else unknown.push(word); // a tripwire nobody can read must not pass as clean
  }
  const problems = [...found].sort().map((name) => `${name} is set. It is now ${RETIRED_SETTINGS[name]}: rename it in the environment or the .env file, then start again.`);
  if (unknown.length) problems.push(`${RETIRED_SETTINGS_TRIPWIRE} holds ${unknown.length} word(s) this version does not know. It is filled by the compose files only; remove it from the environment.`);
  if (env.MONGO_DB === RETIRED_DEFAULT_DATABASE) {
    problems.push(`MONGO_DB is set to "${RETIRED_DEFAULT_DATABASE}", the database name from before the rename. A moved installation uses "idlezero": change or remove the line. An installation that was not moved yet must be moved first (scripts/idlezero-move).`);
  }
  return problems;
}

/** Call first thing at start, before any secret is read or any connection is opened. */
export function assertNoRetiredSettings(env: Record<string, string | undefined> = process.env): void {
  const problems = retiredSettingProblems(env);
  if (problems.length) throw new RetiredSettingError(problems);
}
