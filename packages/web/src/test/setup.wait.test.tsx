import { useEffect, useState } from 'react';
import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';

/** Stands in for a screen whose code arrives late: its content shows up after `ms`. */
function Late({ ms }: { ms: number }) {
  const [shown, setShown] = useState(false);
  useEffect(() => { const t = setTimeout(() => setShown(true), ms); return () => clearTimeout(t); }, [ms]);
  return shown ? <button>Connect AWS account</button> : <p role="status">Loading Cloud accounts…</p>;
}

describe('test setup — how long a test waits for something to appear (TEST-F-007)', () => {
  it('finds content that appears after more than one second (a screen loaded on first use, on a slow machine)', async () => {
    render(<Late ms={1500} />);
    expect(screen.getByRole('status')).toHaveTextContent('Loading Cloud accounts…');
    expect(await screen.findByRole('button', { name: 'Connect AWS account' })).toBeVisible();
  });
});
