import { afterEach, describe, expect, it } from 'vitest';
import { screen, within } from '@testing-library/react';
import { renderWithMock } from '../test-utils';
import { SaasBoxes } from './SaasBoxes';
import { SaasShell } from './SaasShell';
import { awsVmDetailId } from '../lib/awsConnectionRead';

/**
 * Mock parity for the merged Machines list (UI redesign wave 3): the 'aws-machines' scenario serves two AWS connections —
 * aws-prod with a running and a stopped instance, staging whose inventory read fails — beside the seeded Azure boxes.
 */
const row = (name: string) => screen.getByRole('row', { name: new RegExp(name) });
afterEach(() => window.history.replaceState({}, '', '/'));

describe("the 'aws-machines' mock scenario", () => {
  it('lists the Azure boxes and the AWS VMs in one table, with a note for the connection that could not be read', async () => {
    renderWithMock(<SaasBoxes role="admin" withAws onOpenAws={() => undefined} />, 'admin', 'aws-machines');
    expect(await screen.findByText('build-01')).toBeInTheDocument();
    expect(within(row('build-01')).getByText('AWS')).toBeInTheDocument();
    expect(within(row('build-01')).getByText('Stopped')).toBeInTheDocument();
    expect(within(row('web-demo')).getByText('Running')).toBeInTheDocument();
    expect(within(row('spot-devbox-orion')).getByText('Azure')).toBeInTheDocument();
    expect(await screen.findByText('staging (AWS 210987654321): machines could not be read')).toBeInTheDocument();
    const chips = screen.getByRole('group', { name: 'Filter machines' });
    expect(within(chips).getByRole('button', { name: 'AWS 2' })).toBeInTheDocument();
    // the month card carries the mock's month-to-date estimate (GET /mt/cost/detail) and its scope
    expect(await screen.findByText(/estimate · compute \+ disk \+ IP · network excluded/)).toBeInTheDocument();
  });

  it("an AWS VM's detail opens under the merged list with its power and active-hours controls", async () => {
    const id = awsVmDetailId('aws-conn-prod', 'arn:aws:ec2:eu-central-1:123456789012:instance/i-0b2a4c6e8d0f30002');
    window.history.replaceState({}, '', `/boxes/${encodeURIComponent(id)}?cloud=aws`);
    renderWithMock(<SaasShell role="org-admin" />, 'admin', 'aws-machines');
    expect(await screen.findByText('Machine type: m6i.xlarge')).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1, name: 'Machines' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'All machines' })).toHaveAttribute('aria-selected', 'true');
    expect(await screen.findByRole('region', { name: 'AWS VM power' })).toBeInTheDocument();
  });
});
