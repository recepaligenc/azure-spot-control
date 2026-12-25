import { expect, it } from 'vitest';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { handle, resetMockState, setRole } from '@idlezero/web-mock';
import type { ExpressConnectAttemptV1 } from '@idlezero/contracts';
import { renderWithMock } from '../test-utils';
import { ExpressReturnBanner } from './ExpressReturnBanner';

// Mock parity for the 2026-10-04 connect remediation: the "Finish setup" and lost-link states render and work on mock
// data through the SAME dispatcher the running prototype uses, not through a per-test stub of the api module.

it('finishes a half-done setup on mock data: the old setup is kept as history and the new one can read subscriptions', async () => {
  renderWithMock(<ExpressReturnBanner attemptId="ea-partial-demo" />);
  const finish = await screen.findByRole('button', { name: 'Finish setup' });
  expect(screen.getByText(/Your recorded progress is kept/)).toBeInTheDocument();
  // VIS-01 (eyes-on audit, 2026-10-04): every sentence on this screen must point at the button it offers. The
  // older "expired" wording told the person to start a new attempt right above a "Finish setup" button.
  expect(screen.queryByText(/Start a new attempt|a new attempt must review|start again/i)).toBeNull();
  expect(screen.getAllByText(/Finish setup/).length).toBeGreaterThan(1); // the button, and the sentences naming it
  await userEvent.click(finish);
  expect(await screen.findByText('Previous attempt and recorded progress')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Finish setup' })).toBeNull();
  await userEvent.click(await screen.findByRole('button', { name: 'Read available subscriptions' }));
  expect(await screen.findByRole('textbox', { name: 'Azure subscription' })).toBeInTheDocument();
});

it('continues the same setup when its Microsoft page was lost, instead of starting a new one', async () => {
  renderWithMock(<ExpressReturnBanner attemptId="ea-lost-link-demo" />);
  expect(await screen.findByText(/was closed or lost/)).toBeInTheDocument();
  expect(screen.queryByText(/start again/i)).toBeNull(); // VIS-01: the state summary agrees with "continue the same connection"
  await userEvent.click(screen.getByRole('button', { name: 'Continue to Microsoft' }));
  expect(await screen.findByRole('button', { name: 'Read available subscriptions' })).toBeInTheDocument();
  expect(screen.queryByText(/was closed or lost/)).toBeNull();
  const after = handle('GET', '/mt/express/ea-lost-link-demo', undefined).body as ExpressConnectAttemptV1;
  expect(after.state).toBe('granting'); // the same attempt moved on; no second attempt was created
});

it('refuses a non-admin with no side effect, and the shared reset restores the demo setups', () => {
  resetMockState();
  setRole('operator');
  expect(handle('POST', '/mt/express/ea-partial-demo/resume-setup', {}).status).toBe(403);
  setRole('admin');
  expect((handle('GET', '/mt/express/ea-partial-demo', undefined).body as ExpressConnectAttemptV1).state).toBe('partial');
  const resumed = handle('POST', '/mt/express/ea-partial-demo/resume-setup', {}).body as ExpressConnectAttemptV1;
  expect(resumed).toMatchObject({ state: 'granting', resumeOf: 'ea-partial-demo' });
  expect(handle('POST', '/mt/express/ea-partial-demo/resume-setup', {}).status).toBe(400); // resumable only once
  resetMockState();
  expect((handle('GET', '/mt/express/ea-partial-demo', undefined).body as ExpressConnectAttemptV1)).toMatchObject({ state: 'partial', resumable: true });
  // Everything that is not one of this module's demo attempts still reaches the main handlers.
  expect((handle('GET', '/mt/express/ea-handoff-demo', undefined).body as ExpressConnectAttemptV1).state).toBe('awaiting-subscription-admin');
});
