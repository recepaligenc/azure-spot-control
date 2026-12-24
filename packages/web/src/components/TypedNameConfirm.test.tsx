import { describe, expect, it, vi } from 'vitest';
import { MantineProvider } from '@mantine/core';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { TypedNameConfirm } from './TypedNameConfirm';

const renderIt = (onConfirm = vi.fn()) => {
  render(
    <MantineProvider>
      <TypedNameConfirm
        name="contoso-prod"
        title="Remove account"
        actionLabel="Remove contoso-prod"
        consequences={['Destroys the vaulted secret.', 'Vendor-side use stops immediately.']}
        onConfirm={onConfirm}
      />
    </MantineProvider>,
  );
  return onConfirm;
};

describe('TypedNameConfirm (§4.0 canon table 4 — typed-name delete)', () => {
  it('starts disabled and lists the consequences up front', () => {
    renderIt();
    expect(screen.getByRole('button', { name: 'Remove contoso-prod' })).toBeDisabled();
    expect(screen.getByText('Destroys the vaulted secret.')).toBeTruthy();
    expect(screen.getByText('Vendor-side use stops immediately.')).toBeTruthy();
  });

  it('enables ONLY on the exact name and fires onConfirm once', async () => {
    const onConfirm = renderIt();
    const input = screen.getByLabelText(/Type “contoso-prod” to confirm/i);
    await userEvent.type(input, 'contoso-prod');
    const btn = screen.getByRole('button', { name: 'Remove contoso-prod' });
    expect(btn).toBeEnabled();
    await userEvent.click(btn);
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it('a wrong name keeps it disabled — no side effect', async () => {
    const onConfirm = renderIt();
    await userEvent.type(screen.getByLabelText(/confirm/i), 'contoso-dev');
    expect(screen.getByRole('button', { name: 'Remove contoso-prod' })).toBeDisabled();
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('near-misses stay disabled: case difference and trailing whitespace are NOT a match', async () => {
    const onConfirm = renderIt();
    const input = screen.getByLabelText(/confirm/i);
    await userEvent.type(input, 'Contoso-Prod');
    expect(screen.getByRole('button', { name: 'Remove contoso-prod' })).toBeDisabled();
    await userEvent.clear(input);
    await userEvent.type(input, 'contoso-prod ');
    expect(screen.getByRole('button', { name: 'Remove contoso-prod' })).toBeDisabled();
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('a11y: the input has an accessible label naming the expected value; the button an accessible name', () => {
    renderIt();
    expect(screen.getByLabelText(/Type “contoso-prod” to confirm/i)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Remove contoso-prod' })).toBeTruthy();
  });
});
