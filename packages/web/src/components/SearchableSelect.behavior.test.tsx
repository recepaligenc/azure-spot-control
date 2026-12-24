import { describe, expect, it, vi } from 'vitest';
import { useState } from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider, Select } from '@mantine/core';

// Reproduction: a searchable Mantine <Select> must AUTOCOMPLETE (filter as you type) but must never let an invalid,
// non-option value be committed OR survive in the input after the field loses focus (owner rule 2026-07-12 —
// "listbox'larda oto tamamlama olabilir ancak farklı içerik girilememeli"). This pins Mantine's blur-reset behavior
// so a regression (e.g. swapping Select→Autocomplete) is caught.
const DATA = [
  { value: 'centralindia', label: 'Central India' },
  { value: 'eastus', label: 'East US' },
];

function Harness({ onChange }: { onChange: (v: string) => void }) {
  const [region, setRegion] = useState('centralindia');
  return (
    <MantineProvider>
      <Select label="Region" data={DATA} value={region} searchable onChange={(v) => { if (v) { setRegion(v); onChange(v); } }} />
      <button type="button">elsewhere</button>
    </MantineProvider>
  );
}

describe('searchable Select — autocomplete yes, invalid free text no', () => {
  it('typing a non-option string neither commits an invalid value nor survives blur (reverts to the selected label)', async () => {
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    const input = screen.getByRole('textbox', { name: 'Region' });
    await userEvent.click(input);
    await userEvent.type(input, 'dfdfffff'); // garbage appended after the current label
    // blur by focusing another element
    await userEvent.click(screen.getByRole('button', { name: 'elsewhere' }));
    // the committed value never became the garbage
    expect(onChange).not.toHaveBeenCalledWith('dfdfffffcentralindia');
    expect(onChange).not.toHaveBeenCalledWith(expect.stringContaining('dfdf'));
    // and the input reverted to a valid option label — no lingering invalid text
    expect((input as HTMLInputElement).value).toBe('Central India');
  });
});
