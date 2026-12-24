// The ONE mock request dispatcher and reset. Every consumer — the browser fake-fetch (install.ts), the component
// test fetch (web/src/test-utils.tsx) and the public surface (index.ts) — goes through here, so a route module kept
// outside handlers.ts is reachable from all of them and reset with the rest of the store, never from only one.
import { handle as handleCore, resetMockState as resetCore, type MockResult } from './handlers';
import { handleExpressRemediation, resetExpressRemediationMock } from './express-remediation';
import { handleAssistant, resetAssistantMock } from './assistant';

export function handle(method: string, rawPath: string, body: unknown): MockResult {
  return handleAssistant(method, rawPath, body) ?? handleExpressRemediation(method, rawPath, body) ?? handleCore(method, rawPath, body);
}

export function resetMockState(): void {
  resetCore();
  resetExpressRemediationMock();
  resetAssistantMock();
}
