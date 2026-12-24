import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';
import { SortBuilder } from './SortBuilder';
import type { FieldSpec, SortCriterion } from './list-view';

interface Row { v: number }
const FIELDS: Record<string, FieldSpec<Row>> = {
  vcpu: { id: 'vcpu', label: 'vCPU', value: (r) => r.v },
  gpu: { id: 'gpu', label: 'GPU', value: (r) => r.v },
  value: { id: 'value', label: '$/vCPU', value: (r) => r.v },
};

function renderIt(value: SortCriterion[]) {
  const onChange = vi.fn();
  render(<MantineProvider><SortBuilder fields={FIELDS} value={value} onChange={onChange} /></MantineProvider>);
  return onChange;
}

describe('SortBuilder — multi-key sort UI (§4.9)', () => {
  it('empty → shows the default-order hint and an enabled Add', () => {
    renderIt([]);
    expect(screen.getByText(/no sort/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /add sort field/i })).toBeEnabled();
  });

  it('each key exposes INDEXED, accessible controls (field · direction · reorder · remove — §4.5)', () => {
    renderIt([{ field: 'gpu', dir: 'desc' }, { field: 'vcpu', dir: 'asc' }]);
    expect(screen.getByRole('textbox', { name: /sort key 1 field/i })).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: /sort key 2 field/i })).toBeInTheDocument();
    // direction is a labelled control per key; reorder + remove carry the index (keyboard-operable, not mouse-only)
    expect(screen.getByRole('button', { name: /move sort key 2 up/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /remove sort key 1 \(GPU\)/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /remove sort key 2 \(vCPU\)/i })).toBeInTheDocument();
  });

  it('Add appends the first UNUSED field (asc)', async () => {
    const u = userEvent.setup();
    const onChange = renderIt([{ field: 'vcpu', dir: 'asc' }]);
    await u.click(screen.getByRole('button', { name: /add sort field/i }));
    expect(onChange).toHaveBeenCalledWith([{ field: 'vcpu', dir: 'asc' }, { field: 'gpu', dir: 'asc' }]);
  });

  it('Add is DISABLED once every field is in use', () => {
    renderIt([{ field: 'vcpu', dir: 'asc' }, { field: 'gpu', dir: 'asc' }, { field: 'value', dir: 'asc' }]);
    expect(screen.getByRole('button', { name: /add sort field/i })).toBeDisabled();
  });

  it('flipping a key’s direction emits the new dir (each key its OWN direction)', async () => {
    const u = userEvent.setup();
    const onChange = renderIt([{ field: 'vcpu', dir: 'asc' }]);
    await u.click(screen.getByText(/↓ Desc/));
    expect(onChange).toHaveBeenCalledWith([{ field: 'vcpu', dir: 'desc' }]);
  });

  it('remove drops that key', async () => {
    const u = userEvent.setup();
    const onChange = renderIt([{ field: 'vcpu', dir: 'asc' }, { field: 'gpu', dir: 'desc' }]);
    await u.click(screen.getByRole('button', { name: /remove sort key 1 \(vCPU\)/i }));
    expect(onChange).toHaveBeenCalledWith([{ field: 'gpu', dir: 'desc' }]);
  });

  it('move-down reorders (keyboard-accessible buttons, not mouse-only drag)', async () => {
    const u = userEvent.setup();
    const onChange = renderIt([{ field: 'vcpu', dir: 'asc' }, { field: 'gpu', dir: 'desc' }]);
    await u.click(screen.getByRole('button', { name: /move sort key 1 up/i })); // disabled at top → no-op
    expect(onChange).not.toHaveBeenCalled();
    await u.click(screen.getByRole('button', { name: /move sort key 1 down/i }));
    expect(onChange).toHaveBeenCalledWith([{ field: 'gpu', dir: 'desc' }, { field: 'vcpu', dir: 'asc' }]);
  });
});
