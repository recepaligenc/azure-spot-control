import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';
import { RangeSelect } from './RangeSelect';

const DOMAIN = [2, 4, 8, 16, 32];

function renderIt(min: number | null, max: number | null) {
  const onChange = vi.fn();
  render(<MantineProvider><RangeSelect label="vCPU" domain={DOMAIN} min={min} max={max} onChange={onChange} /></MantineProvider>);
  return onChange;
}

describe('RangeSelect — bounded min–max, never a free number (§4.8/§4.9)', () => {
  it('renders labelled min + max selects (no free-text number input)', () => {
    renderIt(null, null);
    expect(screen.getByRole('textbox', { name: /vCPU minimum/i })).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: /vCPU maximum/i })).toBeInTheDocument();
    // a Mantine Select renders a readonly combobox-style input, never a numeric spinner the user types into
    expect(screen.queryByRole('spinbutton')).not.toBeInTheDocument();
  });

  it('reflects the current min/max values', () => {
    renderIt(8, 32);
    expect(screen.getByRole('textbox', { name: /vCPU minimum/i })).toHaveValue('8');
    expect(screen.getByRole('textbox', { name: /vCPU maximum/i })).toHaveValue('32');
  });

  it('picking a minimum emits it and preserves the max', async () => {
    const u = userEvent.setup();
    const onChange = renderIt(null, 16);
    await u.click(screen.getByRole('textbox', { name: /vCPU minimum/i }));
    await u.click(await screen.findByRole('option', { name: '8' }));
    expect(onChange).toHaveBeenCalledWith({ min: 8, max: 16 });
  });

  it('the MAX list is clamped to ≥ the chosen min (min>max impossible by construction)', async () => {
    const u = userEvent.setup();
    renderIt(8, null); // min = 8
    await u.click(screen.getByRole('textbox', { name: /vCPU maximum/i }));
    // options offered for max: only 8,16,32 (never 2 or 4) + "Any"
    expect(await screen.findByRole('option', { name: '16' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Any' })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: '2' })).not.toBeInTheDocument();
    expect(screen.queryByRole('option', { name: '4' })).not.toBeInTheDocument();
  });

  it('"Any" clears a bound (open-ended)', async () => {
    const u = userEvent.setup();
    const onChange = renderIt(8, 32);
    await u.click(screen.getByRole('textbox', { name: /vCPU minimum/i }));
    await u.click(await screen.findByRole('option', { name: 'Any' }));
    expect(onChange).toHaveBeenCalledWith({ min: null, max: 32 });
  });
});
