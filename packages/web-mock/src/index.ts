// Public surface of the dev-only mock layer. The web app imports ONLY from here,
// and only at the env-gated seam (never a page/component reaching into internals).
export { handle, resetMockState } from './dispatch';
export type { MockResult } from './handlers';
export { setMockIdleFacts, MOCK_UNSAVED_BOX_KEY } from './handlers';
export { installMockFetch } from './install';
export { MockBar } from './MockBar';
export { startMockEventStream, type MockEvent } from './events';
export { ROLES, getRole, setRole, getPlatformAdmin, setPlatformAdmin, can, type Role, type Capability } from './roles';
export { SCENARIOS, getScenario, setScenario, type Scenario } from './scenarios';
// the stuck-hold rules (parity-tested against the api's wording; nothing in the app imports them)
export { operatorReleaseVerdict, confirmGoneRefusal } from './box-templates';
export { REFUSAL_WORDS, CONDITION_OF, READOPT_REFUSAL_REASONS, refusalScenarioOf } from './ownership';

export { mockStartBackoff } from './handlers';
